import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { computers } from '../src/desktop/provider.js';
import { delegationsApi, delegationsTick, setRunnerForTests } from '../src/delegations.js';

const AT = Date.parse('2026-06-01T00:00:00.000Z');
const HOUR = 3_600_000;
const GONE = 'the computer this ran on no longer exists';

let created: string[];
const saved = {
  createComputer: computers.createComputer,
  bash: computers.bash,
  getComputer: computers.getComputer,
};

function seedUser(id: string): void {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, 'R', AT);
}

function seedRunning(id: string, userId: string): void {
  db.prepare(
    `INSERT INTO delegations(id,user_id,bot_id,origin,executor,project,brief,status,result,started_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, userId, null, 'user', 'codex', '', 'brief', 'running', '', AT, AT, AT);
}

const row = (id: string) => db.prepare('SELECT * FROM delegations WHERE id=?').get(id) as any;

beforeEach(() => {
  created = [];
  computers.createComputer = async (name: string) => {
    created.push(name);
    throw new Error('must not provision a computer');
  };
  computers.bash = async () => ({ success: true, output: '', exit_code: 0 });
  computers.getComputer = async (id: string) => ({ id, name: id, status: 'running', asleep: null });
  setRunnerForTests(null);
  db.prepare('DELETE FROM delegations').run();
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM auth_sessions').run();
  db.prepare('DELETE FROM computers').run();
});

afterEach(() => {
  computers.createComputer = saved.createComputer;
  computers.bash = saved.bash;
  computers.getComputer = saved.getComputer;
  setRunnerForTests(null);
});

test('tick: a running row with no computer fails without provisioning one', async () => {
  seedUser('u_np1');
  seedRunning('g_np1', 'u_np1');
  await delegationsTick(AT);
  const r = row('g_np1');
  assert.equal(r.status, 'failed');
  assert.equal(r.result, GONE);
  assert.equal(created.length, 0, 'computers.createComputer was never called');
  assert.equal((db.prepare('SELECT count(*) AS n FROM computers WHERE user_id=?').get('u_np1') as any).n, 0, 'no computer row was created');
});

test('cancel: a running row with no computer fails without provisioning one', async () => {
  seedUser('u_np2');
  seedRunning('g_np2', 'u_np2');
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run('tok_np2', 'u_np2', Date.now(), Date.now() + 30 * 24 * HOUR);
  const res = await delegationsApi.request('/g_np2/cancel', { method: 'POST', headers: { cookie: 'taskbot_session=tok_np2' } });
  assert.equal(res.status, 200);
  const r = row('g_np2');
  assert.equal(r.status, 'failed');
  assert.equal(r.result, GONE);
  assert.equal(created.length, 0, 'computers.createComputer was never called');
  assert.equal((db.prepare('SELECT count(*) AS n FROM computers WHERE user_id=?').get('u_np2') as any).n, 0, 'no computer row was created');
});