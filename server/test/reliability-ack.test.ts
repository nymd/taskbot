import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { setLive } from '../src/store.js';
import { healthTick, setReliabilityClockForTests, stallTick } from '../src/reliability.js';
import { listItems } from '../src/inbox.js';
import { setAccountsApiForTests, clearAccountCache, type AccountsApi } from '../src/composio.js';
import { setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);
setContextTokensForTests(null);

const MIN = 60_000;

function seed(id: string, name = 'B') {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,turn_origin) VALUES (?,?,?,?,?,?)')
    .run(id, `u_${id}`, name, t, t, 'user');
}

function markDone(userId: string, dedupeKey: string) {
  db.prepare("UPDATE inbox_items SET status='done' WHERE user_id=? AND dedupe_key=? AND status IN ('open','snoozed')").run(userId, dedupeKey);
}

function fakeAccounts(lists: Record<string, any[]>): { fake: AccountsApi } {
  const fake: AccountsApi = {
    async list(userId) {
      return (lists[userId] ?? []).map((i) => ({ ...i }));
    },
    async authorize() { return { id: 'ca_x', redirectUrl: 'https://x' }; },
    async setAlias() {},
    async remove() {},
    async refresh() { return { redirectUrl: 'https://x' }; },
  };
  return { fake };
}

const acct = (id: string, toolkit: string, status: string) => ({ id, toolkit: { slug: toolkit }, status });

afterEach(() => {
  setReliabilityClockForTests(null);
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  setAccountsApiForTests(null);
  clearAccountCache('u_ack');
  db.prepare('DELETE FROM reliability_incidents').run();
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM composio_sessions').run();
});

test('a stall notice marked Done stays Done while the same run is still stalled', () => {
  seed('b_ack1', 'Ack1');
  const t = now();
  setReliabilityClockForTests(() => t);
  const startedAt = t - 31 * MIN;
  setLive('b_ack1', { isRunning: true, startedAt });
  stallTick();
  const filed = listItems('u_b_ack1').filter((i) => i.dedupeKey === 'stall:b_ack1');
  assert.equal(filed.length, 1);
  assert.equal(filed[0].status, 'open');

  markDone('u_b_ack1', 'stall:b_ack1');
  stallTick(); // the same run is still stalled: the done notice is not re-filed
  assert.equal(listItems('u_b_ack1').filter((i) => i.dedupeKey === 'stall:b_ack1').length, 0, 'the tick re-filed a notice for the same incident');
  assert.equal(listItems('u_b_ack1', { status: 'done' }).filter((i) => i.dedupeKey === 'stall:b_ack1').length, 1);
});

test('a later run with a new startedAt files a new stall notice', () => {
  seed('b_ack2', 'Ack2');
  const t = now();
  setReliabilityClockForTests(() => t);
  setLive('b_ack2', { isRunning: true, startedAt: t - 31 * MIN });
  stallTick();
  markDone('u_b_ack2', 'stall:b_ack2');

  setLive('b_ack2', { isRunning: true, startedAt: t - 40 * MIN }); // a new run stalls
  stallTick();
  assert.equal(listItems('u_b_ack2', { status: 'done' }).filter((i) => i.dedupeKey === 'stall:b_ack2').length, 1);
  assert.equal(listItems('u_b_ack2').filter((i) => i.dedupeKey === 'stall:b_ack2').length, 1, 'the new run files a fresh open item');
});

test('an EXPIRED account notice marked Done stays Done while the account stays EXPIRED', async () => {
  const t = now();
  setReliabilityClockForTests(() => t);
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_ack', 'ack@example.test', 'A', t);
  db.prepare('INSERT OR REPLACE INTO composio_sessions(user_id,session_id) VALUES (?,?)').run('u_ack', 'sess_ack');
  setAccountsApiForTests(fakeAccounts({ u_ack: [acct('ca_ack', 'gmail', 'EXPIRED')] }).fake);
  await healthTick();
  const filed = listItems('u_ack').filter((i) => i.dedupeKey === 'account:ca_ack');
  assert.equal(filed.length, 1);

  markDone('u_ack', 'account:ca_ack');
  await healthTick(); // still EXPIRED: the done notice is not re-filed
  assert.equal(listItems('u_ack').filter((i) => i.dedupeKey === 'account:ca_ack').length, 0, 'the tick re-filed a notice for the same expiry');
  assert.equal(listItems('u_ack', { status: 'done' }).filter((i) => i.dedupeKey === 'account:ca_ack').length, 1);
});

test('an account that goes ACTIVE and expires again files a new notice', async () => {
  const t = now();
  setReliabilityClockForTests(() => t);
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_ack', 'ack@example.test', 'A', t);
  db.prepare('INSERT OR REPLACE INTO composio_sessions(user_id,session_id) VALUES (?,?)').run('u_ack', 'sess_ack');
  setAccountsApiForTests(fakeAccounts({ u_ack: [acct('ca_ack', 'gmail', 'EXPIRED')] }).fake);
  await healthTick();
  markDone('u_ack', 'account:ca_ack');

  setAccountsApiForTests(fakeAccounts({ u_ack: [acct('ca_ack', 'gmail', 'ACTIVE')] }).fake);
  clearAccountCache('u_ack');
  await healthTick();
  setAccountsApiForTests(fakeAccounts({ u_ack: [acct('ca_ack', 'gmail', 'EXPIRED')] }).fake);
  clearAccountCache('u_ack');
  await healthTick();

  assert.equal(listItems('u_ack', { status: 'done' }).filter((i) => i.dedupeKey === 'account:ca_ack').length, 1);
  assert.equal(listItems('u_ack').filter((i) => i.dedupeKey === 'account:ca_ack').length, 1, 'the new expiry files a fresh open item');
});