import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { computers } from '../src/desktop/provider.js';
import { screenFor } from '../src/computer.js';

function seedUser(userId: string, botId: string, isPrimary = 0) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, botId, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, botId, isPrimary, t, t);
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run(userId, `c_${userId}`, 'running', t);
  db.prepare('DELETE FROM screens WHERE user_id=?').run(userId);
}

afterEach(() => {
  mock.restoreAll();
});

test('screenFor serialises concurrent calls for one bot: lease/create runs once', async () => {
  seedUser('u_lock', 'b_lock');
  mock.method(computers, 'getComputer', async (id: string) => ({ id, name: id, status: 'running', asleep: null }));
  mock.method(computers, 'getScreen', async (_id: string, screen: string) => ({ id: screen, display: ':1', width: 1280, height: 800, default: false }));
  const list = mock.method(computers, 'listScreens', async () => []);
  let n = 0;
  const create = mock.method(computers, 'createScreen', async () => ({ id: `screen-${++n}`, display: ':1', width: 1280, height: 800, default: false }));

  const [a, b] = await Promise.all([screenFor('u_lock', 'b_lock'), screenFor('u_lock', 'b_lock')]);
  assert.equal(list.mock.calls.length, 1, 'listScreens must run once, not twice');
  assert.equal(create.mock.calls.length, 1, 'createScreen must run once, not twice');
  assert.equal(a.screenId, b.screenId);
  assert.equal(a.computerId, 'c_u_lock');
});

test('screenFor runs different bots in parallel', async () => {
  seedUser('u_par', 'b_pa');
  seedUser('u_par', 'b_pb');
  mock.method(computers, 'getComputer', async (id: string) => ({ id, name: id, status: 'running', asleep: null }));
  mock.method(computers, 'getScreen', async (_id: string, screen: string) => ({ id: screen, display: ':1', width: 1280, height: 800, default: false }));
  const events: string[] = [];
  mock.method(computers, 'listScreens', async () => {
    events.push('enter');
    await new Promise((r) => setTimeout(r, 20));
    events.push('exit');
    return [];
  });
  let n = 0;
  mock.method(computers, 'createScreen', async () => ({ id: `screen-${++n}`, display: ':1', width: 1280, height: 800, default: false }));

  const [a, b] = await Promise.all([screenFor('u_par', 'b_pa'), screenFor('u_par', 'b_pb')]);
  assert.equal(events[0], 'enter');
  assert.equal(events[1], 'enter', 'both bots must enter listScreens before either exits');
  assert.notEqual(a.screenId, b.screenId);
});
