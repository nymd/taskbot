import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { appendRow } from '../src/store.js';
import { api } from '../src/routes.js';

const app = new Hono().route('/api', api);

function login(userId: string): string {
  const t = now();
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  return `taskbot_session=tok_${userId}`;
}

function makeBot(userId: string, id: string) {
  const t = now();
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, 'B', t, t);
}

function makeTask(id: string, botId: string, state: string) {
  const t = now();
  db.prepare('INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, botId, 'T', state, t, t);
}

const taskState = (id: string) => (db.prepare('SELECT state FROM tasks WHERE id=?').get(id) as any)?.state as string | undefined;

test('card answer moves that bot\'s needs_input tasks to working and leaves other bots alone', async () => {
  const cookie = login('u_st1');
  makeBot('u_st1', 'b_st1');
  makeBot('u_st1', 'b_st1_other');
  makeTask('t_st1_wait', 'b_st1', 'needs_input');
  makeTask('t_st1_done', 'b_st1', 'done');
  makeTask('t_st1_other', 'b_st1_other', 'needs_input');
  const card = appendRow('b_st1', 'card', { type: 'card', card: 'question', question: 'Pick one', options: [], status: 'pending' } as any);
  const res = await app.request(`/api/bots/b_st1/cards/${card.seq}/answer`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ answer: 'the first one' }),
  });
  assert.equal(res.status, 200);
  assert.equal(taskState('t_st1_wait'), 'working');
  assert.equal(taskState('t_st1_done'), 'done');
  assert.equal(taskState('t_st1_other'), 'needs_input');
});

test('free-text message with a pending question card resumes that bot\'s needs_input tasks', async () => {
  const cookie = login('u_st2');
  makeBot('u_st2', 'b_st2');
  makeTask('t_st2_wait', 'b_st2', 'needs_input');
  appendRow('b_st2', 'card', { type: 'card', card: 'question', question: 'Which?', options: [], status: 'pending' } as any);
  const res = await app.request('/api/bots/b_st2/messages', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'go with the first one' }),
  });
  assert.equal(res.status, 200);
  assert.equal(taskState('t_st2_wait'), 'working');
});

test('free-text message with no pending question card leaves needs_input tasks alone', async () => {
  const cookie = login('u_st3');
  makeBot('u_st3', 'b_st3');
  makeTask('t_st3_wait', 'b_st3', 'needs_input');
  const res = await app.request('/api/bots/b_st3/messages', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'just chatting, no question pending' }),
  });
  assert.equal(res.status, 200);
  assert.equal(taskState('t_st3_wait'), 'needs_input');
});

test('DELETE /api/tasks/:id deletes an owned task', async () => {
  const cookie = login('u_st4');
  makeBot('u_st4', 'b_st4');
  makeTask('t_st4', 'b_st4', 'needs_input');
  const res = await app.request('/api/tasks/t_st4', { method: 'DELETE', headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal((await res.json() as any).ok, true);
  assert.equal(db.prepare('SELECT 1 FROM tasks WHERE id=?').get('t_st4'), undefined);
});

test('DELETE /api/tasks/:id 404s for another user\'s task and leaves it', async () => {
  const cookie = login('u_st5');
  login('u_st5_owner');
  makeBot('u_st5_owner', 'b_st5');
  makeTask('t_st5_foreign', 'b_st5', 'needs_input');
  const res = await app.request('/api/tasks/t_st5_foreign', { method: 'DELETE', headers: { cookie } });
  assert.equal(res.status, 404);
  assert.notEqual(db.prepare('SELECT 1 FROM tasks WHERE id=?').get('t_st5_foreign'), undefined);
});
