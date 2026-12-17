import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { delegationsApi, setRunnerForTests, type Runner } from '../src/delegations.js';

const AT = Date.parse('2026-06-01T00:00:00.000Z');
const HOUR = 3_600_000;

const stubRunner: Runner = async () => ({ output: '', exit_code: 0 });

function seedUser(id: string): void {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, 'R', AT);
}

function login(userId: string): string {
  seedUser(userId);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, Date.now(), Date.now() + 30 * 24 * HOUR);
  return `taskbot_session=tok_${userId}`;
}

function seedRow(id: string, userId: string, status: string): void {
  db.prepare(
    `INSERT INTO delegations(id,user_id,bot_id,origin,executor,project,brief,status,result,started_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, userId, null, 'user', 'codex', '', 'brief', status, '', AT, AT, AT);
}

/** Open (open or snoozed) Needs you items for this delegation's dedupe key. */
function openItems(id: string): any[] {
  return db.prepare(`SELECT * FROM inbox_items WHERE dedupe_key=? AND status IN ('open','snoozed')`).all(`delegation:${id}`) as any[];
}

function fileOpenItem(userId: string, id: string): void {
  db.prepare(
    `INSERT INTO inbox_items(user_id,bot_id,kind,priority,title,body,source,dedupe_key,status,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(userId, null, 'finding', 'normal', `Delegated coding task needs your review`, '', 'delegation', `delegation:${id}`, 'open', AT, AT);
}

beforeEach(() => {
  setRunnerForTests(stubRunner);
  db.prepare('DELETE FROM delegations').run();
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM auth_sessions').run();
});

afterEach(() => {
  setRunnerForTests(null);
});

test('accept closes the open Needs you item', async () => {
  const cookie = login('u_d');
  seedRow('g_acc', 'u_d', 'review');
  fileOpenItem('u_d', 'g_acc');

  const res = await delegationsApi.request('/g_acc/accept', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(openItems('g_acc').length, 0, 'no open item remains after accept');
  assert.equal((db.prepare(`SELECT status FROM inbox_items WHERE dedupe_key=?`).get('delegation:g_acc') as any).status, 'done');
});

test('reject closes the open Needs you item', async () => {
  const cookie = login('u_d');
  seedRow('g_rej', 'u_d', 'review');
  fileOpenItem('u_d', 'g_rej');

  const res = await delegationsApi.request('/g_rej/reject', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(openItems('g_rej').length, 0, 'no open item remains after reject');
});

test('cancel closes the open Needs you item', async () => {
  const cookie = login('u_d');
  seedRow('g_can', 'u_d', 'running');
  fileOpenItem('u_d', 'g_can');

  const res = await delegationsApi.request('/g_can/cancel', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(openItems('g_can').length, 0, 'no open item remains after cancel');
});

test('a 409 accept leaves another open item for the key untouched', async () => {
  const cookie = login('u_d');
  seedRow('g_run', 'u_d', 'running');
  fileOpenItem('u_d', 'g_run');

  const res = await delegationsApi.request('/g_run/accept', { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 409);
  assert.equal(openItems('g_run').length, 1, 'the 409 closes nothing');
  assert.equal((db.prepare(`SELECT status FROM inbox_items WHERE dedupe_key=?`).get('delegation:g_run') as any).status, 'open');

  const res2 = await delegationsApi.request('/g_nothing/accept', { method: 'POST', headers: { cookie } });
  assert.equal(res2.status, 404);
});
