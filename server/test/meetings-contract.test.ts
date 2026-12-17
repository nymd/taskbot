import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { api } from '../src/routes.js';
import { meetingsApi } from '../src/routes-meetings.js';

const app = new Hono().route('/api', api);
app.route('/api', meetingsApi);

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

const MTG_START = Date.parse('2026-03-05T10:00:00.000Z');
const MTG_END = MTG_START + 45 * 60_000;

function seedMeeting(id: string, userId: string, over: Record<string, unknown> = {}) {
  const t = now();
  const row = {
    id, user_id: userId, app: 'zoom', trigger: 'auto', started_at: MTG_START, ended_at: MTG_END,
    title: '', status: 'queued', attendees: '[]', speakers: '{}', segments: '[]', notes: null, saved: 0,
    created_at: t, updated_at: t, ...over,
  };
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO meetings(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((k) => (row as any)[k]));
  return id;
}

const columns = (table: string) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as any[]).map((c) => c.name as string));
const columnInfo = (table: string, name: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as any[]).find((c) => c.name === name);

test('meetings table has the wait_reason and model_retries columns', () => {
  const wr = columnInfo('meetings', 'wait_reason');
  assert.ok(wr, 'meetings is missing column wait_reason');
  assert.equal(wr.notnull, 0);
  assert.equal(wr.type, 'TEXT');
  const mr = columnInfo('meetings', 'model_retries');
  assert.ok(mr, 'meetings is missing column model_retries');
  assert.equal(mr.notnull, 1);
  assert.equal(String(mr.dflt_value), '0');
});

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

test('GET /api/meetings surfaces the waiting marker', async () => {
  const cookie = login('u_mc_wait');
  seedMeeting('mtg_20260305-210001', 'u_mc_wait', { status: 'extracting', wait_reason: 'waiting for the GPU to be idle' });
  seedMeeting('mtg_20260305-210002', 'u_mc_wait', { status: 'done', wait_reason: 'stale reason' });
  seedMeeting('mtg_20260305-210003', 'u_mc_wait', { status: 'extracting' });
  const res = await app.request('/api/meetings', { headers: { cookie } });
  assert.equal(res.status, 200);
  const byId = new Map((await res.json() as any).meetings.map((m: any) => [m.id as string, m]));
  assert.equal(byId.get('mtg_20260305-210001')?.waiting, 'waiting for the GPU to be idle');
  assert.equal(byId.get('mtg_20260305-210002')?.waiting, null);
  assert.equal(byId.get('mtg_20260305-210003')?.waiting, null);
});
