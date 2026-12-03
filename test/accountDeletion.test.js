// test/accountDeletion.test.js
//
// Final showcase: a player can delete their account. Everything that belongs
// to it goes (characters, inventory, progress, friendships); other players'
// data stays.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';

process.env.DATA_FILE = path.join(os.tmpdir(), `black-forest-test-${process.pid}-accountDeletion.db`);

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db/connection.js');
await import('../server/db/seed.js');
const request = (await import('supertest')).default;

const PASSWORD = 'Forest1!';
let counter = 0;

async function player() {
    const agent = request.agent(createApp());
    const username = `del${++counter}${process.pid}`;
    await agent.post('/register').type('form').send({ username, password: PASSWORD, confirmPassword: PASSWORD });
    await agent.post('/character/new').type('form').send({ name: `Hero${counter}`, race: 'Human', class: 'Warrior' });
    const user = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    const character = db.prepare('SELECT id FROM characters WHERE user_id = ?').get(user.id);
    return { agent, username, userId: user.id, characterId: character.id };
}

const count = (sql, ...args) => db.prepare(sql).get(...args).n;

// Adds a row to every table that hangs off a character.
function fillCharacterTables(characterId) {
    const item = db.prepare('SELECT id FROM items LIMIT 1').get().id;
    const room = db.prepare('SELECT id FROM rooms LIMIT 1').get().id;
    const monster = db.prepare('SELECT id FROM monsters LIMIT 1').get().id;
    const roomItem = db.prepare('SELECT id FROM room_items LIMIT 1').get().id;
    db.prepare('INSERT OR IGNORE INTO character_items (character_id, item_id) VALUES (?, ?)').run(characterId, item);
    db.prepare('INSERT OR IGNORE INTO character_visited_rooms (character_id, room_id) VALUES (?, ?)').run(characterId, room);
    db.prepare('INSERT INTO character_taken_room_items (character_id, room_item_id) VALUES (?, ?)').run(characterId, roomItem);
    db.prepare("INSERT INTO combat_logs (character_id, monster_id, outcome) VALUES (?, ?, 'won')").run(characterId, monster);
    db.prepare("INSERT INTO command_log (character_id, raw_command, response_text) VALUES (?, 'LOOK', 'A room.')").run(characterId);
}

test('the Account page offers a password-confirmed delete form', async () => {
    const { agent } = await player();
    const html = (await agent.get('/account')).text;
    assert.match(html, /action="\/account\/delete"/);
    assert.match(html, /Delete my account/);
});

test('a wrong password does not delete anything', async () => {
    const { agent, userId } = await player();
    const response = await agent.post('/account/delete').type('form').send({ password: 'Wrong1!x' });
    assert.equal(response.status, 400);
    assert.match(response.text, /Incorrect password/);
    assert.equal(count('SELECT COUNT(*) AS n FROM users WHERE id = ?', userId), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM characters WHERE user_id = ?', userId), 1);
});

test('a missing password does not delete anything', async () => {
    const { agent, userId } = await player();
    const response = await agent.post('/account/delete').type('form').send({});
    assert.equal(response.status, 400);
    assert.equal(count('SELECT COUNT(*) AS n FROM users WHERE id = ?', userId), 1);
});

test('the right password removes the account, characters, and character data', async () => {
    const { agent, userId, characterId } = await player();
    fillCharacterTables(characterId);

    const response = await agent.post('/account/delete').type('form').send({ password: PASSWORD });
    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/');

    assert.equal(count('SELECT COUNT(*) AS n FROM users WHERE id = ?', userId), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM characters WHERE user_id = ?', userId), 0);
    for (const table of ['character_items', 'character_visited_rooms', 'character_taken_room_items', 'combat_logs', 'command_log']) {
        assert.equal(count(`SELECT COUNT(*) AS n FROM ${table} WHERE character_id = ?`, characterId), 0, table);
    }
});

test('every table that points at a character is cleaned up', () => {
    // Guards against a future table with a character_id being forgotten.
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(t => t.name);
    for (const table of tables) {
        const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
        if (columns.includes('character_id')) {
            const source = ['character_items', 'character_visited_rooms', 'character_taken_room_items', 'combat_logs', 'command_log'];
            assert.ok(source.includes(table), `${table} has character_id but deleteAccount does not clear it`);
        }
    }
});

test('friendships sent and received are removed; other players are untouched', async () => {
    const leaving = await player();
    const friend = await player();
    const stranger = await player();
    db.prepare("INSERT INTO friendships (requester_user_id, addressee_user_id, status) VALUES (?, ?, 'accepted')").run(leaving.userId, friend.userId);
    db.prepare("INSERT INTO friendships (requester_user_id, addressee_user_id, status) VALUES (?, ?, 'pending')").run(stranger.userId, leaving.userId);
    db.prepare("INSERT INTO friendships (requester_user_id, addressee_user_id, status) VALUES (?, ?, 'accepted')").run(friend.userId, stranger.userId);

    await leaving.agent.post('/account/delete').type('form').send({ password: PASSWORD });

    assert.equal(count('SELECT COUNT(*) AS n FROM friendships WHERE requester_user_id = ? OR addressee_user_id = ?', leaving.userId, leaving.userId), 0);
    assert.equal(count('SELECT COUNT(*) AS n FROM friendships WHERE requester_user_id = ? AND addressee_user_id = ?', friend.userId, stranger.userId), 1);
    assert.equal(count('SELECT COUNT(*) AS n FROM users WHERE id IN (?, ?)', friend.userId, stranger.userId), 2);
    assert.equal(count('SELECT COUNT(*) AS n FROM characters WHERE user_id IN (?, ?)', friend.userId, stranger.userId), 2);
});

test('the player is logged out afterwards and the name can be registered again', async () => {
    const { agent, username } = await player();
    await agent.post('/account/delete').type('form').send({ password: PASSWORD });

    const account = await agent.get('/account');
    assert.equal(account.status, 302);
    assert.equal(account.headers.location, '/login');

    const login = await request(createApp()).post('/login').type('form').send({ username, password: PASSWORD });
    assert.equal(login.status, 401);

    const again = await request(createApp()).post('/register').type('form')
        .send({ username, password: PASSWORD, confirmPassword: PASSWORD });
    assert.equal(again.status, 302);
});

test('a deleted player no longer appears on the leaderboard', async () => {
    const { agent, characterId } = await player();
    db.prepare('UPDATE characters SET monsters_defeated = 50 WHERE id = ?').run(characterId);
    const name = db.prepare('SELECT name FROM characters WHERE id = ?').get(characterId).name;
    assert.match((await request(createApp()).get('/leaderboard')).text, new RegExp(name));

    await agent.post('/account/delete').type('form').send({ password: PASSWORD });
    assert.doesNotMatch((await request(createApp()).get('/leaderboard')).text, new RegExp(name));
});

test('a logged-out visitor cannot delete and is sent to Login', async () => {
    const response = await request(createApp()).post('/account/delete').type('form').send({ password: PASSWORD });
    assert.equal(response.status, 302);
    assert.equal(response.headers.location, '/login');
});