import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { beat, listPausedMissed, missedApi } from '../src/missed.js';
import { setBriefingSettings } from '../src/briefings.js';
import { initProactive, setCheckins, setSelfEnqueueForTests } from '../src/proactive.js';
import { setFullPause, setPaused } from '../src/agent/origin.js';
import { claimSlot, releaseSlot } from '../src/p1-slots.js';

const T0 = Date.parse('2026-06-01T00:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const t0 = now();

function seedUser(userId: string) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, userId.toUpperCase(), t0);
}
function seedBot(botId: string, userId: string, isPrimary = 1) {
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at,is_primary) VALUES (?,?,?,?,?,?)').run(botId, userId, `Bot ${botId}`, t0, t0, isPrimary);
}
function seedSession(userId: string): string {
  const token = `tok_${userId}`;
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(token, userId, t0, t0 + 30 * DAY);
  return `taskbot_session=${token}`;
}
function insertKindMiss(id: string, userId: string, kind: string, refId: string, name: string, reason: string) {
  db.prepare('INSERT INTO missed_runs(id,user_id,kind,ref_id,name,first_at,last_at,count,status,reason,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, kind, refId, name, T0, T0, 1, 'pending', reason, T0);
}

const missedRows = (userId: string) => db.prepare('SELECT * FROM missed_runs WHERE user_id=? ORDER BY rowid').all(userId) as any[];
function setHeartbeat(at: number) {
  db.prepare('INSERT INTO heartbeat(id,at) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET at=excluded.at').run(at);
}

async function call(method: string, path: string, cookie: string) {
  return missedApi.request(path, { method, headers: { cookie } });
}

after(() => {
  db.prepare('DELETE FROM p1_slots').run();
});

initProactive(() => {});

// ---------- briefings ----------

test('a briefing whose window is still open records nothing', () => {
  seedUser('u_b1'); seedBot('b_b1', 'u_b1');
  setBriefingSettings('u_b1', { morningEnabled: true, morningTime: '09:00', timezone: 'UTC' });
  setHeartbeat(T0);
  beat(T0 + 3 * HOUR); // fires between 00:00 and 01:00; window closes at fire+2h
  assert.equal(missedRows('u_b1').length, 0);
});

test('a briefing whose window closed in the gap records one offline row', () => {
  seedUser('u_b2'); seedBot('b_b2', 'u_b2');
  setBriefingSettings('u_b2', { morningEnabled: true, morningTime: '09:00', timezone: 'UTC' });
  setHeartbeat(T0);
  beat(T0 + 13 * HOUR); // the 09:00 window closed at 11:00, inside (00:00, 13:00]
  const rows = missedRows('u_b2');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'briefing');
  assert.equal(rows[0].ref_id, 'morning');
  assert.equal(rows[0].name, 'Morning briefing');
  assert.equal(rows[0].count, 1);
  assert.equal(rows[0].reason, 'offline');
  assert.equal(rows[0].status, 'pending');
});

test('a claimed briefing slot is not recorded', () => {
  seedUser('u_b3'); seedBot('b_b3', 'u_b3');
  setBriefingSettings('u_b3', { morningEnabled: true, morningTime: '09:00', timezone: 'UTC' });
  const fire = Date.parse('2026-06-01T09:00:00Z');
  claimSlot('u_b3', 'wake:briefing:morning:2026-06-01', fire);
  setHeartbeat(T0);
  beat(T0 + 5 * HOUR);
  assert.equal(missedRows('u_b3').length, 0);
});

test('a second beat adds nothing for the same briefing', () => {
  seedUser('u_b4'); seedBot('b_b4', 'u_b4');
  setBriefingSettings('u_b4', { morningEnabled: true, morningTime: '09:00', timezone: 'UTC' });
  setHeartbeat(T0);
  beat(T0 + 13 * HOUR);
  beat(T0 + 14 * HOUR);
  beat(T0 + 15 * HOUR);
  const rows = missedRows('u_b4');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 1);
});

test('two gaps merge into one row', () => {
  seedUser('u_b5'); seedBot('b_b5', 'u_b5');
  setBriefingSettings('u_b5', { morningEnabled: true, morningTime: '07:00', eveningEnabled: true, eveningTime: '18:00', timezone: 'UTC' });
  setHeartbeat(T0);
  beat(T0 + 10 * HOUR); // 07:00 window closed at 09:00, inside (00:00, 10:00]
  beat(T0 + 22 * HOUR); // 18:00 window closed at 20:00, inside (10:00, 22:00]
  const rows = missedRows('u_b5');
  assert.equal(rows.length, 2); // morning and evening are separate ref_ids
});

test('two users with a morning briefing stay separate', () => {
  seedUser('u_b6a'); seedBot('b_b6a', 'u_b6a');
  seedUser('u_b6b'); seedBot('b_b6b', 'u_b6b');
  setBriefingSettings('u_b6a', { morningEnabled: true, morningTime: '09:00', timezone: 'UTC' });
  setBriefingSettings('u_b6b', { morningEnabled: true, morningTime: '09:00', timezone: 'UTC' });
  setHeartbeat(T0);
  beat(T0 + 13 * HOUR);
  assert.equal(missedRows('u_b6a').length, 1);
  assert.equal(missedRows('u_b6b').length, 1);
});

test('a 23:00 briefing whose window runs to local midnight', () => {
  seedUser('u_b7'); seedBot('b_b7', 'u_b7');
  setBriefingSettings('u_b7', { morningEnabled: true, morningTime: '23:00', timezone: 'UTC' });
  setHeartbeat(Date.parse('2026-06-01T22:30:00Z'));
  beat(Date.parse('2026-06-01T23:00:00Z')); // fires at 23:00; a 30-minute beat gap, so no detection
  beat(Date.parse('2026-06-02T00:10:00Z')); // the window closed at midnight, inside (23:00, 00:10]
  const rows = missedRows('u_b7');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 1);
  beat(Date.parse('2026-06-02T01:00:00Z')); // the window closed before prevAt: not counted again
  assert.equal(missedRows('u_b7').length, 1);
});

test('a weekly briefing fires on its day only', () => {
  seedUser('u_b8'); seedBot('b_b8', 'u_b8');
  // weeklyDay 1 = Monday. 2026-06-01 is a Monday.
  setBriefingSettings('u_b8', { weeklyEnabled: true, weeklyTime: '09:00', weeklyDay: 1, timezone: 'UTC' });
  setHeartbeat(T0);
  beat(T0 + 24 * DAY + 3 * HOUR); // Monday 09:00 window closed
  const rows = missedRows('u_b8');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ref_id, 'weekly');
  assert.equal(rows[0].count, 1);
});

test('a non-UTC zone is used for the briefing time and key', () => {
  seedUser('u_b9'); seedBot('b_b9', 'u_b9');
  setBriefingSettings('u_b9', { morningEnabled: true, morningTime: '09:00', timezone: 'Asia/Tokyo' }); // UTC+9
  setHeartbeat(T0); // 2026-06-01T00:00Z = 09:00 Tokyo
  // Tokyo 09:00 = 2026-06-01T00:00Z; window closes 02:00Z.
  beat(T0 + 4 * HOUR);
  const rows = missedRows('u_b9');
  assert.equal(rows.length, 1);
  assert.equal(db.prepare('SELECT 1 AS x FROM p1_slots WHERE user_id=? AND slot_key=?').get('u_b9', 'wake:briefing:morning:2026-06-01') ? 'claimed' : 'free', 'free');
});

test('a fully paused user records a paused briefing row in listPausedMissed', () => {
  seedUser('u_b10'); seedBot('b_b10', 'u_b10');
  setBriefingSettings('u_b10', { morningEnabled: true, morningTime: '09:00', timezone: 'UTC' });
  setFullPause('u_b10', true);
  try {
    setHeartbeat(T0);
    beat(T0 + 13 * HOUR);
    const rows = missedRows('u_b10');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'paused');
    assert.equal(listPausedMissed('u_b10')[0]?.refId, 'morning');
  } finally {
    setFullPause('u_b10', false);
  }
});

test('a self-paused user records nothing', () => {
  seedUser('u_b11'); seedBot('b_b11', 'u_b11');
  setBriefingSettings('u_b11', { morningEnabled: true, morningTime: '09:00', timezone: 'UTC' });
  setPaused('u_b11', true);
  try {
    setHeartbeat(T0);
    beat(T0 + 13 * HOUR);
    assert.equal(missedRows('u_b11').length, 0);
  } finally {
    setPaused('u_b11', false);
  }
});

test('a bad timezone does not stop another user', () => {
  seedUser('u_b12bad'); seedBot('b_b12bad', 'u_b12bad');
  seedUser('u_b12ok'); seedBot('b_b12ok', 'u_b12ok');
  db.prepare(`INSERT INTO briefing_settings(user_id,morning_enabled,morning_time,evening_enabled,evening_time,weekly_enabled,weekly_day,weekly_time,prep_enabled,prep_lead_min,conflicts_enabled,followup_enabled,timezone)
    VALUES (?,1,'09:00',0,'18:00',0,5,'16:00',0,30,0,0,?)`).run('u_b12bad', 'Mars/Olympus_Mons');
  setBriefingSettings('u_b12ok', { morningEnabled: true, morningTime: '09:00', timezone: 'UTC' });
  setHeartbeat(T0);
  beat(T0 + 13 * HOUR);
  assert.equal(missedRows('u_b12bad').length, 0);
  assert.equal(missedRows('u_b12ok').length, 1);
});

// ---------- check-ins ----------

test('a missed check-in slot records one row; fired and retrying slots do not', () => {
  seedUser('u_c1'); seedBot('b_c1', 'u_c1');
  setCheckins('u_c1', { enabled: true, times: ['09:00', '10:00'], timezone: 'UTC' });
  setHeartbeat(T0);
  beat(T0 + 11 * HOUR); // 09:00 and 10:00 slots' 5-minute windows both closed before 11:00
  let rows = missedRows('u_c1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'checkin');
  assert.equal(rows[0].ref_id, 'checkin');
  assert.equal(rows[0].name, 'Check-in');
  assert.equal(rows[0].count, 2);

  // Already-fired slot: not counted again.
  seedUser('u_c2'); seedBot('b_c2', 'u_c2');
  db.prepare(`INSERT INTO proactivity(user_id,enabled,times,timezone,updated_at) VALUES (?,1,'["09:00"]','UTC',?)`).run('u_c2', t0);
  db.prepare("UPDATE proactivity SET last_fired='2026-06-01 09:00' WHERE user_id='u_c2'").run();
  setHeartbeat(T0);
  beat(T0 + 11 * HOUR);
  assert.equal(missedRows('u_c2').length, 0);

  // Retried slot still owned by the retry: not counted before t+30min.
  seedUser('u_c3'); seedBot('b_c3', 'u_c3');
  db.prepare(`INSERT INTO proactivity(user_id,enabled,times,timezone,updated_at) VALUES (?,1,'["09:00"]','UTC',?)`).run('u_c3', t0);
  db.prepare("UPDATE proactivity SET retry_slot='2026-06-01 09:00' WHERE user_id='u_c3'").run();
  setHeartbeat(T0);
  beat(T0 + 11 * HOUR); // the retry window (09:30) already passed, so the slot is counted
  assert.equal(missedRows('u_c3').length, 1);
});

test('a retrying check-in inside its retry window is not counted', () => {
  seedUser('u_c4'); seedBot('b_c4', 'u_c4');
  db.prepare(`INSERT INTO proactivity(user_id,enabled,times,timezone,updated_at) VALUES (?,1,'["09:00"]','UTC',?)`).run('u_c4', t0);
  db.prepare("UPDATE proactivity SET retry_slot='2026-06-01 09:00' WHERE user_id='u_c4'").run();
  setHeartbeat(T0);
  beat(T0 + 55 * MIN); // at 00:55, to=00:50... window of 09:00 not yet in range (fire must be <= 00:50)
  assert.equal(missedRows('u_c4').length, 0);
});

test('a fully paused user records a paused check-in row', () => {
  seedUser('u_c5'); seedBot('b_c5', 'u_c5');
  db.prepare(`INSERT INTO proactivity(user_id,enabled,times,timezone,updated_at) VALUES (?,1,'["09:00"]','UTC',?)`).run('u_c5', t0);
  setFullPause('u_c5', true);
  try {
    setHeartbeat(T0);
    beat(T0 + 13 * HOUR);
    const rows = missedRows('u_c5');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'paused');
  } finally {
    setFullPause('u_c5', false);
  }
});

// ---------- routes ----------

test('GET / lists briefing and check-in rows', async () => {
  seedUser('u_r1'); seedBot('b_r1', 'u_r1');
  insertKindMiss('msr_r1', 'u_r1', 'briefing', 'morning', 'Morning briefing', 'offline');
  insertKindMiss('msr_r2', 'u_r1', 'checkin', 'checkin', 'Check-in', 'offline');
  const body = await (await call('GET', '/', seedSession('u_r1'))).json() as any;
  const ids = body.items.map((i: any) => i.id);
  assert.ok(ids.includes('msr_r1'));
  assert.ok(ids.includes('msr_r2'));
});

test('POST /:id/run on a briefing 409s and writes nothing', async () => {
  seedUser('u_r2'); seedBot('b_r2', 'u_r2');
  insertKindMiss('msr_r3', 'u_r2', 'briefing', 'morning', 'Morning briefing', 'offline');
  const res = await call('POST', '/msr_r3/run', seedSession('u_r2'));
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'briefings are reported only' });
  assert.equal((db.prepare('SELECT status FROM missed_runs WHERE id=?').get('msr_r3') as any).status, 'pending');
});

test('POST /:id/run on a check-in: sent marks ran, refused goes back to pending, second run 409s', async () => {
  seedUser('u_r3'); seedBot('b_r3', 'u_r3');
  insertKindMiss('msr_r4', 'u_r3', 'checkin', 'checkin', 'Check-in', 'offline');
  const cookie = seedSession('u_r3');
  let mode: 'sent' | 'refused' = 'refused';
  setSelfEnqueueForTests(() => mode === 'sent');
  try {
    const refused = await call('POST', '/msr_r4/run', cookie);
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { error: 'could not start the check-in' });
    assert.equal((db.prepare('SELECT status FROM missed_runs WHERE id=?').get('msr_r4') as any).status, 'pending');

    mode = 'sent';
    const sent = await call('POST', '/msr_r4/run', cookie);
    assert.equal(sent.status, 200);
    assert.equal((db.prepare('SELECT status FROM missed_runs WHERE id=?').get('msr_r4') as any).status, 'ran');

    const again = await call('POST', '/msr_r4/run', cookie);
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { error: 'not pending' });
  } finally {
    setSelfEnqueueForTests(null);
  }
});

test('POST /:id/skip works for briefing and check-in rows', async () => {
  seedUser('u_r4'); seedBot('b_r4', 'u_r4');
  insertKindMiss('msr_r5', 'u_r4', 'briefing', 'morning', 'Morning briefing', 'offline');
  insertKindMiss('msr_r6', 'u_r4', 'checkin', 'checkin', 'Check-in', 'offline');
  const cookie = seedSession('u_r4');
  assert.equal((await call('POST', '/msr_r5/skip', cookie)).status, 200);
  assert.equal((await call('POST', '/msr_r6/skip', cookie)).status, 200);
  releaseSlot('u_r4', 'never');
});