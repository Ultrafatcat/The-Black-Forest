// server/app.js
//
// Builds the Express app but never calls app.listen() -- that's server.js's
// job. Splitting them like this means tests can exercise routes directly
// without actually opening a network port.

import express from 'express';
import session from 'express-session';
import { db } from './db/connection.js'; // creates/verifies the database on startup
import { hashPassword, verifyPassword, passwordRequirementFailures } from './utils/password.js';
import { RACES, CLASSES, isValidRace, isValidClass, computeStartingStats, STARTING_ATTRIBUTE_POINTS } from './game/characterCreation.js';
import { spendAttributePoint, ALLOCATABLE_ATTRIBUTES } from './game/attributePoints.js';
import { resolveCommand } from './game/commandParser.js';
import { DICTIONARY_ENTRIES } from './game/dictionary.js';
import { resolveEquip, resolveUse } from './game/inventory.js';
import { resolveCombatRound } from './game/combat.js';
import { applyXpGain } from './game/leveling.js';
import { getPublicLeaderboard, getFriendsLeaderboard, normalizeSearch } from './leaderboard.js';
import { resolveSettings, normalizeSettings } from './game/settings.js';
import { getAdventureStats } from './accountStats.js';
import { deleteAccount } from './accountDeletion.js';
import { restartCharacter } from './characterRestart.js';
import { resolveFriendRequest, resolveFriendResponse, relationshipStatus } from './game/friends.js';
import {
    findUserByUsername, findFriendshipsBetween, createFriendRequest, reopenFriendRequest,
    findFriendship, setFriendshipStatus, loadFriendsPage, loadFriendCharacter, findUserById, findFriendshipsOf,
} from './friendsQueries.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..');

export function createApp() {
    const app = express();
    app.set('view engine', 'pug');
    app.set('views', path.join(ROOT_DIR, 'views'));
    app.use(express.static(path.join(ROOT_DIR, 'public')));
    app.use(express.urlencoded({ extended: false })); // parses the login/register form posts

    // SESSION_SECRET signs the session cookie. On the server, setup-ec2.sh
    // generates a random one into /etc/black-forest.env and systemd passes it
    // in. A fixed fallback is fine for local development -- there's nothing
    // in a dev session worth protecting -- but the fallback is public (it's in
    // this file), so in production the app refuses to start without a real
    // secret instead of quietly using it.
    if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
        throw new Error('SESSION_SECRET is not set. On the server, run deploy/setup-ec2.sh to create it.');
    }
    app.use(session({
        secret: process.env.SESSION_SECRET || 'black-forest-dev-secret',
        resave: false,
        saveUninitialized: false,
        cookie: { maxAge: 1000 * 60 * 60 * 24 * 7 }, // a week
    }));

    // Makes the logged-in user (if any) available to every template without
    // passing it explicitly from every route.
    app.use((request, response, next) => {
        response.locals.user = request.session.user || null;
        next();
    });

    // The player's Settings (colour theme and text size). A logged-in player's
    // choice lives on their users row, so it follows them to any device; a
    // guest's lives in their session for as long as that lasts. Read on every
    // request so the layout can apply it to every page.
    function loadSettings(request) {
        if (request.session.user) {
            const row = db.prepare('SELECT theme, text_size FROM users WHERE id = ?').get(request.session.user.id);
            return normalizeSettings(row);
        }
        return normalizeSettings(request.session.settings);
    }
    app.use((request, response, next) => {
        response.locals.settings = loadSettings(request);
        next();
    });

    // True when the session points at a character row that still exists --
    // used to warn before New Game quietly overwrites a run in progress.
    function hasExistingRun(request) {
        return Boolean(request.session.characterId
            && db.prepare('SELECT 1 FROM characters WHERE id = ?').get(request.session.characterId));
    }

    // A character mid-fight can't wander off: any page they could use to
    // dodge the fight (Adventure, Inventory, Character Sheet) sends them
    // back to the Combat page until it is resolved. The menu, Dictionary,
    // Account and New Game stay reachable so a fight can never lock a
    // player out of the app itself.
    const LOCKED_DURING_COMBAT = ['/character/adventure', '/character/inventory', '/character/attributes'];
    app.use((request, response, next) => {
        const isLockedPage = request.path === '/character' || LOCKED_DURING_COMBAT.some((prefix) => request.path.startsWith(prefix));
        if (isLockedPage && request.session.characterId) {
            const fighting = db.prepare('SELECT combat_monster_id FROM characters WHERE id = ?').get(request.session.characterId);
            if (fighting && fighting.combat_monster_id) {
                return response.redirect('/character/combat');
            }
        }
        next();
    });

    app.get('/', (request, response) => {
        // A "run" is just a character the session points at -- true for a
        // guest (characterId only) and for a logged-in player alike, so
        // Continue/Character unlock the same way regardless of login.
        response.render('menu', { title: 'The Black Forest', hasRun: Boolean(request.session.characterId) });
    });

    app.get('/login', (request, response) => {
        response.render('login', { title: 'Login', error: null, username: '' });
    });

    app.get('/register', (request, response) => {
        response.render('register', { title: 'Register', error: null, username: '' });
    });

    app.post('/register', (request, response) => {
        const { username, password, confirmPassword } = request.body;

        if (!username || !password || !confirmPassword) {
            return response.status(400).render('register', {
                title: 'Register',
                error: 'Username, password, and password confirmation are all required.',
                username,
            });
        }

        if (password !== confirmPassword) {
            return response.status(400).render('register', {
                title: 'Register',
                error: 'Passwords do not match.',
                username,
            });
        }

        const failures = passwordRequirementFailures(password);
        if (failures.length > 0) {
            return response.status(400).render('register', {
                title: 'Register',
                error: `Password is missing: ${failures.join(', ')}.`,
                username,
            });
        }

        const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
        if (existing) {
            return response.status(409).render('register', {
                title: 'Register',
                error: 'That username is already taken.',
                username,
            });
        }

        const passwordHash = hashPassword(password);
        const result = db.prepare(
            'INSERT INTO users (username, nickname, password_hash) VALUES (?, ?, ?)'
        ).run(username, username, passwordHash);

        request.session.user = { id: Number(result.lastInsertRowid), username, nickname: username };
        response.redirect('/');
    });

    app.post('/login', (request, response) => {
        const { username, password } = request.body;

        const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
        const passwordOk = row && verifyPassword(password, row.password_hash);

        if (!passwordOk) {
            return response.status(401).render('login', {
                title: 'Login',
                error: 'Incorrect username or password.',
                username,
            });
        }

        request.session.user = { id: row.id, username: row.username, nickname: row.nickname };

        // Resume this account's existing character (if it has one) instead
        // of leaving the session pointed at nothing -- without this, Continue
        // and Character stay locked until the player hits New Game again,
        // which creates a second, orphaned character row for the account.
        const existingCharacter = db.prepare('SELECT id FROM characters WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(row.id);
        if (existingCharacter) {
            request.session.characterId = existingCharacter.id;
        }

        response.redirect('/');
    });

    app.post('/logout', (request, response) => {
        request.session.destroy(() => response.redirect('/'));
    });

    app.get('/character/new', (request, response) => {
        response.render('character-new', {
            title: 'Character Creation',
            races: RACES,
            classes: CLASSES,
            error: null,
            name: '',
            race: RACES[0],
            characterClass: CLASSES[0],
            hasExistingRun: hasExistingRun(request),
        });
    });

    app.post('/character/new', (request, response) => {
        const { name, race, class: characterClass } = request.body;

        const renderError = (error) => response.status(400).render('character-new', {
            title: 'Character Creation',
            races: RACES,
            classes: CLASSES,
            error,
            name: name || '',
            race: isValidRace(race) ? race : RACES[0],
            characterClass: isValidClass(characterClass) ? characterClass : CLASSES[0],
            hasExistingRun: hasExistingRun(request),
        });

        if (!name || !name.trim()) {
            return renderError('A character needs a name.');
        }
        if (!isValidRace(race)) {
            return renderError('Choose a race from the list.');
        }
        if (!isValidClass(characterClass)) {
            return renderError('Choose a class from the list.');
        }

        const stats = computeStartingStats(race, characterClass);
        // user_id is NULL for a guest run -- the characters table allows that
        // (see schema.sql), and the session-held characterId is what both
        // guest and logged-in play key off of from here on.
        const userId = request.session.user ? request.session.user.id : null;

        // By convention the lowest-id room (Forest Clearing) is where every
        // new character spawns -- see the comment at the top of seed.js.
        const startingRoom = db.prepare('SELECT id FROM rooms ORDER BY id LIMIT 1').get();

        const result = db.prepare(`
            INSERT INTO characters (
                user_id, name, race, class, health, max_health, mana, max_mana,
                strength, stamina, agility, dexterity, resilience, intelligence, luck,
                attribute_points, current_room_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            userId, name.trim(), race, characterClass,
            stats.maxHealth, stats.maxHealth, stats.maxMana, stats.maxMana,
            stats.strength, stats.stamina, stats.agility, stats.dexterity,
            stats.resilience, stats.intelligence, stats.luck,
            STARTING_ATTRIBUTE_POINTS, startingRoom ? startingRoom.id : null,
        );

        // The room a character spawns in counts as explored from the start.
        if (startingRoom) {
            db.prepare('INSERT INTO character_visited_rooms (character_id, room_id) VALUES (?, ?)')
                .run(result.lastInsertRowid, startingRoom.id);
            db.prepare('UPDATE characters SET rooms_explored = 1 WHERE id = ?').run(result.lastInsertRowid);
        }

        request.session.characterId = Number(result.lastInsertRowid);

        response.redirect('/character/adventure');
    });

    app.get('/character', (request, response) => {
        if (!request.session.characterId) {
            return response.redirect('/character/new');
        }

        const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(request.session.characterId);
        if (!character) {
            // The character behind this session vanished (e.g. a reseeded
            // dev database) -- clear the stale pointer instead of 500ing.
            request.session.characterId = null;
            return response.redirect('/character/new');
        }

        response.render('character-sheet', { title: character.name, character, error: null, allocatableAttributes: ALLOCATABLE_ATTRIBUTES });
    });

    // Restart: same character, fresh start. The Adventure page asks "are you
    // sure?" in a dialog first, since this wipes all progress.
    app.post('/character/restart', (request, response) => {
        if (!request.session.characterId || !restartCharacter(db, request.session.characterId)) {
            request.session.characterId = null;
            return response.redirect('/character/new');
        }

        response.redirect('/character/adventure');
    });

    app.post('/character/attributes', (request, response) => {
        if (!request.session.characterId) {
            return response.redirect('/character/new');
        }

        const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(request.session.characterId);
        if (!character) {
            request.session.characterId = null;
            return response.redirect('/character/new');
        }

        const result = spendAttributePoint(character, request.body.stat);
        if (!result.ok) {
            return response.status(400).render('character-sheet', { title: character.name, character, error: result.error, allocatableAttributes: ALLOCATABLE_ATTRIBUTES });
        }

        const columns = Object.keys(result.changes);
        const assignments = columns.map((column) => `${column} = ?`).join(', ');
        db.prepare(`UPDATE characters SET ${assignments}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`)
            .run(...columns.map((column) => result.changes[column]), character.id);

        response.redirect('/character');
    });

    app.get('/character/adventure', (request, response) => {
        if (!request.session.characterId) {
            return response.redirect('/character/new');
        }

        let character = db.prepare('SELECT * FROM characters WHERE id = ?').get(request.session.characterId);
        if (!character) {
            request.session.characterId = null;
            return response.redirect('/character/new');
        }

        // A character created before Checkpoint 3 (or any other way
        // current_room_id ended up empty) gets dropped into the starting
        // room now, rather than erroring out.
        if (!character.current_room_id) {
            const startingRoom = db.prepare('SELECT id FROM rooms ORDER BY id LIMIT 1').get();
            if (startingRoom) {
                db.prepare('UPDATE characters SET current_room_id = ? WHERE id = ?').run(startingRoom.id, character.id);
                character = db.prepare('SELECT * FROM characters WHERE id = ?').get(character.id);
            }
        }

        const room = character.current_room_id
            ? db.prepare('SELECT * FROM rooms WHERE id = ?').get(character.current_room_id)
            : null;

        if (!room) {
            // No rooms seeded at all -- shouldn't happen past `npm run seed`,
            // but fail with a readable message instead of crashing.
            return response.status(500).render('adventure', {
                title: character.name,
                character,
                room: null,
                exits: [],
                roomItems: [],
                monster: null,
                inventory: [],
                log: [],
                error: 'No rooms are seeded yet. Run "npm run seed" and reload.',
            });
        }

        const exits = db.prepare('SELECT direction, destination_room_id, hint FROM room_exits WHERE room_id = ?').all(room.id);

        const roomItems = db.prepare(`
            SELECT ri.id AS roomItemId, ri.item_id AS itemId, i.name, ri.quantity
            FROM room_items ri JOIN items i ON i.id = ri.item_id
            WHERE ri.room_id = ?
              AND NOT EXISTS (
                  SELECT 1 FROM character_taken_room_items cti
                  WHERE cti.room_item_id = ri.id AND cti.character_id = ?
              )
        `).all(room.id, character.id);

        const monster = room.monster_id
            ? db.prepare('SELECT id, name FROM monsters WHERE id = ?').get(room.monster_id)
            : null;

        const inventory = db.prepare(`
            SELECT ci.item_id AS itemId, i.name, ci.quantity
            FROM character_items ci JOIN items i ON i.id = ci.item_id
            WHERE ci.character_id = ?
        `).all(character.id);

        // Most recent 100 commands, oldest first so the log reads top to bottom.
        const log = db.prepare(`
            SELECT raw_command, response_text, created_at FROM command_log
            WHERE character_id = ? ORDER BY id DESC LIMIT 100
        `).all(character.id).reverse();

        response.render('adventure', { title: character.name, character, room, exits, roomItems, monster, inventory, log, error: null });
    });

    app.post('/character/adventure/command', (request, response) => {
        if (!request.session.characterId) {
            return response.redirect('/character/new');
        }

        const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(request.session.characterId);
        if (!character) {
            request.session.characterId = null;
            return response.redirect('/character/new');
        }
        if (!character.current_room_id) {
            // No room to act in yet -- the Adventure GET route's own guard
            // handles assigning one (unseeded db, pre-Checkpoint-3 character),
            // so just send the player back there instead of duplicating that.
            return response.redirect('/character/adventure');
        }

        const rawCommand = (request.body.command || '').trim();
        if (!rawCommand) {
            // Nothing typed -- nothing to log, just go back.
            return response.redirect('/character/adventure');
        }

        const room = db.prepare('SELECT * FROM rooms WHERE id = ?').get(character.current_room_id);
        const exits = db.prepare('SELECT direction, destination_room_id, hint FROM room_exits WHERE room_id = ?').all(room.id);
        const roomItems = db.prepare(`
            SELECT ri.id AS roomItemId, ri.item_id AS itemId, i.name, ri.quantity
            FROM room_items ri JOIN items i ON i.id = ri.item_id
            WHERE ri.room_id = ?
              AND NOT EXISTS (
                  SELECT 1 FROM character_taken_room_items cti
                  WHERE cti.room_item_id = ri.id AND cti.character_id = ?
              )
        `).all(room.id, character.id);
        const monster = room.monster_id
            ? db.prepare('SELECT id, name FROM monsters WHERE id = ?').get(room.monster_id)
            : null;
        const inventory = db.prepare(`
            SELECT ci.item_id AS itemId, i.name, ci.quantity
            FROM character_items ci JOIN items i ON i.id = ci.item_id
            WHERE ci.character_id = ?
        `).all(character.id);

        const { response: responseText, effects } = resolveCommand(rawCommand, { room, exits, roomItems, monster, inventory });

        let startedCombat = false;
        for (const effect of effects) {
            if (effect.type === 'move') {
                db.prepare("UPDATE characters SET current_room_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
                    .run(effect.destinationRoomId, character.id);
                // Record both rooms: the destination is new ground, and the
                // room being left covers characters made before rooms were
                // tracked (their starting room was never recorded).
                const markVisited = db.prepare('INSERT OR IGNORE INTO character_visited_rooms (character_id, room_id) VALUES (?, ?)');
                markVisited.run(character.id, character.current_room_id);
                markVisited.run(character.id, effect.destinationRoomId);
                db.prepare('UPDATE characters SET rooms_explored = (SELECT COUNT(*) FROM character_visited_rooms WHERE character_id = ?) WHERE id = ?')
                    .run(character.id, character.id);
            } else if (effect.type === 'take') {
                // room_items is shared/permanent world data -- taking an item
                // only marks it taken for THIS character, so other
                // characters (and new runs) still see it in the room.
                db.prepare('INSERT INTO character_taken_room_items (character_id, room_item_id) VALUES (?, ?)')
                    .run(character.id, effect.roomItemId);

                const existing = db.prepare('SELECT id, quantity FROM character_items WHERE character_id = ? AND item_id = ?')
                    .get(character.id, effect.itemId);
                if (existing) {
                    db.prepare('UPDATE character_items SET quantity = quantity + 1 WHERE id = ?').run(existing.id);
                } else {
                    db.prepare('INSERT INTO character_items (character_id, item_id, quantity, is_equipped) VALUES (?, ?, 1, 0)')
                        .run(character.id, effect.itemId);
                }
            } else if (effect.type === 'start_combat') {
                // The fight's running HP lives on the character, separate
                // from the monster's shared base stats, so two characters
                // can fight the same monster type independently.
                const monsterRow = db.prepare('SELECT health FROM monsters WHERE id = ?').get(effect.monsterId);
                db.prepare('UPDATE characters SET combat_monster_id = ?, combat_monster_health = ? WHERE id = ?')
                    .run(effect.monsterId, monsterRow.health, character.id);
                startedCombat = true;
            }
        }

        db.prepare('INSERT INTO command_log (character_id, raw_command, response_text) VALUES (?, ?, ?)')
            .run(character.id, rawCommand, responseText);

        response.redirect(startedCombat ? '/character/combat' : '/character/adventure');
    });

    // The Combat page. Only reachable mid-fight: FIGHT on the Adventure page
    // records combat_monster_id on the character, and anyone without one is
    // sent back to the Adventure. There is deliberately no way to leave
    // from here except finishing the fight (win, lose, or Run).
    app.get('/character/combat', (request, response) => {
        if (!request.session.characterId) {
            return response.redirect('/character/new');
        }

        const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(request.session.characterId);
        if (!character) {
            request.session.characterId = null;
            return response.redirect('/character/new');
        }
        if (!character.combat_monster_id) {
            return response.redirect('/character/adventure');
        }

        const monster = db.prepare('SELECT id, name, health FROM monsters WHERE id = ?').get(character.combat_monster_id);

        // Class skills first, then the universal actions (Dodge/Heal/Run).
        const skills = db.prepare(`
            SELECT id, name, class, mana_cost, effect_type, power, description
            FROM skills
            WHERE (class = ? OR class IS NULL) AND min_level <= ?
            ORDER BY class IS NULL, id
        `).all(character.class, character.level);

        // One-time message from the last round, shown once then cleared.
        const message = request.session.combatMessage || null;
        request.session.combatMessage = null;

        response.render('combat', {
            title: 'Combat',
            character,
            monster,
            monsterHealth: character.combat_monster_health,
            skills,
            message,
            error: null,
        });
    });

    // Resolves one round of the current fight. The pure math lives in
    // game/combat.js and game/leveling.js; this route just loads the rows,
    // applies the result, and writes combat_logs when the fight ends.
    app.post('/character/combat/action', (request, response) => {
        if (!request.session.characterId) {
            return response.redirect('/character/new');
        }

        const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(request.session.characterId);
        if (!character) {
            request.session.characterId = null;
            return response.redirect('/character/new');
        }
        if (!character.combat_monster_id) {
            return response.redirect('/character/adventure');
        }

        // Re-check the skill is one this character may use, since the form
        // value could be stale or edited -- same ownership idea as the
        // inventory routes.
        const skill = db.prepare(`
            SELECT * FROM skills
            WHERE id = ? AND (class = ? OR class IS NULL) AND min_level <= ?
        `).get(Number(request.body.skillId), character.class, character.level);
        if (!skill) {
            request.session.combatMessage = "You can't do that.";
            return response.redirect('/character/combat');
        }

        const monsterRow = db.prepare('SELECT * FROM monsters WHERE id = ?').get(character.combat_monster_id);
        const result = resolveCombatRound(
            character,
            { name: monsterRow.name, health: character.combat_monster_health, attack: monsterRow.attack, defense: monsterRow.defense },
            skill
        );

        if (!result.ok) {
            // Rejected (not enough mana): no turn spent, nothing changes.
            request.session.combatMessage = result.error;
            return response.redirect('/character/combat');
        }

        const newMana = result.newMana;
        const endFight = (outcome, xpGained, gold, text) => {
            db.prepare('INSERT INTO combat_logs (character_id, monster_id, outcome, xp_gained, gold_gained) VALUES (?, ?, ?, ?, ?)')
                .run(character.id, monsterRow.id, outcome, xpGained, gold);
            db.prepare('INSERT INTO command_log (character_id, raw_command, response_text) VALUES (?, ?, ?)')
                .run(character.id, 'FIGHT', text);
            return response.redirect('/character/adventure');
        };

        if (result.monsterDefeated) {
            const gained = applyXpGain(character, monsterRow.xp_reward);
            db.prepare(`
                UPDATE characters
                SET health = ?, mana = ?, xp = ?, level = ?, attribute_points = ?, max_health = ?, max_mana = ?,
                    gold = gold + ?, monsters_defeated = monsters_defeated + 1,
                    combat_monster_id = NULL, combat_monster_health = NULL,
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                WHERE id = ?
            `).run(result.characterHealth, gained.maxMana, gained.xp, gained.level, gained.attributePoints,
                gained.maxHealth, gained.maxMana, monsterRow.gold_reward, character.id);

            // Mana has no other way to recover, so winning a fight refills it.
            let text = `${result.message} You gain ${monsterRow.xp_reward} XP and ${monsterRow.gold_reward} gold, and your mana is restored.`;
            if (gained.leveledUp) {
                text += ` You reach level ${gained.level}! You have ${gained.attributePoints} Attribute Points to spend.`;
            }
            return endFight('victory', monsterRow.xp_reward, monsterRow.gold_reward, text);
        }

        if (result.characterDefeated) {
            // No death/respawn system yet -- leave the character on 1 health
            // so they aren't stuck at 0.
            db.prepare(`
                UPDATE characters
                SET health = 1, mana = ?, combat_monster_id = NULL, combat_monster_health = NULL,
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                WHERE id = ?
            `).run(newMana, character.id);
            return endFight('defeat', 0, 0, `${result.message} You come to, barely alive.`);
        }

        if (result.fled) {
            db.prepare(`
                UPDATE characters
                SET mana = ?, combat_monster_id = NULL, combat_monster_health = NULL,
                    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
                WHERE id = ?
            `).run(newMana, character.id);
            return endFight('fled', 0, 0, result.message);
        }

        // Fight continues: save this round and stay on the Combat page.
        db.prepare(`
            UPDATE characters
            SET health = ?, mana = ?, combat_monster_health = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            WHERE id = ?
        `).run(result.characterHealth, newMana, result.monsterHealth, character.id);
        request.session.combatMessage = result.message;
        response.redirect('/character/combat');
    });

    app.get('/character/inventory', (request, response) => {
        if (!request.session.characterId) {
            return response.redirect('/character/new');
        }

        const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(request.session.characterId);
        if (!character) {
            request.session.characterId = null;
            return response.redirect('/character/new');
        }

        const inventory = db.prepare(`
            SELECT ci.id AS characterItemId, i.id AS itemId, i.name, i.item_type, i.description,
                   i.attack_bonus, i.defense_bonus, i.heal_amount, ci.quantity, ci.is_equipped
            FROM character_items ci JOIN items i ON i.id = ci.item_id
            WHERE ci.character_id = ?
            ORDER BY i.name
        `).all(character.id);

        response.render('inventory', { title: 'Inventory', character, inventory });
    });

    // Shared by the three inventory action routes below: loads the
    // character_item row (joined with its item) and checks it actually
    // belongs to this session's character, so one player can't equip or
    // drop a row by guessing another character's characterItemId.
    function loadOwnedCharacterItem(characterId, characterItemId) {
        return db.prepare(`
            SELECT ci.id AS characterItemId, ci.quantity, ci.is_equipped,
                   i.id AS itemId, i.name, i.item_type, i.heal_amount
            FROM character_items ci JOIN items i ON i.id = ci.item_id
            WHERE ci.id = ? AND ci.character_id = ?
        `).get(characterItemId, characterId);
    }

    app.post('/character/inventory/equip', (request, response) => {
        if (!request.session.characterId) {
            return response.redirect('/character/new');
        }

        const characterItem = loadOwnedCharacterItem(request.session.characterId, request.body.characterItemId);
        if (characterItem) {
            const result = resolveEquip(characterItem, characterItem);
            if (result.ok) {
                db.prepare('UPDATE character_items SET is_equipped = ? WHERE id = ?')
                    .run(result.isEquipped, characterItem.characterItemId);
            }
        }

        response.redirect('/character/inventory');
    });

    app.post('/character/inventory/use', (request, response) => {
        if (!request.session.characterId) {
            return response.redirect('/character/new');
        }

        const character = db.prepare('SELECT * FROM characters WHERE id = ?').get(request.session.characterId);
        const characterItem = character && loadOwnedCharacterItem(character.id, request.body.characterItemId);
        if (character && characterItem) {
            const result = resolveUse(character, characterItem, characterItem);
            if (result.ok) {
                db.prepare("UPDATE characters SET health = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?")
                    .run(result.newHealth, character.id);

                if (result.removeRow) {
                    db.prepare('DELETE FROM character_items WHERE id = ?').run(characterItem.characterItemId);
                } else {
                    db.prepare('UPDATE character_items SET quantity = ? WHERE id = ?')
                        .run(result.newQuantity, characterItem.characterItemId);
                }
            }
        }

        response.redirect('/character/inventory');
    });

    app.post('/character/inventory/drop', (request, response) => {
        if (!request.session.characterId) {
            return response.redirect('/character/new');
        }

        const characterItem = loadOwnedCharacterItem(request.session.characterId, request.body.characterItemId);
        if (characterItem) {
            db.prepare('DELETE FROM character_items WHERE id = ?').run(characterItem.characterItemId);
        }

        response.redirect('/character/inventory');
    });

    // Open to everyone: a logged-in player's choices are saved to their
    // account, a guest's to their session.
    //
    // ?from=adventure (the Adventure page's Settings button) sends the back
    // button to the Adventure page instead of the Menu, the same way the
    // Dictionary does. Anything else, or nothing, falls back to the Menu.
    function settingsPageLocals(request) {
        const fromAdventure = request.query.from === 'adventure';
        return {
            title: 'Settings',
            fromAdventure,
            returnTo: fromAdventure ? '/character/adventure' : '/',
        };
    }

    app.get('/settings', (request, response) => {
        response.render('settings', { ...settingsPageLocals(request), error: null, saved: false });
    });

    app.post('/settings', (request, response) => {
        const result = resolveSettings(request.body);
        if (!result.ok) {
            return response.status(400).render('settings', { ...settingsPageLocals(request), error: result.error, saved: false });
        }

        if (request.session.user) {
            db.prepare('UPDATE users SET theme = ?, text_size = ? WHERE id = ?')
                .run(result.settings.theme, result.settings.textSize, request.session.user.id);
        } else {
            request.session.settings = result.settings;
        }

        // This response was already given the old settings by the middleware
        // above, so swap in the new ones before the page is drawn.
        response.locals.settings = result.settings;
        response.render('settings', { ...settingsPageLocals(request), error: null, saved: true });
    });

    // One place that draws the Account page, so every path (first visit,
    // saved, rejected) shows the same account details and adventure stats.
    function renderAccount(request, response, { status = 200, error = null, saved = false } = {}) {
        const userId = request.session.user.id;
        const account = db.prepare('SELECT username, nickname, is_public FROM users WHERE id = ?').get(userId);
        const stats = getAdventureStats(db, userId);
        return response.status(status).render('account', { title: 'Account', account, stats, error, saved });
    }

    app.get('/account', (request, response) => {
        if (!request.session.user) {
            return response.redirect('/login');
        }

        renderAccount(request, response);
    });

    app.post('/account', (request, response) => {
        if (!request.session.user) {
            return response.redirect('/login');
        }

        const { nickname } = request.body;
        // Checkboxes only appear in the POST body when checked, so a toggle
        // left off arrives as undefined -- that's what "unchecked" looks like.
        const isPublic = request.body.isPublic ? 1 : 0;

        if (!nickname || !nickname.trim()) {
            return renderAccount(request, response, { status: 400, error: 'Nickname cannot be empty.' });
        }

        db.prepare('UPDATE users SET nickname = ?, is_public = ? WHERE id = ?')
            .run(nickname.trim(), isPublic, request.session.user.id);

        request.session.user.nickname = nickname.trim();

        renderAccount(request, response, { saved: true });
    });

    // Permanent. Asks for the password again so a stray click (or someone
    // at an unattended, logged-in computer) can't wipe an account.
    app.post('/account/delete', (request, response) => {
        if (!request.session.user) {
            return response.redirect('/login');
        }

        const userId = request.session.user.id;
        const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId);
        const password = request.body.password;

        if (!row || typeof password !== 'string' || !verifyPassword(password, row.password_hash)) {
            return renderAccount(request, response, {
                status: 400,
                error: 'Incorrect password. Your account was not deleted.',
            });
        }

        deleteAccount(db, userId);
        request.session.destroy(() => response.redirect('/'));
    });

    // Public to everyone, logged in or not -- the page only ever shows the
    // top 20 characters of accounts that haven't marked themselves private.
    app.get('/leaderboard', (request, response) => {
        const me = request.session.user ? request.session.user.id : null;
        const search = normalizeSearch(request.query.q);
        const entries = getPublicLeaderboard(db, undefined, search);

        // Logged-in players get an Add-friend button per row; which button
        // (or label) depends on where they already stand with that player.
        const myFriendships = me ? findFriendshipsOf(db, me) : [];
        const friendStates = {};
        for (const entry of entries) {
            friendStates[entry.userId] = relationshipStatus(myFriendships, me, entry.userId);
        }

        // One-time result of the last Add-friend click, shown once.
        const message = request.session.leaderboardMessage || null;
        request.session.leaderboardMessage = null;

        response.render('leaderboard', {
            title: 'Leaderboard',
            heading: 'Leaderboard',
            intro: "The top adventurers in the forest, ranked by monsters defeated plus rooms explored. Level breaks ties. Players who keep their account private don't appear.",
            emptyMessage: search
                ? `No players found with "${search}" in their nickname.`
                : 'Nobody has made the board yet. Log in, play, and your character could be first.',
            showSearch: true,
            search,
            backHref: '/',
            backLabel: 'Return to Menu',
            entries,
            currentUserId: me,
            showFriendActions: Boolean(me),
            friendStates,
            message,
        });
    });

    // Friends need an account, so everything here sends a logged-out visitor
    // to Login. A one-time message from the last action rides in the session
    // (the same way Combat does) so a successful POST can redirect and a
    // refresh won't resubmit the form.
    function renderFriends(request, response, { status = 200, error = null, username = '' } = {}) {
        const notice = request.session.friendsNotice || null;
        request.session.friendsNotice = null;
        response.status(status).render('friends', {
            title: 'Friends',
            ...loadFriendsPage(db, request.session.user.id),
            notice,
            error,
            username,
        });
    }

    app.get('/friends', (request, response) => {
        if (!request.session.user) {
            return response.redirect('/login');
        }
        renderFriends(request, response);
    });

    app.post('/friends/request', (request, response) => {
        if (!request.session.user) {
            return response.redirect('/login');
        }

        const me = request.session.user.id;
        // The Friends page sends a typed username; a Leaderboard row sends
        // the player's id instead, so public pages never have to show login
        // usernames (only nicknames).
        const typedName = (request.body.username || '').trim();
        const byId = !typedName && /^\d+$/.test(String(request.body.userId || ''));
        const addressee = byId
            ? findUserById(db, Number(request.body.userId))
            : (typedName ? findUserByUsername(db, typedName) : undefined);
        const existing = addressee ? findFriendshipsBetween(db, me, addressee.id) : [];

        // Only the Leaderboard asks to come back to itself; anything else
        // (including a tampered value) goes to the Friends page.
        const fromLeaderboard = request.body.returnTo === 'leaderboard';

        const result = byId && !addressee
            ? { ok: false, error: 'That player was not found.' }
            : resolveFriendRequest(me, typedName, addressee, existing);

        if (!result.ok) {
            if (fromLeaderboard) {
                request.session.leaderboardMessage = { type: 'danger', text: result.error };
                return response.redirect('/leaderboard');
            }
            return renderFriends(request, response, { status: 400, error: result.error, username: typedName });
        }

        if (result.action === 'reopen') {
            reopenFriendRequest(db, result.friendshipId, me, addressee.id);
        } else {
            createFriendRequest(db, me, addressee.id);
        }

        const sent = `Friend request sent to ${addressee.nickname}.`;
        if (fromLeaderboard) {
            request.session.leaderboardMessage = { type: 'success', text: sent };
            return response.redirect('/leaderboard');
        }
        request.session.friendsNotice = sent;
        response.redirect('/friends');
    });

    // The same ranking as the public board, scoped to you and your accepted
    // friends. It includes friends who are private on the public board, since
    // friends can already see each other's characters.
    app.get('/friends/leaderboard', (request, response) => {
        if (!request.session.user) {
            return response.redirect('/login');
        }

        response.render('leaderboard', {
            title: 'Friends Leaderboard',
            heading: 'Friends Leaderboard',
            intro: 'You and your friends, ranked by monsters defeated plus rooms explored, with level as the tiebreaker. Friends show up here even if their account is private on the public Leaderboard.',
            emptyMessage: 'Nobody in your friend group has a character yet.',
            backHref: '/friends',
            backLabel: 'Return to Friends',
            entries: getFriendsLeaderboard(db, request.session.user.id),
            currentUserId: request.session.user.id,
            showFriendActions: false,
            friendStates: {},
            message: null,
        });
    });

    // A friend's character sheet, read-only. Friends can see each other's
    // sheets even if that account is private on the Leaderboard -- privacy
    // there only controls the public ranking. Anyone who isn't an accepted
    // friend (stranger, pending, declined) gets the same "not found" as a
    // player that doesn't exist, so the page can't be used to probe accounts.
    app.get('/friends/:userId/character', (request, response) => {
        if (!request.session.user) {
            return response.redirect('/login');
        }

        const friendId = Number(request.params.userId);
        const friendship = Number.isInteger(friendId)
            ? findFriendshipsBetween(db, request.session.user.id, friendId).find((row) => row.status === 'accepted')
            : undefined;
        const friend = friendship ? loadFriendCharacter(db, friendId) : undefined;

        if (!friend) {
            return response.status(404).render('friend-character', { title: 'Not found', notFound: true });
        }

        response.render('friend-character', {
            title: friend.character ? friend.character.name : friend.nickname,
            notFound: false,
            friendNickname: friend.nickname,
            character: friend.character,
            allocatableAttributes: ALLOCATABLE_ATTRIBUTES,
        });
    });

    app.post('/friends/:id/respond', (request, response) => {
        if (!request.session.user) {
            return response.redirect('/login');
        }

        const friendship = findFriendship(db, Number(request.params.id));
        const result = resolveFriendResponse(request.session.user.id, friendship, request.body.decision);
        if (!result.ok) {
            return renderFriends(request, response, { status: 400, error: result.error });
        }

        setFriendshipStatus(db, friendship.id, result.status);
        request.session.friendsNotice = result.status === 'accepted' ? 'Friend request accepted.' : 'Friend request declined.';
        response.redirect('/friends');
    });

    app.get('/dictionary', (request, response) => {
        // Reachable regardless of login or run state, like the Menu Page
        // section of the spec describes -- no session guard here.
        //
        // ?from=adventure sends the "back" button to the Adventure page
        // instead of the Menu -- anything else (including it being absent)
        // falls back to Menu, which is also where a bare /dictionary visit
        // (typed directly, bookmarked, etc.) should land.
        const returnTo = request.query.from === 'adventure' ? '/character/adventure' : '/';
        response.render('dictionary', { title: 'Dictionary', entries: DICTIONARY_ENTRIES, returnTo });
    });

    app.get('/health', (request, response) => {
        response.json({ status: 'ok', uptime: process.uptime() });
    });

    return app;
}