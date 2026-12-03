// test/accountStats.test.js
//
// Final showcase: the Account page shows adventure statistics (monsters
// defeated, treasures found, rooms explored), as the spec lists. Covers the
// query itself and the page that shows it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';

process.env.DATA_FILE = path.join(os.tmpdir(), `black-forest-test-${process.pid}-accountStats.db`);

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db/connection.js');
const { getAdventureStats } = await import('../server/accountStats.js');
await import('../server/db/seed.js');
const request = (await import('supertest')).default;

const VALID_PASSWORD = 'Forest1!';
let counter = 0;

async function playerWithCharacter(name = `Stat${++counter}`) {
    const agent = request.agent(createApp());
    const username = `stats${++counter}${process.pid}`;
    await agent.post('/register').type('form')
        .send({ username, password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    await agent.post('/character/new').type('form').send({ name, race: 'Human', class: 'Warrior' });
    const user = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    const character = db.prepare('SELECT id FROM characters WHERE user_id = ? ORDER BY id DESC').get(user.id);
    return { agent, userId: user.id, characterId: character.id };
}

// A room item holding a treasure, and one holding an ordinary item.
function makeRoomItems() {
    const room = db.prepare("INSERT INTO rooms (name, description) VALUES ('Stats Room', 'A room.')").run().lastInsertRowid;
    const treasureId = db.prepare("INSERT INTO items (name, item_type, is_treasure, point_value, description) VALUES (?, 'treasure', 1, 10, 'Shiny.')").run(`Gem ${++counter}`).lastInsertRowid;
    const junkId = db.prepare("INSERT INTO items (name, item_type, is_treasure, point_value, description) VALUES (?, 'consumable', 0, 0, 'Meh.')").run(`Herb ${++counter}`).lastInsertRowid;
    const treasureRoomItem = db.prepare('INSERT INTO room_items (room_id, item_id, quantity) VALUES (?, ?, 1)').run(room, treasureId).lastInsertRowid;
    const junkRoomItem = db.prepare('INSERT INTO room_items (room_id, item_id, quantity) VALUES (?, ?, 1)').run(room, junkId).lastInsertRowid;
    return { treasureRoomItem, junkRoomItem };
}

function statRow(html, label) {
    const match = html.match(new RegExp(`${label}</dt><dd[^>]*>(\\d+)</dd>`));
    return match ? Number(match[1]) : null;
}

test('a fresh character has zero monsters and treasures, and one room explored', async () => {
    const { userId } = await playerWithCharacter('Fresh');
    const stats = getAdventureStats(db, userId);
    assert.equal(stats.characterName, 'Fresh');
    assert.equal(stats.monstersDefeated, 0);
    assert.equal(stats.treasuresFound, 0);
    assert.equal(stats.roomsExplored, 1);
});

test('an account with no character has no stats', async () => {
    const agent = request.agent(createApp());
    const username = `nochar${++counter}${process.pid}`;
    await agent.post('/register').type('form')
        .send({ username, password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const user = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    assert.equal(getAdventureStats(db, user.id), null);
});

test('monsters and rooms come from the character; treasures count only treasure takes', async () => {
    const { userId, characterId } = await playerWithCharacter('Hunter');
    const { treasureRoomItem, junkRoomItem } = makeRoomItems();
    db.prepare('UPDATE characters SET monsters_defeated = 4, rooms_explored = 7 WHERE id = ?').run(characterId);
    db.prepare('INSERT INTO character_taken_room_items (character_id, room_item_id) VALUES (?, ?)').run(characterId, treasureRoomItem);
    db.prepare('INSERT INTO character_taken_room_items (character_id, room_item_id) VALUES (?, ?)').run(characterId, junkRoomItem);

    const stats = getAdventureStats(db, userId);
    assert.equal(stats.monstersDefeated, 4);
    assert.equal(stats.roomsExplored, 7);
    assert.equal(stats.treasuresFound, 1, 'the ordinary item is not a treasure');
});

test('another character\'s finds are not counted', async () => {
    const mine = await playerWithCharacter('Mine');
    const theirs = await playerWithCharacter('Theirs');
    const { treasureRoomItem } = makeRoomItems();
    db.prepare('INSERT INTO character_taken_room_items (character_id, room_item_id) VALUES (?, ?)').run(theirs.characterId, treasureRoomItem);

    assert.equal(getAdventureStats(db, mine.userId).treasuresFound, 0);
    assert.equal(getAdventureStats(db, theirs.userId).treasuresFound, 1);
});

test('the stats belong to the newest character', async () => {
    const { agent, userId, characterId } = await playerWithCharacter('Older');
    db.prepare('UPDATE characters SET monsters_defeated = 9 WHERE id = ?').run(characterId);
    await agent.post('/character/new').type('form').send({ name: 'Newer', race: 'Human', class: 'Mage' });

    const stats = getAdventureStats(db, userId);
    assert.equal(stats.characterName, 'Newer');
    assert.equal(stats.monstersDefeated, 0);
});

test('the Account page shows the three statistics', async () => {
    const { agent, characterId } = await playerWithCharacter('Shown');
    const { treasureRoomItem } = makeRoomItems();
    db.prepare('UPDATE characters SET monsters_defeated = 3, rooms_explored = 5 WHERE id = ?').run(characterId);
    db.prepare('INSERT INTO character_taken_room_items (character_id, room_item_id) VALUES (?, ?)').run(characterId, treasureRoomItem);

    const html = (await agent.get('/account')).text;
    assert.match(html, /Adventure statistics/);
    assert.match(html, /your newest character, Shown/i);
    assert.equal(statRow(html, 'Monsters defeated'), 3);
    assert.equal(statRow(html, 'Treasures found'), 1);
    assert.equal(statRow(html, 'Rooms explored'), 5);
});

test('the Account page invites a player with no character to start one', async () => {
    const agent = request.agent(createApp());
    await agent.post('/register').type('form')
        .send({ username: `empty${++counter}${process.pid}`, password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const html = (await agent.get('/account')).text;
    assert.match(html, /No adventure yet/);
    assert.equal(statRow(html, 'Monsters defeated'), null);
});

test('the statistics stay on the page after saving, and after a rejected save', async () => {
    const { agent, characterId } = await playerWithCharacter('Saver');
    db.prepare('UPDATE characters SET monsters_defeated = 2 WHERE id = ?').run(characterId);

    const saved = await agent.post('/account').type('form').send({ nickname: 'Saver', isPublic: 'on' });
    assert.equal(saved.status, 200);
    assert.equal(statRow(saved.text, 'Monsters defeated'), 2);

    const rejected = await agent.post('/account').type('form').send({ nickname: '   ' });
    assert.equal(rejected.status, 400);
    assert.match(rejected.text, /Nickname cannot be empty/);
    assert.equal(statRow(rejected.text, 'Monsters defeated'), 2);
});

test('a logged-out visitor is still sent to Login', async () => {
    const response = await request(createApp()).get('/account');
    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/login');
});