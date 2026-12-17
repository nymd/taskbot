import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Cron } from 'croner';
import { db, now } from '../src/db.js';
import { initRoutines, cronFireForTests, handleRoutineEvent, lastFlushDelay, runRoutine, unscheduleRoutine } from '../src/routines.js';
import { beat, listPausedMissed, missedApi, recordPausedMissed, startMissedWork } from '../src/missed.js';
import { setFullPause } from '../src/agent/origin.js';
import { fileItem } from '../src/inbox.js';
import { env } from '../src/env.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const T0 = Date.parse('2026-06-01T00:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const t0 = now();

function seedUser(userId: string) {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, userId.toUpperCase(), t0);
}
function seedBot(botId: string, userId: string) {
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(botId, userId, `Bot ${botId}`, t0, t0);
}
function seedRoutine(id: string, botId: string, schedule: string, opts: { lastRunAt?: number | null } = {}) {
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,last_run_at,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, botId, `Routine ${id}`, 'Do the thing', schedule, 'UTC', 1, opts.lastRunAt ?? null, t0);
}
function seedSession(userId: string): string {
  const token = `tok_${userId}`;
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(token, userId, t0, t0 + 30 * DAY);
  return `taskbot_session=${token}`;
}
function insertMissed(id: string, userId: string, refId: string, opts: { firstAt?: number; lastAt?: number; count?: number; status?: string; reason?: string } = {}) {
  const firstAt = opts.firstAt ?? T0;
  const lastAt = opts.lastAt ?? firstAt;
  db.prepare('INSERT INTO missed_runs(id,user_id,kind,ref_id,name,first_at,last_at,count,status,reason,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, 'routine', refId, `Routine ${refId}`, firstAt, lastAt, opts.count ?? 1, opts.status ?? 'pending', opts.reason ?? 'offline', lastAt);
}
function setCatchUpMode(routineId: string, mode: string) {
  db.prepare('INSERT INTO routine_catch_up(routine_id,mode) VALUES (?,?)').run(routineId, mode);
}

const missedRows = (userId: string) => db.prepare('SELECT * FROM missed_runs WHERE user_id=? ORDER BY rowid').all(userId) as any[];
const inboxRows = (userId: string) => db.prepare('SELECT * FROM inbox_items WHERE user_id=? ORDER BY rowid').all(userId) as any[];
const heartbeatAt = () => (db.prepare('SELECT at FROM heartbeat WHERE id=1').get() as any)?.at ?? null;
const routineField = (id: string, field: string) => (db.prepare(`SELECT ${field} AS v FROM routines WHERE id=?`).get(id) as any).v;
const rowStatus = (id: string) => (db.prepare('SELECT status FROM missed_runs WHERE id=?').get(id) as any).status;
const resetHeartbeat = () => db.prepare('DELETE FROM heartbeat').run();

async function call(method: string, path: string, cookie: string, opts: { headers?: Record<string, string>; body?: string } = {}) {
  return missedApi.request(path, {
    method,
    headers: { cookie, ...(opts.headers ?? {}) },
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  });
}
const jsonBody = (body: unknown) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

// croner arms a ref'd timer per scheduled job; stop every one so the test process can exit.
// (Event routines hold no timer, and their table columns need initTriggers, which these tests never run.)
after(() => {
  for (const r of db.prepare("SELECT id FROM routines WHERE schedule NOT LIKE 'event:%'").all() as any[]) unscheduleRoutine(r.id);
});

// ---------- detection ----------

test('a beat gap over 3 minutes records one pending row per routine', () => {
  seedUser('u_det1'); seedBot('b_det1', 'u_det1'); seedRoutine('r_det1', 'b_det1', '*/5 * * * *');
  resetHeartbeat();
  beat(T0);
  beat(T0 + HOUR);
  const rows = missedRows('u_det1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ref_id, 'r_det1');
  assert.equal(rows[0].name, 'Routine r_det1');
  assert.equal(rows[0].kind, 'routine');
  assert.equal(rows[0].count, 12);
  assert.equal(rows[0].first_at, T0);
  assert.equal(rows[0].last_at, T0 + 55 * MIN);
  assert.equal(rows[0].status, 'pending');
  assert.equal(rows[0].reason, 'offline');
  assert.equal(heartbeatAt(), T0 + HOUR);
  // 'ask' mode (the default) filed one inbox item for the routine's bot.
  const items = inboxRows('u_det1');
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Missed routine: Routine r_det1');
  assert.equal(items[0].bot_id, 'b_det1');
  assert.equal(items[0].source, 'missed');
  assert.equal(items[0].priority, 'normal');
  assert.equal(items[0].status, 'open');
  assert.equal(items[0].dedupe_key, `missed:${rows[0].id}`);
  assert.ok(items[0].body.includes('12 runs were missed'));
  assert.ok(items[0].body.includes(new Date(T0).toISOString()));
  assert.ok(items[0].body.includes(new Date(T0 + 55 * MIN).toISOString()));
});

test('gaps of 3 minutes or less are jitter and record nothing', () => {
  seedUser('u_det2'); seedBot('b_det2', 'u_det2'); seedRoutine('r_det2', 'b_det2', '*/5 * * * *');
  resetHeartbeat();
  beat(T0);
  beat(T0 + HOUR); // 12 missed fires
  beat(T0 + HOUR); // same time: no detection
  beat(T0 + HOUR + MIN); // 1-minute gap: no detection
  beat(T0 + HOUR + 3 * MIN); // exactly 3 minutes: no detection
  const rows = missedRows('u_det2');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 12);
  assert.equal(heartbeatAt(), T0 + HOUR + 3 * MIN);
});

test('fires older than 7 days are not counted', () => {
  seedUser('u_det3'); seedBot('b_det3', 'u_det3'); seedRoutine('r_det3', 'b_det3', '0 9 * * *');
  resetHeartbeat();
  beat(T0);
  beat(T0 + 30 * DAY);
  const rows = missedRows('u_det3');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 7);
  assert.equal(rows[0].first_at, Date.parse('2026-06-24T09:00:00Z'));
  assert.equal(rows[0].last_at, Date.parse('2026-06-30T09:00:00Z'));
});

test('at most 1,000 fires are counted per gap', () => {
  seedUser('u_det4'); seedBot('b_det4', 'u_det4'); seedRoutine('r_det4', 'b_det4', '*/5 * * * *');
  resetHeartbeat();
  beat(T0);
  beat(T0 + 8 * DAY);
  const rows = missedRows('u_det4');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 1000);
});

test('fires at or before last_run_at are not counted', () => {
  seedUser('u_det5'); seedBot('b_det5', 'u_det5');
  seedRoutine('r_det5', 'b_det5', '*/5 * * * *', { lastRunAt: T0 + 30 * MIN });
  resetHeartbeat();
  beat(T0);
  beat(T0 + HOUR);
  const rows = missedRows('u_det5');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].count, 5);
  assert.equal(rows[0].first_at, T0 + 35 * MIN);
  assert.equal(rows[0].last_at, T0 + 55 * MIN);
});

test('skip mode marks the row skipped and files nothing', () => {
  seedUser('u_det6'); seedBot('b_det6', 'u_det6'); seedRoutine('r_det6', 'b_det6', '*/5 * * * *');
  setCatchUpMode('r_det6', 'skip');
  resetHeartbeat();
  beat(T0);
  beat(T0 + HOUR);
  const rows = missedRows('u_det6');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'skipped');
  assert.equal(rows[0].reason, 'offline');
  assert.equal(inboxRows('u_det6').length, 0);
});

test('once mode runs the routine once and marks the row ran', () => {
  seedUser('u_det7'); seedBot('b_det7', 'u_det7'); seedRoutine('r_det7', 'b_det7', '*/5 * * * *');
  const calls: Array<{ botId: string; t: any }> = [];
  initRoutines((botId, t) => { calls.push({ botId, t }); return Promise.resolve(); });
  unscheduleRoutine('r_det7'); // no real cron timer for this routine in the test process
  setCatchUpMode('r_det7', 'once');
  resetHeartbeat();
  beat(T0);
  beat(T0 + HOUR);
  const rows = missedRows('u_det7');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'ran');
  const ran = calls.filter((c) => c.t.routineId === 'r_det7');
  assert.equal(ran.length, 1);
  assert.equal(ran[0].botId, 'b_det7');
  assert.equal(ran[0].t.type, 'routine');
  assert.ok(routineField('r_det7', 'last_run_at') != null);
  assert.equal(inboxRows('u_det7').length, 0);
});

test('once mode with a refused run goes back to pending and files an ask item', () => {
  seedUser('u_det8'); seedBot('b_det8', 'u_det8'); seedRoutine('r_det8', 'b_det8', '*/5 * * * *');
  const calls: any[] = [];
  initRoutines((botId, t) => { calls.push(t); return Promise.resolve(); });
  unscheduleRoutine('r_det8');
  setCatchUpMode('r_det8', 'once');
  db.prepare('INSERT INTO pending_turns(bot_id,state) VALUES (?,?)').run('b_det8', '{"origin":"user"}');
  try {
    resetHeartbeat();
    beat(T0);
    beat(T0 + HOUR);
    const rows = missedRows('u_det8');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, 'pending');
    assert.equal(calls.filter((t) => t.routineId === 'r_det8').length, 0);
    const items = inboxRows('u_det8');
    assert.equal(items.length, 1);
    assert.equal(items[0].status, 'open');
    assert.equal(items[0].dedupe_key, `missed:${rows[0].id}`);
  } finally {
    db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run('b_det8');
  }
});

test('one row whose catch-up throws does not drop the other rows', () => {
  seedUser('u_thr'); seedBot('b_thr_bad', 'u_thr'); seedBot('b_thr_ok', 'u_thr');
  seedRoutine('r_thr_bad', 'b_thr_bad', '*/5 * * * *');
  seedRoutine('r_thr_ok', 'b_thr_ok', '*/5 * * * *');
  setCatchUpMode('r_thr_bad', 'once');
  setCatchUpMode('r_thr_ok', 'once');
  const calls: any[] = [];
  initRoutines((botId, t) => {
    if (botId === 'b_thr_bad') throw new Error('enqueue boom'); // runRoutine throws for this bot
    calls.push({ botId, t });
    return Promise.resolve();
  });
  unscheduleRoutine('r_thr_bad');
  unscheduleRoutine('r_thr_ok');
  resetHeartbeat();
  beat(T0);
  beat(T0 + HOUR);
  const rows = missedRows('u_thr');
  assert.equal(rows.length, 2);
  const bad = rows.find((r) => r.ref_id === 'r_thr_bad')!;
  const ok = rows.find((r) => r.ref_id === 'r_thr_ok')!;
  assert.equal(bad.status, 'pending'); // the throw left the row for the user
  assert.equal(ok.status, 'ran'); // the other row was still processed
  assert.equal(calls.filter((c) => c.t.routineId === 'r_thr_ok').length, 1);
  assert.equal(inboxRows('u_thr').length, 0); // nothing filed for either row
});

// ---------- paused users ----------

test('a paused user: scheduled runs record a paused row that merges repeats', () => {
  seedUser('u_pa1'); seedBot('b_pa1', 'u_pa1'); seedRoutine('r_pa1', 'b_pa1', '*/5 * * * *');
  initRoutines(async () => {});
  setFullPause('u_pa1', true);
  try {
    assert.deepEqual(runRoutine('r_pa1'), { ok: false, reason: 'paused' });
    assert.deepEqual(runRoutine('r_pa1'), { ok: false, reason: 'paused' });
    assert.equal(routineField('r_pa1', 'last_run_at'), null);
    const rows = missedRows('u_pa1');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'paused');
    assert.equal(rows[0].status, 'pending');
    assert.equal(rows[0].count, 2);
    assert.ok(rows[0].first_at <= rows[0].last_at);
    assert.ok(rows[0].last_at - rows[0].first_at < MIN);
  } finally {
    setFullPause('u_pa1', false);
  }
});

test('a paused manual run records; unattended event runs record nothing', () => {
  seedUser('u_pa2'); seedBot('b_pa2', 'u_pa2');
  seedRoutine('r_pa2', 'b_pa2', '0 9 * * *');
  seedRoutine('r_pa2e', 'b_pa2', 'event:GMAIL_X');
  initRoutines(async () => {});
  setFullPause('u_pa2', true);
  try {
    assert.deepEqual(runRoutine('r_pa2', { manual: true }), { ok: false, reason: 'paused' });
    assert.equal(missedRows('u_pa2').length, 1);
    assert.equal(missedRows('u_pa2')[0].reason, 'paused');
    assert.deepEqual(runRoutine('r_pa2e'), { ok: false, reason: 'paused' }); // event, unattended: no row
    assert.equal(missedRows('u_pa2').length, 1);
    assert.deepEqual(runRoutine('r_pa2e', { manual: true }), { ok: false, reason: 'paused' }); // manual event run: recorded
    assert.equal(missedRows('u_pa2').length, 2);
  } finally {
    setFullPause('u_pa2', false);
  }
});

test('a paused event run re-buffers the event with a 30s floor', () => {
  seedUser('u_pa3'); seedBot('b_pa3', 'u_pa3'); seedRoutine('r_pa3', 'b_pa3', 'event:GMAIL_NEW');
  initRoutines(async () => {});
  setFullPause('u_pa3', true);
  try {
    handleRoutineEvent('r_pa3', 'Do the thing', 'payload-1');
    const buf = db.prepare('SELECT * FROM routine_event_buffer WHERE routine_id=?').all('r_pa3') as any[];
    assert.equal(buf.length, 1);
    assert.equal(buf[0].payload, 'payload-1');
    assert.ok(lastFlushDelay() >= 30_000, `delay was ${lastFlushDelay()}`);
    assert.equal(missedRows('u_pa3').length, 0);
  } finally {
    setFullPause('u_pa3', false);
  }
});

test('event runs count toward the daily run cap', async () => {
  seedUser('u_cap'); seedBot('b_cap', 'u_cap'); seedRoutine('r_cap', 'b_cap', 'event:GMAIL_CAP');
  initRoutines(async () => {});
  db.prepare('DELETE FROM routine_runs').run();
  const prevCap = env.routineMaxRunsPerDay;
  env.routineMaxRunsPerDay = 2;
  try {
    assert.deepEqual(runRoutine('r_cap'), { ok: true });
    await sleep(5); // let the in-flight promise settle
    assert.deepEqual(runRoutine('r_cap'), { ok: true });
    await sleep(5);
    assert.deepEqual(runRoutine('r_cap'), { ok: false, reason: 'daily limit of 2 runs reached' });
  } finally {
    env.routineMaxRunsPerDay = prevCap;
  }
});

test('detection while paused records a paused row and ignores the catch-up mode', () => {
  seedUser('u_pa4'); seedBot('b_pa4', 'u_pa4'); seedRoutine('r_pa4', 'b_pa4', '*/5 * * * *');
  const calls: any[] = [];
  initRoutines((botId, t) => { calls.push(t); return Promise.resolve(); });
  unscheduleRoutine('r_pa4');
  setCatchUpMode('r_pa4', 'once'); // a mode that would run the routine if detection acted on it
  setFullPause('u_pa4', true);
  try {
    resetHeartbeat();
    beat(T0);
    beat(T0 + HOUR);
    const rows = missedRows('u_pa4');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'paused');
    assert.equal(rows[0].status, 'pending');
    assert.equal(rows[0].count, 12);
    assert.equal(routineField('r_pa4', 'last_run_at'), null);
    assert.equal(calls.filter((t) => t.routineId === 'r_pa4').length, 0);
    assert.equal(inboxRows('u_pa4').length, 0);
  } finally {
    setFullPause('u_pa4', false);
  }
});

test('detection merges into the user’s pending paused row', () => {
  seedUser('u_pa5'); seedBot('b_pa5', 'u_pa5'); seedRoutine('r_pa5', 'b_pa5', '*/5 * * * *');
  insertMissed('msr_pa5', 'u_pa5', 'r_pa5', { firstAt: T0 - 2 * HOUR, lastAt: T0 - HOUR, count: 2, reason: 'paused' });
  setFullPause('u_pa5', true);
  try {
    resetHeartbeat();
    beat(T0);
    beat(T0 + HOUR);
    const rows = missedRows('u_pa5');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'msr_pa5');
    assert.equal(rows[0].count, 14);
    assert.equal(rows[0].first_at, T0 - 2 * HOUR);
    assert.equal(rows[0].last_at, T0 + 55 * MIN);
  } finally {
    setFullPause('u_pa5', false);
  }
});

test('a fire already recorded as paused is not counted again by the next gap', () => {
  seedUser('u_dc'); seedBot('b_dc', 'u_dc'); seedRoutine('r_dc', 'b_dc', '*/5 * * * *');
  const calls: any[] = [];
  initRoutines((botId, t) => { calls.push(t); return Promise.resolve(); });
  unscheduleRoutine('r_dc');
  setCatchUpMode('r_dc', 'once');
  // A paused cron fire at T0+30min recorded its paused row without moving last_run_at.
  recordPausedMissed({ id: 'r_dc', user_id: 'u_dc', name: 'Routine r_dc' }, T0 + 30 * MIN);
  resetHeartbeat();
  beat(T0);
  beat(T0 + HOUR); // the user is back: only the fires after T0+30min may be counted
  const rows = missedRows('u_dc');
  assert.equal(rows.length, 2);
  const paused = rows.find((r) => r.reason === 'paused')!;
  const offline = rows.find((r) => r.reason === 'offline')!;
  assert.equal(paused.count, 1);
  assert.equal(paused.status, 'pending'); // a paused row is never auto-run
  assert.equal(offline.count, 5); // T0+35min .. T0+55min; the 7 fires up to T0+30min are already recorded
  assert.equal(offline.first_at, T0 + 35 * MIN);
  assert.equal(offline.last_at, T0 + 55 * MIN);
  assert.equal(offline.status, 'ran'); // once mode ran the routine once
  assert.equal(calls.filter((t) => t.routineId === 'r_dc').length, 1);
});

test('listPausedMissed returns the user’s pending paused rows only', () => {
  seedUser('u_lp'); seedBot('b_lp', 'u_lp'); seedRoutine('r_lp', 'b_lp', '0 9 * * *');
  insertMissed('msr_lp1', 'u_lp', 'r_lp', { reason: 'paused' });
  insertMissed('msr_lp2', 'u_lp', 'r_lp', { reason: 'offline' });
  insertMissed('msr_lp3', 'u_lp', 'r_lp', { reason: 'paused', status: 'ran' });
  insertMissed('msr_lp4', 'u_lp', 'r_lp', { reason: 'paused', status: 'skipped' });
  const rows = listPausedMissed('u_lp');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'msr_lp1');
  assert.equal(rows[0].refId, 'r_lp');
  assert.equal(rows[0].reason, 'paused');
});

// ---------- routes ----------

test('GET / lists the user’s rows newest first with every routine catch-up mode', async () => {
  seedUser('u_g1'); seedBot('b_g1', 'u_g1');
  seedRoutine('r_g1', 'b_g1', '0 9 * * *');
  seedRoutine('r_g2', 'b_g1', '0 10 * * *');
  seedUser('u_g2'); seedBot('b_g2', 'u_g2'); seedRoutine('r_g3', 'b_g2', '0 11 * * *');
  setCatchUpMode('r_g1', 'once');
  insertMissed('msr_g1a', 'u_g1', 'r_g1', { lastAt: T0 });
  insertMissed('msr_g1b', 'u_g1', 'r_g2', { lastAt: T0 + MIN });
  insertMissed('msr_g2a', 'u_g2', 'r_g3', { lastAt: T0 + 2 * MIN });
  const res = await call('GET', '/', seedSession('u_g1'));
  assert.equal(res.status, 200);
  const body = await res.json() as any;
  assert.deepEqual(body.items.map((i: any) => i.id), ['msr_g1b', 'msr_g1a']);
  assert.deepEqual(body.modes, { r_g1: 'once', r_g2: 'ask' });
  const item = body.items[1];
  assert.equal(item.refId, 'r_g1');
  assert.equal(item.name, 'Routine r_g1');
  assert.equal(item.count, 1);
  assert.equal(item.status, 'pending');
  assert.equal(item.reason, 'offline');
});

test('GET / caps the list at 100 items', async () => {
  seedUser('u_g3'); seedBot('b_g3', 'u_g3');
  for (let i = 0; i < 105; i++) insertMissed(`msr_g3_${i}`, 'u_g3', 'r_g3', { lastAt: T0 + i * MIN });
  const res = await call('GET', '/', seedSession('u_g3'));
  const body = await res.json() as any;
  assert.equal(body.items.length, 100);
  assert.equal(body.items[0].id, 'msr_g3_104'); // newest last_at first
});

test('POST /:id/run runs the routine, marks the row ran and resolves the inbox item', async () => {
  seedUser('u_g4'); seedBot('b_g4', 'u_g4'); seedRoutine('r_g4', 'b_g4', '0 9 * * *');
  const calls: any[] = [];
  initRoutines((botId, t) => { calls.push(t); return Promise.resolve(); });
  insertMissed('msr_g4', 'u_g4', 'r_g4');
  fileItem('u_g4', { botId: 'b_g4', kind: 'decision', title: 'Missed routine: Routine r_g4', source: 'missed', dedupeKey: 'missed:msr_g4' });
  const cookie = seedSession('u_g4');
  const res = await call('POST', '/msr_g4/run', cookie);
  assert.equal(res.status, 200);
  assert.equal(rowStatus('msr_g4'), 'ran');
  const ran = calls.filter((t) => t.routineId === 'r_g4');
  assert.equal(ran.length, 1);
  assert.equal((db.prepare('SELECT status FROM inbox_items WHERE dedupe_key=?').get('missed:msr_g4') as any).status, 'done');
  const again = await call('POST', '/msr_g4/run', cookie);
  assert.equal(again.status, 409);
  assert.deepEqual(await again.json(), { error: 'not pending' });
});

test('run and skip 404 on unknown or foreign rows', async () => {
  seedUser('u_g5'); seedBot('b_g5', 'u_g5'); seedRoutine('r_g5', 'b_g5', '0 9 * * *');
  seedUser('u_g6'); seedBot('b_g6', 'u_g6');
  insertMissed('msr_g5', 'u_g5', 'r_g5');
  const c5 = seedSession('u_g5');
  const c6 = seedSession('u_g6');
  assert.equal((await call('POST', '/nope/run', c5)).status, 404);
  assert.equal((await call('POST', '/nope/skip', c5)).status, 404);
  assert.equal((await call('POST', '/msr_g5/run', c6)).status, 404);
  assert.equal((await call('POST', '/msr_g5/skip', c6)).status, 404);
  assert.equal(rowStatus('msr_g5'), 'pending');
});

test('rows whose routine was deleted are hidden from the lists', async () => {
  seedUser('u_gone'); seedBot('b_gone', 'u_gone');
  seedRoutine('r_gone', 'b_gone', '0 9 * * *');
  seedRoutine('r_kept', 'b_gone', '0 10 * * *');
  insertMissed('msr_gone1', 'u_gone', 'r_gone', { reason: 'paused', lastAt: T0 });
  insertMissed('msr_gone2', 'u_gone', 'r_gone', { lastAt: T0 + MIN });
  insertMissed('msr_kept', 'u_gone', 'r_kept', { reason: 'paused', lastAt: T0 + 2 * MIN });
  db.prepare('DELETE FROM routines WHERE id=?').run('r_gone');
  assert.deepEqual(listPausedMissed('u_gone').map((r) => r.id), ['msr_kept']);
  const res = await call('GET', '/', seedSession('u_gone'));
  const body = await res.json() as any;
  assert.deepEqual(body.items.map((i: any) => i.id), ['msr_kept']);
});

test('POST /:id/run while the user is paused 409s and writes nothing', async () => {
  seedUser('u_g7'); seedBot('b_g7', 'u_g7'); seedRoutine('r_g7', 'b_g7', '0 9 * * *');
  insertMissed('msr_g7', 'u_g7', 'r_g7');
  setFullPause('u_g7', true);
  try {
    const res = await call('POST', '/msr_g7/run', seedSession('u_g7'));
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'paused' });
    assert.equal(rowStatus('msr_g7'), 'pending');
    assert.equal(routineField('r_g7', 'last_run_at'), null);
  } finally {
    setFullPause('u_g7', false);
  }
});

test('POST /:id/run with a refused run 409s with the reason and keeps the row pending', async () => {
  seedUser('u_g8'); seedBot('b_g8', 'u_g8'); seedRoutine('r_g8', 'b_g8', '0 9 * * *');
  const calls: any[] = [];
  initRoutines((botId, t) => { calls.push(t); return Promise.resolve(); });
  insertMissed('msr_g8', 'u_g8', 'r_g8');
  db.prepare('INSERT INTO pending_turns(bot_id,state) VALUES (?,?)').run('b_g8', '{"origin":"user"}');
  const cookie = seedSession('u_g8');
  try {
    const res = await call('POST', '/msr_g8/run', cookie);
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'waiting for an approval' });
    assert.equal(rowStatus('msr_g8'), 'pending');
    assert.equal(calls.filter((t) => t.routineId === 'r_g8').length, 0);
    db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run('b_g8');
    const res2 = await call('POST', '/msr_g8/run', cookie);
    assert.equal(res2.status, 200);
    assert.equal(rowStatus('msr_g8'), 'ran');
  } finally {
    db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run('b_g8');
  }
});

test('POST /:id/skip marks the row skipped, resolves the item, and a second skip 409s', async () => {
  seedUser('u_g9'); seedBot('b_g9', 'u_g9'); seedRoutine('r_g9', 'b_g9', '0 9 * * *');
  insertMissed('msr_g9', 'u_g9', 'r_g9');
  fileItem('u_g9', { botId: 'b_g9', kind: 'decision', title: 'Missed routine: Routine r_g9', source: 'missed', dedupeKey: 'missed:msr_g9' });
  const cookie = seedSession('u_g9');
  const res = await call('POST', '/msr_g9/skip', cookie);
  assert.equal(res.status, 200);
  assert.equal(rowStatus('msr_g9'), 'skipped');
  assert.equal((db.prepare('SELECT status FROM inbox_items WHERE dedupe_key=?').get('missed:msr_g9') as any).status, 'done');
  const again = await call('POST', '/msr_g9/skip', cookie);
  assert.equal(again.status, 409);
});

test('PUT /routines/:id validates the mode and the owner', async () => {
  seedUser('u_g10'); seedBot('b_g10', 'u_g10'); seedRoutine('r_g10', 'b_g10', '0 9 * * *');
  seedUser('u_g11'); seedBot('b_g11', 'u_g11'); seedRoutine('r_g11', 'b_g11', '0 9 * * *');
  const c10 = seedSession('u_g10');
  const c11 = seedSession('u_g11');
  const modeOf = () => (db.prepare('SELECT mode FROM routine_catch_up WHERE routine_id=?').get('r_g10') as any)?.mode ?? null;

  const ok = await call('PUT', '/routines/r_g10', c10, jsonBody({ mode: 'skip' }));
  assert.equal(ok.status, 200);
  assert.equal(modeOf(), 'skip');
  const ok2 = await call('PUT', '/routines/r_g10', c10, jsonBody({ mode: 'once' }));
  assert.equal(ok2.status, 200);
  assert.equal(modeOf(), 'once');

  for (const body of [jsonBody({ mode: 'nope' }), jsonBody({}), jsonBody({ mode: 5 }), { headers: { 'content-type': 'application/json' }, body: '{oops' }]) {
    const res = await call('PUT', '/routines/r_g10', c10, body);
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(modeOf(), 'once'); // the 400s wrote nothing

  const foreign = await call('PUT', '/routines/r_g10', c11, jsonBody({ mode: 'skip' }));
  assert.equal(foreign.status, 404);
  const unknown = await call('PUT', '/routines/r_unknown', c10, jsonBody({ mode: 'skip' }));
  assert.equal(unknown.status, 404);

  const big = JSON.stringify({ mode: 'skip', pad: 'x'.repeat(5000) });
  const res413 = await call('PUT', '/routines/r_g10', c10, { headers: { 'content-type': 'application/json' }, body: big });
  assert.equal(res413.status, 413);
  assert.deepEqual(await res413.json(), { error: 'body too large' });
});

test('cookie writes from another site are 403; GET passes', async () => {
  seedUser('u_g12'); seedBot('b_g12', 'u_g12'); seedRoutine('r_g12', 'b_g12', '0 9 * * *');
  insertMissed('msr_g12', 'u_g12', 'r_g12');
  const cookie = seedSession('u_g12');
  const res1 = await call('POST', '/msr_g12/run', cookie, { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(res1.status, 403);
  assert.deepEqual(await res1.json(), { error: 'forbidden' });
  const res2 = await call('POST', '/msr_g12/skip', cookie, { headers: { origin: 'https://evil.example' } });
  assert.equal(res2.status, 403);
  const res3 = await call('PUT', '/routines/r_g12', cookie, { ...jsonBody({ mode: 'skip' }), headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' } });
  assert.equal(res3.status, 403);
  assert.equal(rowStatus('msr_g12'), 'pending');
  assert.equal((db.prepare('SELECT 1 AS x FROM routine_catch_up WHERE routine_id=?').get('r_g12') as any)?.x, undefined);
  assert.equal((await call('GET', '/', cookie)).status, 200);
});

// ---------- late cron fires ----------

test('a cron fire more than 3 minutes late is skipped; on-time and boundary fires run', () => {
  seedUser('u_cl'); seedBot('b_cl', 'u_cl');
  seedRoutine('r_cl_late', 'b_cl', '0 0 1 1 *');
  seedRoutine('r_cl_ontime', 'b_cl', '0 0 1 1 *');
  const calls: any[] = [];
  initRoutines((botId, t) => { calls.push(t); return Promise.resolve(); });
  const expected = new Cron('0 0 1 1 *', { timezone: 'UTC' }).nextRun()!.getTime();
  assert.equal(cronFireForTests('r_cl_late', expected + 3 * MIN + 1), true);
  assert.equal(calls.filter((t) => t.routineId === 'r_cl_late').length, 0);
  assert.equal(routineField('r_cl_late', 'last_run_at'), null);
  assert.equal(cronFireForTests('r_cl_ontime', expected + 3 * MIN), false); // exactly 3 minutes: still on time
  assert.equal(calls.filter((t) => t.routineId === 'r_cl_ontime').length, 1);
  assert.ok(routineField('r_cl_ontime', 'last_run_at') != null);
});

// ---------- heartbeat lifecycle ----------

test('startMissedWork beats once and is idempotent', () => {
  resetHeartbeat();
  startMissedWork();
  const first = heartbeatAt();
  assert.ok(first != null && Math.abs(first - now()) < MIN);
  startMissedWork();
  assert.equal(heartbeatAt(), first);
});