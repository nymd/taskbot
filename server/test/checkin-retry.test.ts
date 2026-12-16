import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { initProactive, setCheckins, setProactiveClockForTests, setSelfEnqueueForTests, tick } from '../src/proactive.js';
import { setPaused } from '../src/agent/origin.js';

initProactive(() => {}); // creates the proactivity table and enables tick()

const DAY = Date.UTC(2026, 11, 16); // 2026-12-16
const at = (h: number, m: number) => DAY + h * 3600_000 + m * 60_000;
const KEY = '2026-12-16 09:00';

let clockNow = at(9, 0);
let calls: string[] = [];
let accept = true;
let delivered = 0;

function seed(userId: string) {
  const t = Date.now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run(`b_${userId}`, userId, 'Assistant', 1, t, t);
  setCheckins(userId, { enabled: true, times: ['09:00'], timezone: 'UTC' });
}

const col = (userId: string, name: 'last_fired' | 'retry_slot') =>
  ((db.prepare(`SELECT ${name} v FROM proactivity WHERE user_id=?`).get(userId) as any)?.v ?? null);

test.beforeEach(() => {
  clockNow = at(9, 0);
  calls = [];
  delivered = 0;
  accept = true;
  setProactiveClockForTests(() => clockNow);
  setSelfEnqueueForTests((botId, text) => {
    calls.push(text);
    if (accept) delivered++;
    return accept;
  });
});

test.afterEach(() => {
  setProactiveClockForTests(null);
  setSelfEnqueueForTests(null);
  db.prepare('DELETE FROM proactivity').run();
});

test('a refused check-in is retried later and fires exactly once', () => {
  seed('u_retry');
  accept = false;
  clockNow = at(9, 0);
  tick();
  assert.equal(calls.length, 1, 'the refused attempt reached the enqueue seam');
  assert.equal(col('u_retry', 'last_fired'), null, 'last_fired is not recorded while the slot is refused');
  assert.equal(col('u_retry', 'retry_slot'), KEY, 'the refused slot stays eligible for retry');

  accept = true;
  clockNow = at(9, 12);
  tick();
  assert.equal(calls.length, 2, 'the retry reached the enqueue seam');
  assert.equal(delivered, 1, 'exactly one check-in was delivered');
  assert.equal(col('u_retry', 'last_fired'), KEY, 'last_fired is recorded only after the accepted retry');
  assert.equal(col('u_retry', 'retry_slot'), null);

  clockNow = at(9, 13);
  tick();
  assert.equal(calls.length, 2, 'no further attempt after the slot fired');
});

test('a check-in refused for 30 minutes is given up on and recorded as fired', () => {
  seed('u_giveup');
  accept = false;
  for (const [h, m] of [[9, 0], [9, 5], [9, 15], [9, 29]] as const) {
    clockNow = at(h, m);
    tick();
  }
  assert.equal(calls.length, 4, 'every tick within 30 minutes of the slot retries the refused slot');
  assert.equal(col('u_giveup', 'last_fired'), null, 'still not given up at 09:29');

  clockNow = at(9, 31);
  tick();
  assert.equal(calls.length, 4, 'no enqueue attempt after the retry window expired');
  assert.equal(col('u_giveup', 'last_fired'), KEY, 'the slot is recorded as fired once the window expires');

  clockNow = at(9, 45);
  tick();
  assert.equal(calls.length, 4, 'the given-up slot is never attempted again');
});

test('an accepted check-in is not repeated inside the match window', () => {
  seed('u_ok');
  clockNow = at(9, 0);
  tick();
  assert.equal(calls.length, 1);
  assert.equal(col('u_ok', 'last_fired'), KEY);
  clockNow = at(9, 3);
  tick();
  assert.equal(calls.length, 1, 'the same date+slot never fires twice');
});

test('a paused user has the slot recorded as fired at once, with no retry', () => {
  seed('u_paused');
  setPaused('u_paused', true);
  clockNow = at(9, 0);
  tick();
  assert.equal(calls.length, 0, 'a paused user gets no check-in turn');
  assert.equal(col('u_paused', 'last_fired'), KEY, 'the slot is recorded as fired at once');
  assert.equal(col('u_paused', 'retry_slot'), null, 'a paused slot is not queued for retry');
  setPaused('u_paused', false);
  clockNow = at(9, 10);
  tick();
  assert.equal(calls.length, 0, 'no retry after unpausing');
});