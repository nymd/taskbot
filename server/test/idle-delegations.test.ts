import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { createIdleWatcher, type IdleDeps } from '../src/idle.js';

const T0 = Date.parse('2026-06-01T00:00:00.000Z');
const MIN = 60_000;

let clock = T0;

function reset(): void {
  clock = T0;
  db.prepare('DELETE FROM delegations').run();
  db.prepare('DELETE FROM computers').run();
  db.prepare('DELETE FROM users').run();
}

function seedUser(id: string): void {
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, 'R', T0);
}

function seedComputer(userId: string): void {
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run(userId, `c_${userId}`, 'running', T0);
}

function seedDelegation(id: string, userId: string, status: string, updatedAt: number): void {
  db.prepare(
    `INSERT INTO delegations(id,user_id,bot_id,origin,executor,project,brief,status,result,started_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, userId, 'b_idle', 'user', 'codex', '', 'brief', status, '', updatedAt, updatedAt, updatedAt);
}

function deps(suspended: string[]): IdleDeps {
  return {
    now: () => clock,
    computers: () => (db.prepare('SELECT user_id, status FROM computers WHERE computer_id IS NOT NULL').all() as any[]).map((r) => ({ userId: r.user_id, status: r.status })),
    anyTurnRunning: () => false,
    viewers: () => 0,
    lastActivity: (userId) => {
      const b = db.prepare('SELECT MAX(updated_at) t FROM bots WHERE user_id=?').get(userId) as any;
      const c = db.prepare('SELECT updated_at t FROM computers WHERE user_id=?').get(userId) as any;
      return Math.max(b?.t ?? 0, c?.t ?? 0);
    },
    delegationsRunning: (userId) => db.prepare("SELECT 1 FROM delegations WHERE user_id=? AND status='running' LIMIT 1").get(userId) !== undefined,
    delegationsActivity: (userId) => {
      const d = db.prepare('SELECT MAX(updated_at) t FROM delegations WHERE user_id=?').get(userId) as any;
      return d?.t ?? 0;
    },
    suspend: async (userId) => {
      suspended.push(userId);
    },
    log: () => {},
  };
}

function watcherFor(suspended: string[]) {
  return createIdleWatcher(deps(suspended), { idleMs: 20 * MIN });
}

test('a running delegation keeps the computer awake past the idle window', async () => {
  reset();
  seedUser('u_idle_d1');
  seedComputer('u_idle_d1');
  seedDelegation('dlg_idle_d1', 'u_idle_d1', 'running', T0);
  const suspended: string[] = [];
  const watcher = watcherFor(suspended);
  clock = T0 + 30 * MIN;
  const res = await watcher.sweep();
  assert.equal(res['u_idle_d1']?.action, 'busy', 'a running delegated run is not idle');
  assert.deepEqual(suspended, []);
});

test('a delegation in review older than the idle window lets the computer suspend', async () => {
  reset();
  seedUser('u_idle_d2');
  seedComputer('u_idle_d2');
  seedDelegation('dlg_idle_d2', 'u_idle_d2', 'review', T0);
  const suspended: string[] = [];
  const watcher = watcherFor(suspended);
  clock = T0 + 30 * MIN;
  const res = await watcher.sweep();
  assert.equal(res['u_idle_d2']?.action, 'suspend');
  assert.deepEqual(suspended, ['u_idle_d2']);
});

test('a delegation that left running minutes ago still counts as activity', async () => {
  reset();
  seedUser('u_idle_d3');
  seedComputer('u_idle_d3');
  seedDelegation('dlg_idle_d3', 'u_idle_d3', 'review', T0 + 25 * MIN);
  const suspended: string[] = [];
  const watcher = watcherFor(suspended);
  clock = T0 + 30 * MIN;
  const res = await watcher.sweep();
  assert.equal(res['u_idle_d3']?.action, 'wait', 'the row update extends the idle window');
  assert.deepEqual(suspended, []);
});

test("another user's running delegation does not protect this user", async () => {
  reset();
  seedUser('u_idle_d4');
  seedUser('u_idle_d5');
  seedComputer('u_idle_d4');
  seedComputer('u_idle_d5');
  seedDelegation('dlg_idle_d5', 'u_idle_d5', 'running', T0);
  const suspended: string[] = [];
  const watcher = watcherFor(suspended);
  clock = T0 + 30 * MIN;
  const res = await watcher.sweep();
  assert.equal(res['u_idle_d4']?.action, 'suspend', 'u_idle_d4 has no running delegation');
  assert.equal(res['u_idle_d5']?.action, 'busy');
  assert.deepEqual(suspended, ['u_idle_d4']);
});