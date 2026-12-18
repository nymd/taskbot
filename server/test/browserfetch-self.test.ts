import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { computers } from '../src/desktop/provider.js';
import { browserSearch, browserRead, browserShot } from '../src/agent/browserfetch.js';

function seedUser(userId: string, botId: string, name: string, computerId: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, name, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,1,?,?)').run(botId, userId, name, t, t);
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run(userId, computerId, 'running', t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run(botId, userId, 'default', t);
}

afterEach(() => {
  mock.restoreAll();
});

test('self origin never touches the bot browser: search, read and shot are unavailable', async () => {
  seedUser('u_self', 'b_self', 'Scout', 'c_self');
  const getC = mock.method(computers, 'getComputer', async () => ({ id: 'c_self', status: 'running', name: 'c_self' }));
  const cdp = mock.method(computers, 'cdpFetch', async () => {
    throw new Error('must not be called');
  });
  const search = await browserSearch({ userId: 'u_self', botId: 'b_self', origin: 'self' }, 'q', 5);
  assert.deepEqual(search, { ok: false, reason: 'unavailable' });
  const read = await browserRead({ userId: 'u_self', botId: 'b_self', origin: 'self' }, 'https://example.test/', 1000);
  assert.deepEqual(read, { ok: false, reason: 'unavailable' });
  const shot = await browserShot({ userId: 'u_self', botId: 'b_self', origin: 'self' }, 'https://example.test/');
  assert.deepEqual(shot, { ok: false, reason: 'unavailable' });
  assert.equal(cdp.mock.calls.length, 0);
  assert.equal(getC.mock.calls.length, 0);
});

test('user origin still uses the browser', async () => {
  seedUser('u_user', 'b_user', 'Scout', 'c_user');
  mock.method(computers, 'getComputer', async () => ({ id: 'c_user', status: 'running', name: 'c_user' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  const cdp = mock.method(computers, 'cdpFetch', async () => ({
    ok: true as const,
    mode: 'read' as const,
    title: 'Page',
    url: 'https://example.test/',
    text: 'hello',
  }));
  const out = await browserRead({ userId: 'u_user', botId: 'b_user', origin: 'user' }, 'https://example.test/', 1000);
  assert.equal(cdp.mock.calls.length, 1);
  assert.equal(out.ok, true);
});

test('routine origin still uses the browser', async () => {
  seedUser('u_routine', 'b_routine', 'Scout', 'c_routine');
  mock.method(computers, 'getComputer', async () => ({ id: 'c_routine', status: 'running', name: 'c_routine' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  const cdp = mock.method(computers, 'cdpFetch', async () => ({
    ok: true as const,
    mode: 'read' as const,
    title: 'Page',
    url: 'https://example.test/',
    text: 'hello',
  }));
  const out = await browserRead({ userId: 'u_routine', botId: 'b_routine', origin: 'routine' }, 'https://example.test/', 1000);
  assert.equal(cdp.mock.calls.length, 1);
  assert.equal(out.ok, true);
});

test('no origin behaves like before', async () => {
  seedUser('u_none', 'b_none', 'Scout', 'c_none');
  mock.method(computers, 'getComputer', async () => ({ id: 'c_none', status: 'running', name: 'c_none' }));
  mock.method(computers, 'getScreen', async () => ({ id: 'default', display: ':99', width: 1280, height: 800, default: true }));
  const cdp = mock.method(computers, 'cdpFetch', async () => ({
    ok: true as const,
    mode: 'read' as const,
    title: 'Page',
    url: 'https://example.test/',
    text: 'hello',
  }));
  const out = await browserRead({ userId: 'u_none', botId: 'b_none' }, 'https://example.test/', 1000);
  assert.equal(cdp.mock.calls.length, 1);
  assert.equal(out.ok, true);
});
