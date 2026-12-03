// test/leaderboardSearch.test.js
//
// Final showcase: the public Leaderboard can be searched by nickname.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';

process.env.DATA_FILE = path.join(os.tmpdir(), `black-forest-test-${process.pid}-lbsearch.db`);

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db/connection.js');
const { getPublicLeaderboard, normalizeSearch, MAX_SEARCH_LENGTH } = await import('../server/leaderboard.js');
await import('../server/db/seed.js');
const request = (await import('supertest')).default;

let counter = 0;

// Makes an account with a character directly in the database.
function addPlayer(nickname, { score = 0, isPublic = 1 } = {}) {
    const userId = db.prepare('INSERT INTO users (username, password_hash, nickname, is_public) VALUES (?, ?, ?, ?)')
        .run(`lbs${++counter}${process.pid}`, 'x', nickname, isPublic).lastInsertRowid;
    db.prepare(`INSERT INTO characters (user_id, name, race, class, health, max_health, mana, max_mana,
        strength, stamina, agility, dexterity, resilience, intelligence, luck, monsters_defeated)
        VALUES (?, ?, 'Human', 'Warrior', 10, 10, 5, 5, 5, 5, 5, 5, 5, 5, 5, ?)`)
        .run(userId, `Char${counter}`, score);
    return userId;
}

const names = (rows) => rows.map(r => r.nickname);

test('a search keeps only nicknames containing the text, case-insensitively', () => {
    addPlayer('Zebulon', { score: 3 });
    addPlayer('zebra fan', { score: 2 });
    addPlayer('Quokka', { score: 9 });
    const found = names(getPublicLeaderboard(db, 20, 'ZEB'));
    assert.deepEqual(found, ['Zebulon', 'zebra fan']);
});

test('results keep score order and are ranked within the results', () => {
    addPlayer('Mango A', { score: 1 });
    addPlayer('Mango B', { score: 8 });
    const rows = getPublicLeaderboard(db, 20, 'mango');
    assert.deepEqual(names(rows), ['Mango B', 'Mango A']);
    assert.deepEqual(rows.map(r => r.rank), [1, 2]);
});

test('private accounts never show up in a search', () => {
    addPlayer('HiddenHermit', { isPublic: 0 });
    assert.deepEqual(getPublicLeaderboard(db, 20, 'Hermit'), []);
});

test('a search is still limited to the top 20', () => {
    for (let i = 0; i < 25; i++) addPlayer(`Bulk${i}`, { score: i });
    const rows = getPublicLeaderboard(db, 20, 'Bulk');
    assert.equal(rows.length, 20);
    assert.equal(rows[0].nickname, 'Bulk24');
});

test('% and _ are searched literally, not as wildcards', () => {
    addPlayer('Fifty%Off');
    addPlayer('FiftyXOff');
    addPlayer('under_score');
    addPlayer('underXscore');
    assert.deepEqual(names(getPublicLeaderboard(db, 20, '%')), ['Fifty%Off']);
    assert.deepEqual(names(getPublicLeaderboard(db, 20, 'under_')), ['under_score']);
});

test('SQL-looking text is just text', () => {
    addPlayer('Bobby');
    assert.deepEqual(getPublicLeaderboard(db, 20, "x' OR '1'='1"), []);
    assert.deepEqual(getPublicLeaderboard(db, 20, "'; DROP TABLE users; --"), []);
    assert.ok(db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0);
});

test('a blank search is the normal full board', () => {
    addPlayer('Everyone1');
    assert.deepEqual(getPublicLeaderboard(db, 20, '   '), getPublicLeaderboard(db, 20));
});

test('normalizeSearch trims, caps length, and ignores non-strings', () => {
    assert.equal(normalizeSearch('  hi  '), 'hi');
    assert.equal(normalizeSearch('a'.repeat(500)).length, MAX_SEARCH_LENGTH);
    assert.equal(normalizeSearch(undefined), '');
    assert.equal(normalizeSearch(['a', 'b']), '');
});

test('the page has a labelled search box, and works for logged-out visitors', async () => {
    const html = (await request(createApp()).get('/leaderboard')).text;
    assert.match(html, /role="search"/);
    assert.match(html, /for="leaderboardSearch"/);
    assert.match(html, /name="q"/);
});

test('/leaderboard?q= filters the page and keeps the text in the box', async () => {
    addPlayer('Pagefinder', { score: 4 });
    addPlayer('Somebody Else', { score: 5 });
    const html = (await request(createApp()).get('/leaderboard?q=pagefind')).text;
    assert.match(html, /Pagefinder/);
    assert.doesNotMatch(html, /Somebody Else/);
    assert.match(html, /value="pagefind"/);
    assert.match(html, />Clear</);
});

test('no match shows an empty-state message', async () => {
    const html = (await request(createApp()).get('/leaderboard?q=nobodyhasthisname')).text;
    assert.match(html, /No players found with &quot;nobodyhasthisname&quot; in their nickname/);
});

test('typed HTML is escaped, never run', async () => {
    const html = (await request(createApp()).get('/leaderboard').query({ q: '<script>alert(1)</script>' })).text;
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
    assert.match(html, /&lt;script&gt;/);
});

test('an array-style q (?q=a&q=b) does not crash the page', async () => {
    const response = await request(createApp()).get('/leaderboard?q=a&q=b');
    assert.equal(response.status, 200);
});

test('the friends board has no search box', async () => {
    const agent = request.agent(createApp());
    const pw = 'Forest1!';
    await agent.post('/register').type('form').send({ username: `fb${process.pid}`, password: pw, confirmPassword: pw });
    const response = await agent.get('/friends/leaderboard');
    if (response.status === 200) {
        assert.doesNotMatch(response.text, /role="search"/);
    }
});