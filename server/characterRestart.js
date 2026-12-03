// server/characterRestart.js
//
// Restart on the Adventure page: start the SAME character over. Name, race and
// class are kept; everything earned is wiped and the character is put back
// exactly as character creation leaves a brand-new one -- level 1, starting
// stats, no items, back in the first room with only that room explored.
//
// One transaction, so a restart either fully happens or doesn't happen.

import { computeStartingStats, STARTING_ATTRIBUTE_POINTS } from './game/characterCreation.js';

// Returns true if the character was reset, false if it doesn't exist.
export function restartCharacter(db, characterId) {
    const character = db.prepare('SELECT race, class FROM characters WHERE id = ?').get(characterId);
    if (!character) {
        return false;
    }

    const stats = computeStartingStats(character.race, character.class);
    // Same convention as character creation: the lowest-id room is the start.
    const startingRoom = db.prepare('SELECT id FROM rooms ORDER BY id LIMIT 1').get();

    db.exec('BEGIN');
    try {
        for (const table of [
            'character_items',
            'character_visited_rooms',
            'character_taken_room_items',
            'combat_logs',
            'command_log',
        ]) {
            db.prepare(`DELETE FROM ${table} WHERE character_id = ?`).run(characterId);
        }

        db.prepare(`
            UPDATE characters SET
                level = 1, xp = 0, gold = 0,
                health = ?, max_health = ?, mana = ?, max_mana = ?,
                strength = ?, stamina = ?, agility = ?, dexterity = ?,
                resilience = ?, intelligence = ?, luck = ?,
                attribute_points = ?,
                current_room_id = ?,
                monsters_defeated = 0, rooms_explored = 0,
                is_alive = 1,
                combat_monster_id = NULL, combat_monster_health = NULL,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            WHERE id = ?
        `).run(
            stats.maxHealth, stats.maxHealth, stats.maxMana, stats.maxMana,
            stats.strength, stats.stamina, stats.agility, stats.dexterity,
            stats.resilience, stats.intelligence, stats.luck,
            STARTING_ATTRIBUTE_POINTS,
            startingRoom ? startingRoom.id : null,
            characterId,
        );

        if (startingRoom) {
            db.prepare('INSERT INTO character_visited_rooms (character_id, room_id) VALUES (?, ?)')
                .run(characterId, startingRoom.id);
            db.prepare('UPDATE characters SET rooms_explored = 1 WHERE id = ?').run(characterId);
        }

        db.exec('COMMIT');
    } catch (error) {
        db.exec('ROLLBACK');
        throw error;
    }
    return true;
}