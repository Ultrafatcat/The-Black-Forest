// test/accessibility.test.js
//
// Final showcase: the Lighthouse Accessibility check. These tests pin down
// the three things it found, so a later edit can't quietly bring them back:
//   1. the mobile menu button had no accessible name,
//   2. the leaderboard table's data cells had no row/column headers,
//   3. gray and green controls were too faint on the dark and parchment pages.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

process.env.DATA_FILE = path.join(os.tmpdir(), `black-forest-test-${process.pid}-accessibility.db`);

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db/connection.js');
const request = (await import('supertest')).default;

const VALID_PASSWORD = 'Forest1!';
const PAGES = ['/', '/login', '/register', '/dictionary', '/leaderboard', '/settings'];

test('the mobile menu button has an accessible name on every page', async () => {
    const agent = request.agent(createApp());
    for (const page of PAGES) {
        const html = (await agent.get(page)).text;
        const button = html.match(/<button[^>]*navbar-toggler[^>]*>/);
        assert.ok(button, `${page} has the menu button`);
        assert.match(button[0], /aria-label="Toggle navigation"/, page);
        assert.match(button[0], /aria-controls="navLinks"/, page);
        assert.match(button[0], /aria-expanded="false"/, page);
    }
});

test('the leaderboard table gives every row and column a header', async () => {
    const agent = request.agent(createApp());
    await agent.post('/register').type('form')
        .send({ username: 'a11yuser', password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    await agent.post('/character/new').type('form').send({ name: 'Seen', race: 'Human', class: 'Warrior' });

    const html = (await agent.get('/leaderboard')).text;
    assert.match(html, /<table/, 'the board has a row to show');
    assert.match(html, /<th scope="col">#<\/th>/);
    assert.match(html, /<th scope="row">1<\/th>/, 'the rank cell is the row header');
    assert.match(html, /<span class="visually-hidden">Friend action<\/span>/, 'the empty action column is named');
    assert.doesNotMatch(html, /<th><\/th>/, 'no empty header cells');
    assert.ok(db.prepare('SELECT COUNT(*) AS n FROM users').get().n >= 1);
});

test('the stylesheet sets readable colors for green and gray controls in both themes', () => {
    const css = fs.readFileSync(new URL('../public/css/style.css', import.meta.url), 'utf8');
    for (const theme of ['dark', 'light']) {
        for (const selector of ['.text-success', '.btn-outline-success', '.btn-outline-secondary']) {
            assert.ok(
                css.includes(`[data-bs-theme="${theme}"] ${selector}`),
                `${theme} theme patches ${selector}`,
            );
        }
    }
});