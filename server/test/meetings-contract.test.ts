import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { api } from '../src/routes.js';

const app = new Hono().route('/api', api);

function login(userId: string): string {
  const t = now();
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  return `grokbot_session=tok_${userId}`;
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

const columns = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as any[]).map((c) => c.name as string));

test('meetings table has every contract column', () => {
  const cols = columns('meetings');
  for (const c of [
    'id', 'user_id', 'app', 'trigger', 'started_at', 'ended_at', 'title', 'status', 'error',
    'attempts', 'failed_at', 'failed_step', 'calendar_account', 'attendees', 'speakers', 'segments',
    'notes', 'saved', 'doc_id', 'doc_url', 'created_at', 'updated_at',
  ]) {
    assert.ok(cols.has(c), `meetings is missing column ${c}`);
  }
});

test('voiceprints table has every contract column', () => {
  const cols = columns('voiceprints');
  for (const c of ['id', 'user_id', 'name', 'embedding', 'meeting_id', 'created_at']) {
    assert.ok(cols.has(c), `voiceprints is missing column ${c}`);
  }
});

test('meetings env defaults', () => {
  assert.equal(env.meetingsVoiceMatch, 0.6);
  assert.equal(env.transcriberUrl, 'http://127.0.0.1:8772');
  assert.equal(env.meetingsNotesFolder, 'Meeting notes');
  assert.ok(env.meetingsDir.endsWith('/data/meetings'), `meetingsDir=${env.meetingsDir}`);
});

test('POST /api/tasks/:id/done marks the user\'s own todo task done', async () => {
  const cookie = login('u_mc1');
  makeBot('u_mc1', 'b_mc1');
  makeTask('t_mc1', 'b_mc1', 'todo');
  const res = await app.request('/api/tasks/t_mc1/done', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal((await res.json() as any).ok, true);
  assert.equal(taskState('t_mc1'), 'done');
});

test('POST /api/tasks/:id/done 404s for another user\'s task and leaves it', async () => {
  const cookie = login('u_mc2');
  login('u_mc2_owner');
  makeBot('u_mc2_owner', 'b_mc2');
  makeTask('t_mc2_foreign', 'b_mc2', 'todo');
  const res = await app.request('/api/tasks/t_mc2_foreign/done', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 404);
  assert.equal(taskState('t_mc2_foreign'), 'todo');
});
