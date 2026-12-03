// test/restart.test.js
//
// Final showcase: the Adventure page's Restart button starts the same
// character over. Identity (name/race/class) stays; progress is wiped.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';

process.env.DATA_FILE = path.join(os.tmpdir(), `black-forest-test-${process.pid}-restart.db`);

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db/connection.js');
await import('../server/db/seed.js');
const request = (await import('supertest')).default;

const PASSWORD = 'Forest1!';
let counter = 0;

async function guestWithCharacter(race = 'Fae', cls = 'Rogue') {
    const agent = request.agent(createApp());
    await agent.post('/character/new').type('form').send({ name: `Phoenix${++counter}`, race, class: cls });
    return agent;
}

const get = (id) => db.prepare('SELECT * FROM characters WHERE id = ?').get(id);
const count = (sql, ...a) => db.prepare(sql).get(...a).n;

// Gives the character a pile of "progress" in every place it can live.
function advance(id) {
    const item = db.prepare('SELECT id FROM items LIMIT 1').get().id;
    const rooms = db.prepare('SELECT id FROM rooms ORDER BY id').all();
    const monster = db.prepare('SELECT id FROM monsters LIMIT 1').get().id;
    const roomItem = db.prepare('SELECT id FROM room_items LIMIT 1').get().id;
    db.prepare('INSERT INTO character_items (character_id, item_id) VALUES (?, ?)').run(id, item);
    for (const r of rooms.slice(0, 3)) {
        db.prepare('INSERT OR IGNORE INTO character_visited_rooms (character_id, room_id) VALUES (?, ?)').run(id, r.id);
    }
    db.prepare('INSERT INTO character_taken_room_items (character_id, room_item_id) VALUES (?, ?)').run(id, roomItem);
    db.prepare("INSERT INTO combat_logs (character_id, monster_id, outcome) VALUES (?, ?, 'won')").run(id, monster);
    db.prepare("INSERT INTO command_log (character_id, raw_command, response_text) VALUES (?, 'LOOK', 'x')").run(id);
    db.prepare(`UPDATE characters SET level = 6, xp = 400, gold = 99, strength = 40, max_health = 300, health = 3,
        attribute_points = 0, current_room_id = ?, monsters_defeated = 12, rooms_explored = 3, is_alive = 0,
        combat_monster_id = ?, combat_monster_health = 5 WHERE id = ?`).run(rooms[2].id, monster, id);
}

test('Restart puts the same character back to a fresh start', async () => {
    const agent = await guestWithCharacter();
    const id = db.prepare('SELECT MAX(id) AS id FROM characters').get().id;
    const fresh = get(id);
    advance(id);

    const response = await agent.post('/character/restart');
    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/character/adventure');

    const after = get(id);
    for (const key of ['name', 'race', 'class', 'level', 'xp', 'gold', 'health', 'max_health', 'mana', 'max_mana',
        'strength', 'stamina', 'agility', 'dexterity', 'resilience', 'intelligence', 'luck', 'attribute_points',
        'current_room_id', 'monsters_defeated', 'rooms_explored', 'is_alive']) {
        assert.equal(after[key], fresh[key], key);
    }
    assert.equal(after.combat_monster_id, null);
    assert.equal(after.combat_monster_health, null);
});

test('Restart does not create a second character', async () => {
    const agent = await guestWithCharacter();
    const before = count('SELECT COUNT(*) AS n FROM characters');
    await agent.post('/character/restart');
    assert.equal(count('SELECT COUNT(*) AS n FROM characters'), before);
});

test('Restart clears items, map progress, taken items and logs', async () => {
    const agent = await guestWithCharacter();
    const id = db.prepare('SELECT MAX(id) AS id FROM characters').get().id;
    advance(id);
    await agent.post('/character/restart');

    assert.equal(count('SELECT COUNT(*) AS n FROM character_items WHERE character_id = ?', id), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM character_taken_room_items WHERE character_id = ?', id), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM combat_logs WHERE character_id = ?', id), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM command_log WHERE character_id = ?', id), 0);
    // Only the starting room is explored again.
    assert.equal(count('SELECT COUNT(*) AS n FROM character_visited_rooms WHERE character_id = ?', id), 1);
});

test('the restarted adventure is playable from the first room', async () => {
    const agent = await guestWithCharacter();
    const id = db.prepare('SELECT MAX(id) AS id FROM characters').get().id;
    advance(id);
    await agent.post('/character/restart');

    const page = await agent.get('/character/adventure');
    assert.equal(page.status, 200);
    assert.match(page.text, /Forest Clearing/);
    assert.match(page.text, /Nothing typed yet/);
});

test('every class and race restarts to its own starting stats', async () => {
    const agent = await guestWithCharacter('Dwarf', 'Mage');
    const id = db.prepare('SELECT MAX(id) AS id FROM characters').get().id;
    const fresh = get(id);
    advance(id);
    await agent.post('/character/restart');
    assert.equal(get(id).max_mana, fresh.max_mana);
    assert.equal(get(id).intelligence, fresh.intelligence);
});

test('Restart leaves other characters alone', async () => {
    const other = await guestWithCharacter();
    const otherId = db.prepare('SELECT MAX(id) AS id FROM characters').get().id;
    advance(otherId);
    const mine = await guestWithCharacter();
    await mine.post('/character/restart');
    assert.equal(get(otherId).level, 6);
    assert.equal(count('SELECT COUNT(*) AS n FROM character_items WHERE character_id = ?', otherId), 1);
    void other;
});

test('a logged-in player keeps the character on their account after Restart', async () => {
    const agent = request.agent(createApp());
    const username = `rs${++counter}${process.pid}`;
    await agent.post('/register').type('form').send({ username, password: PASSWORD, confirmPassword: PASSWORD });
    await agent.post('/character/new').type('form').send({ name: 'Keeper', race: 'Human', class: 'Warrior' });
    const user = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    const id = db.prepare('SELECT id FROM characters WHERE user_id = ?').get(user.id).id;
    advance(id);
    await agent.post('/character/restart');
    assert.equal(get(id).user_id, user.id);
    assert.equal(get(id).level, 1);
});

test('the Adventure page has a Restart button with a confirmation dialog', async () => {
    const agent = await guestWithCharacter();
    const html = (await agent.get('/character/adventure')).text;
    assert.match(html, /data-bs-target="#restartModal"/);
    assert.match(html, /action="\/character\/restart"/);
    assert.match(html, /cannot be undone/);
    assert.match(html, /Keep playing/);
});

test('without a character, Restart sends the visitor to character creation', async () => {
    const response = await request(createApp()).post('/character/restart');
    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/character/new');
});
test('the Adventure page has no Save button, since progress saves automatically', async () => {
    const agent = await guestWithCharacter();
    const html = (await agent.get('/character/adventure')).text;
    assert.doesNotMatch(html, />Save</);
    assert.match(html, />Restart</);
});