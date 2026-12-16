import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { sharedMemoryApi } from '../src/shared-memory.js';
import { commitmentsApi } from '../src/commitments.js';
import { briefingsApi } from '../src/briefings.js';
import { claimSlot, releaseSlot, claimsSince } from '../src/p1-slots.js';
import { setAppToolRunnerForTests, runAppTool } from '../src/meetings/google.js';

const T0 = Date.parse('2026-03-01T09:00:00.000Z');

function insertUser(id: string): void {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, `${id}@example.test`, id.toUpperCase(), T0);
}

test('p1 tables exist', () => {
  for (const t of ['shared_memories', 'commitments', 'briefing_settings', 'p1_slots']) {
    const r = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t) as { name: string } | undefined;
    assert.ok(r, `table ${t} exists`);
  }
});

test('CHECK constraints reject bogus values', () => {
  insertUser('u_p1_c1');
  assert.throws(() => db.prepare("INSERT INTO shared_memories(id,user_id,kind,subject,text,status,created_at,updated_at) VALUES ('m1','u_p1_c1','fact','',  'x','bogus',0,0)").run());
  assert.throws(() => db.prepare("INSERT INTO shared_memories(id,user_id,kind,subject,text,status,created_at,updated_at) VALUES ('m2','u_p1_c1','bogus','','x','active',0,0)").run());
  assert.throws(() => db.prepare("INSERT INTO commitments(id,user_id,direction,summary,status,created_at,updated_at) VALUES ('c1','u_p1_c1','by_user','s','bogus',0,0)").run());
  assert.throws(() => db.prepare("INSERT INTO commitments(id,user_id,direction,summary,status,created_at,updated_at) VALUES ('c2','u_p1_c1','bogus','s','open',0,0)").run());
  db.prepare('DELETE FROM users WHERE id=?').run('u_p1_c1');
});

test('briefing_settings defaults', () => {
  insertUser('u_p1_d1');
  db.prepare('INSERT INTO briefing_settings(user_id) VALUES (?)').run('u_p1_d1');
  const r = db.prepare('SELECT * FROM briefing_settings WHERE user_id=?').get('u_p1_d1') as any;
  assert.equal(r.morning_enabled, 0);
  assert.equal(r.morning_time, '07:30');
  assert.equal(r.evening_enabled, 0);
  assert.equal(r.evening_time, '18:00');
  assert.equal(r.weekly_enabled, 0);
  assert.equal(r.weekly_day, 5);
  assert.equal(r.weekly_time, '16:00');
  assert.equal(r.prep_enabled, 0);
  assert.equal(r.prep_lead_min, 30);
  assert.equal(r.conflicts_enabled, 0);
  assert.equal(r.followup_enabled, 0);
  assert.equal(r.timezone, 'UTC');
  db.prepare('DELETE FROM users WHERE id=?').run('u_p1_d1');
});

test('p1 apis require a session', async () => {
  assert.equal((await sharedMemoryApi.request('/')).status, 401);
  assert.equal((await commitmentsApi.request('/')).status, 401);
  assert.equal((await briefingsApi.request('/')).status, 401);
});

test('runAppTool passes slug, args and account to the runner', async () => {
  let seen: any = null;
  setAppToolRunnerForTests((userId, slug, args, account) => {
    seen = { userId, slug, args, account };
    return Promise.resolve({ ok: true });
  });
  try {
    const res = await runAppTool('u_run', 'GOOGLECALENDAR_EVENTS_LIST', { calendarId: 'primary' }, 'acc1');
    assert.deepEqual(res, { ok: true });
    assert.deepEqual(seen, { userId: 'u_run', slug: 'GOOGLECALENDAR_EVENTS_LIST', args: { calendarId: 'primary' }, account: 'acc1' });
  } finally {
    setAppToolRunnerForTests(null);
  }
});

test('deleting a user removes their rows from all four tables', () => {
  insertUser('u_p1_del');
  db.prepare("INSERT INTO shared_memories(id,user_id,kind,subject,text,status,created_at,updated_at) VALUES ('m1','u_p1_del','fact','','x','active',0,0)").run();
  db.prepare("INSERT INTO commitments(id,user_id,direction,summary,status,created_at,updated_at) VALUES ('c1','u_p1_del','by_user','s','open',0,0)").run();
  db.prepare('INSERT INTO briefing_settings(user_id) VALUES (?)').run('u_p1_del');
  claimSlot('u_p1_del', 'k1', 0);
  db.prepare('DELETE FROM users WHERE id=?').run('u_p1_del');
  for (const [table, col] of [['shared_memories', 'user_id'], ['commitments', 'user_id'], ['briefing_settings', 'user_id'], ['p1_slots', 'user_id']] as const) {
    const r = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${col}=?`).get('u_p1_del') as { n: number };
    assert.equal(r.n, 0, `${table} has no rows for deleted user`);
  }
});

test('claimSlot claims once per key per user', () => {
  insertUser('u_p1_slot');
  assert.equal(claimSlot('u_p1_slot', 'k', T0), true);
  assert.equal(claimSlot('u_p1_slot', 'k', T0 + 1), false);
  releaseSlot('u_p1_slot', 'k');
  assert.equal(claimSlot('u_p1_slot', 'k', T0 + 2), true);
  insertUser('u_p1_slot2');
  assert.equal(claimSlot('u_p1_slot2', 'k', T0 + 2), true);
  db.prepare('DELETE FROM users WHERE id IN (?,?)').run('u_p1_slot', 'u_p1_slot2');
});

test('claimsSince counts only the prefix and time window', () => {
  insertUser('u_p1_cnt');
  claimSlot('u_p1_cnt', 'a_1', T0);
  claimSlot('u_p1_cnt', 'a_2', T0 + 100);
  claimSlot('u_p1_cnt', 'ax1', T0);
  claimSlot('u_p1_cnt', 'b_1', T0);
  assert.equal(claimsSince('u_p1_cnt', 'a_', T0), 2);
  assert.equal(claimsSince('u_p1_cnt', 'a_', T0 + 100), 1);
  assert.equal(claimsSince('u_p1_cnt', 'a', T0 + 100), 1);
  db.prepare('DELETE FROM users WHERE id=?').run('u_p1_cnt');
});

test('claimsSince counts code points, not UTF-16 units', () => {
  insertUser('u_p1_utf');
  claimSlot('u_p1_utf', '\u{1F4C5}:1', T0);
  assert.equal(claimsSince('u_p1_utf', '\u{1F4C5}:', T0), 1);
  db.prepare('DELETE FROM users WHERE id=?').run('u_p1_utf');
});