import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db } from '../src/db.js';
import { setPaused } from '../src/agent/origin.js';
import { checkinsApi } from '../src/routes-proactive.js';
import { initProactive, setSelfEnqueueForTests, fireCheckin } from '../src/proactive.js';

initProactive(() => {});

let accept = true;

before(() => {
  const t = Date.now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_now', 'u_now@example.test', 'Now', t);
  db.prepare('INSERT OR IGNORE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run('tok_now', 'u_now', t, t + 24 * 3600_000);
});

after(() => {
  db.prepare('DELETE FROM proactivity').run();
  db.prepare('DELETE FROM auth_sessions').run();
  db.prepare('DELETE FROM bots').run();
  db.prepare('DELETE FROM users').run();
});

beforeEach(() => {
  accept = true;
  setSelfEnqueueForTests((botId, text) => accept);
});

after(() => {
  setSelfEnqueueForTests(null);
});

const api = () => new Hono().route('/api/checkins', checkinsApi);
const post = (cookie: string) => api().request('/api/checkins/now', { method: 'POST', headers: { cookie } });

test('an accepted check-in now answers 200 ok', async () => {
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run('b_now', 'u_now', 'Assistant', 1, Date.now(), Date.now());
  const res = await post('taskbot_session=tok_now');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('a refused check-in now answers 409 with the busy text', async () => {
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run('b_now', 'u_now', 'Assistant', 1, Date.now(), Date.now());
  accept = false;
  const res = await post('taskbot_session=tok_now');
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'Your main bot is busy or waiting for an approval. Try again shortly.' });
});

test('a refused check-in for a paused user answers 409 with the paused text', async () => {
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run('b_now', 'u_now', 'Assistant', 1, Date.now(), Date.now());
  accept = false;
  setPaused('u_now', true);
  try {
    const res = await post('taskbot_session=tok_now');
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: "Taskbot's own work is paused." });
  } finally {
    setPaused('u_now', false);
  }
});

test('a check-in with no primary bot answers 409', async () => {
  db.prepare('DELETE FROM bots').run();
  const res = await post('taskbot_session=tok_now');
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'There is no main bot to check in with.' });
});

test('a check-in lists main-scope needs-input tasks even when a channel crowds the list', () => {
  const t = Date.now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_ci_scope', 'u_ci_scope@example.test', 'Scope', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_ci', 'u_ci_scope', 'Assistant', 1, t, t);
  // A channel thread: the tasks below it belong to the channel, not the main chat.
  db.prepare("INSERT OR REPLACE INTO bots(id,user_id,name,label,hidden,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run('b_ci_ch', 'u_ci_scope', 'Channel', 'Channel', 1, t, t);
  const insertTask = (id: string, botId: string, title: string) =>
    db.prepare("INSERT OR REPLACE INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,'needs_input',?,?)").run(id, botId, title, t, t);
  // Ten channel tasks fill the check-in's LIMIT 10 before the main-scope task is reached.
  for (let i = 0; i < 10; i++) insertTask(`task_ci_ch_${i}`, 'b_ci_ch', `Channel task ${i}`);
  insertTask('task_ci_main', 'b_ci', 'Main task');
  let text = '';
  setSelfEnqueueForTests((botId, tx) => { text = tx; return accept; });
  const result = fireCheckin('u_ci_scope', 0, true);
  assert.equal(result, 'sent');
  assert.ok(text.includes('Main task'), 'the main-scope task is in the check-in');
  assert.ok(!text.includes('Channel task'), 'the channel tasks are not');
  db.prepare("DELETE FROM tasks WHERE id LIKE 'task_ci_%'").run();
  db.prepare("DELETE FROM bots WHERE user_id='u_ci_scope'").run();
  db.prepare("DELETE FROM users WHERE id='u_ci_scope'").run();
});
