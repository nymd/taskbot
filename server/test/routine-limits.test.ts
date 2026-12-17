import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import {
  bufferEvent,
  bufferedRoutineIds,
  canStartRun,
  clearBuffer,
  isInFlight,
  markInFlight,
  minGapMinutes,
  noteSkip,
  recordRun,
  routineLimitError,
  runsInLastDay,
  takeBuffered,
} from '../src/routine-limits.js';
import { handleRoutineEvent, initRoutines, lastFlushDelay, runRoutine, unscheduleRoutine } from '../src/routines.js';
import { disableRoutinesForAccounts } from '../src/triggers.js';

disableRoutinesForAccounts([]); // runs migrate(), adding the trigger_* columns

const t0 = now();
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u1', 'u1@example.test', 'U', t0);
for (const id of ['b1', 'b2']) db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, 'u1', `Bot ${id}`, t0, t0);

const DEFAULTS = {
  routineMinIntervalMin: env.routineMinIntervalMin,
  routineMaxPerBot: env.routineMaxPerBot,
  routineMaxPerUser: env.routineMaxPerUser,
  routineMaxRunsPerDay: env.routineMaxRunsPerDay,
  routineEventWindowSec: env.routineEventWindowSec,
};
const restoreEnv = () => Object.assign(env, DEFAULTS);

function addRoutine(id: string, botId: string, schedule: string, enabled = 1) {
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, botId, `Routine ${id}`, 'Do the thing', schedule, 'UTC', enabled, now());
}

const eventRows = (botId: string, ref: string) =>
  (db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='event'").all(botId) as any[]).map((r) => JSON.parse(r.body)).filter((b) => b.ref === ref);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('minGapMinutes reads the next 50 runs', () => {
  assert.equal(minGapMinutes('*/5 * * * *', 'UTC'), 5);
  assert.equal(minGapMinutes('0,2 9 * * *', 'UTC'), 2);
  assert.equal(minGapMinutes('0 8 * * *', 'UTC'), 1440);
  assert.equal(minGapMinutes('event:GMAIL_X', 'UTC'), null);
});

test('routineLimitError enforces the minimum interval', () => {
  env.routineMinIntervalMin = 5;
  try {
    assert.equal(routineLimitError('u1', 'b1', '*/2 * * * *', 'UTC', { checkCounts: false }), 'Routines can run at most every 5 minutes.');
    assert.equal(routineLimitError('u1', 'b1', '*/5 * * * *', 'UTC', { checkCounts: false }), null);
  } finally {
    restoreEnv();
  }
});

test('routineLimitError counts enabled routines per bot', () => {
  db.prepare('DELETE FROM routines').run();
  addRoutine('rl_bot1', 'b1', '0 9 * * *');
  addRoutine('rl_bot2', 'b1', '0 10 * * *');
  env.routineMinIntervalMin = 0;
  env.routineMaxPerBot = 2;
  env.routineMaxPerUser = 0;
  try {
    assert.equal(routineLimitError('u1', 'b1', '0 11 * * *', 'UTC', { checkCounts: true }), 'This bot already has 2 active routines (the limit).');
    assert.equal(routineLimitError('u1', 'b1', '0 11 * * *', 'UTC', { checkCounts: true, excludeRoutineId: 'rl_bot1' }), null);
    db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run('rl_bot2');
    assert.equal(routineLimitError('u1', 'b1', '0 11 * * *', 'UTC', { checkCounts: true }), null);
  } finally {
    restoreEnv();
  }
});

test('routineLimitError counts enabled routines across a user', () => {
  db.prepare('DELETE FROM routines').run();
  addRoutine('rl_u1', 'b1', '0 9 * * *');
  addRoutine('rl_u2', 'b1', '0 10 * * *');
  addRoutine('rl_u3', 'b2', '0 11 * * *');
  env.routineMinIntervalMin = 0;
  env.routineMaxPerBot = 0;
  env.routineMaxPerUser = 3;
  try {
    assert.equal(routineLimitError('u1', 'b2', '0 12 * * *', 'UTC', { checkCounts: true }), 'You already have 3 active routines across your bots (the limit).');
    assert.equal(routineLimitError('u1', 'b2', '0 12 * * *', 'UTC', { checkCounts: true, excludeRoutineId: 'rl_u3' }), null);
  } finally {
    restoreEnv();
  }
});

test('canStartRun blocks overlaps, approvals and the daily cap', async () => {
  let releaseFirst!: () => void;
  const first = new Promise<void>((res) => { releaseFirst = res; });
  markInFlight('rl_inflight', first);
  try {
    assert.deepEqual(canStartRun('b1', 'rl_inflight', 'u1', false), { ok: false, reason: 'already running' });
    db.prepare('INSERT INTO pending_turns(bot_id,state) VALUES (?,?)').run('b1', '{}');
    assert.deepEqual(canStartRun('b1', 'rl_other', 'u1', false), { ok: false, reason: 'waiting for an approval' });
    db.prepare('DELETE FROM pending_turns').run();
    env.routineMaxRunsPerDay = 2;
    try {
      db.prepare('DELETE FROM routine_runs').run();
      recordRun('u1', 'rl_a');
      recordRun('u1', 'rl_b');
      assert.equal(runsInLastDay('u1'), 2);
      assert.deepEqual(canStartRun('b1', 'rl_other', 'u1', false), { ok: false, reason: 'daily limit of 2 runs reached' });
      assert.deepEqual(canStartRun('b1', 'rl_other', 'u1', true), { ok: true });
    } finally {
      restoreEnv();
    }
    releaseFirst();
    await first;
    assert.equal(isInFlight('rl_inflight'), false);
  } finally {
    releaseFirst();
  }
});

test('recordRun prunes rows older than 48 hours', () => {
  db.prepare('DELETE FROM routine_runs').run();
  db.prepare('INSERT INTO routine_runs(user_id,routine_id,at) VALUES (?,?,?)').run('u1', 'rl_old', now() - 3 * 24 * 60 * 60 * 1000);
  recordRun('u1', 'rl_new');
  const rows = (db.prepare('SELECT routine_id FROM routine_runs WHERE user_id=?').all('u1') as any[]).map((r) => r.routine_id);
  assert.deepEqual(rows, ['rl_new']);
});

test('noteSkip appends one row per routine per day', () => {
  noteSkip('b1', 'rl_skip', 'Skip me', 'daily limit of 2 runs reached');
  noteSkip('b1', 'rl_skip', 'Skip me', 'daily limit of 2 runs reached');
  const rows = eventRows('b1', 'rl_skip');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, 'routine-updated');
  assert.equal(rows[0].text, 'Routine skipped: Skip me (daily limit of 2 runs reached)');
});

test('the event buffer keeps payloads oldest first', () => {
  bufferEvent('rl_buf1', 'one');
  bufferEvent('rl_buf1', 'two');
  assert.deepEqual(takeBuffered('rl_buf1'), ['one', 'two']);
  assert.deepEqual(takeBuffered('rl_buf1'), []);
  bufferEvent('rl_buf1', 'three');
  clearBuffer('rl_buf1');
  assert.deepEqual(takeBuffered('rl_buf1'), []);
  assert.ok(!bufferedRoutineIds().includes('rl_buf1'));
});

test('runRoutine skips a user who is not on the allowlist', () => {
  db.prepare('DELETE FROM routines').run();
  initRoutines(() => Promise.resolve());
  env.routineMaxRunsPerDay = 0;
  try {
    addRoutine('rl_block', 'b1', '0 9 * * *', 0);
    process.env.ALLOWED_EMAILS = 'someone@else.test';
    try {
      assert.deepEqual(runRoutine('rl_block'), { ok: false, reason: 'user not allowed' });
      assert.equal(eventRows('b1', 'rl_block').filter((b) => b.event === 'routine-run').length, 0);
      process.env.ALLOWED_EMAILS = 'u1@example.test';
      assert.deepEqual(runRoutine('rl_block'), { ok: true });
      assert.equal(eventRows('b1', 'rl_block').filter((b) => b.event === 'routine-run').length, 1);
    } finally {
      delete process.env.ALLOWED_EMAILS;
      unscheduleRoutine('rl_block');
    }
  } finally {
    restoreEnv();
  }
});

test('runRoutine never overlaps itself', async () => {
  db.prepare('DELETE FROM routines').run();
  let releaseFirst!: () => void;
  const first = new Promise<void>((res) => { releaseFirst = res; });
  const prompts: string[] = [];
  initRoutines((_botId, t) => {
    prompts.push(t.prompt);
    return prompts.length === 1 ? first : Promise.resolve();
  });
  env.routineMaxRunsPerDay = 0;
  env.routineEventWindowSec = 0;
  try {
    addRoutine('rl_run1', 'b1', '0 9 * * *', 0); // disabled: initRoutines must not arm a real cron job
    assert.deepEqual(runRoutine('rl_run1'), { ok: true });
    assert.deepEqual(runRoutine('rl_run1'), { ok: false, reason: 'already running' });
    assert.deepEqual(runRoutine('rl_run1', { manual: true }), { ok: false, reason: 'already running' });
    releaseFirst();
    await first;
    assert.deepEqual(runRoutine('rl_run1'), { ok: true });
    assert.equal(prompts.length, 2);
    assert.equal(eventRows('b1', 'rl_run1').filter((b) => b.event === 'routine-run').length, 2);
    unscheduleRoutine('rl_run1');
  } finally {
    releaseFirst();
    restoreEnv();
  }
});

test('handleRoutineEvent runs at once, buffers during a run and flushes both payloads', async () => {
  db.prepare('DELETE FROM routines').run();
  let releaseRun!: () => void;
  const run = new Promise<void>((res) => { releaseRun = res; });
  const prompts: string[] = [];
  initRoutines((_botId, t) => {
    prompts.push(t.prompt);
    return prompts.length === 1 ? run : Promise.resolve();
  });
  env.routineEventWindowSec = 0;
  env.routineMaxRunsPerDay = 0;
  try {
    addRoutine('rl_ev1', 'b1', 'event:GMAIL_NEW');
    handleRoutineEvent('rl_ev1', 'Do the thing\n\n[Event: GMAIL_NEW]\npayload-live', 'payload-live');
    assert.equal(prompts.length, 1);
    handleRoutineEvent('rl_ev1', 'Do the thing\n\n[Event: GMAIL_NEW]\npayload-one', 'payload-one');
    handleRoutineEvent('rl_ev1', 'Do the thing\n\n[Event: GMAIL_NEW]\npayload-two', 'payload-two');
    assert.equal(prompts.length, 1);
    releaseRun();
    await run;
    await sleep(1200);
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1].includes('[2 events: GMAIL_NEW]'), prompts[1]);
    assert.ok(prompts[1].includes('payload-one'));
    assert.ok(prompts[1].includes('payload-two'));
    assert.ok(prompts[1].includes('payload-one\n---\npayload-two'));
    unscheduleRoutine('rl_ev1');
  } finally {
    releaseRun();
    restoreEnv();
  }
});

test('the flush prompt keeps 20 payloads and reports the dropped ones', async () => {
  db.prepare('DELETE FROM routines').run();
  const prompts: string[] = [];
  initRoutines((_botId, t) => {
    prompts.push(t.prompt);
    return Promise.resolve();
  });
  env.routineEventWindowSec = 0;
  env.routineMaxRunsPerDay = 0;
  try {
    addRoutine('rl_ev2', 'b1', 'event:SLACK_MSG');
    let releaseRun!: () => void;
    markInFlight('rl_ev2', new Promise<void>((res) => { releaseRun = res; }));
    for (let i = 0; i < 25; i++) handleRoutineEvent('rl_ev2', 'Do the thing', `payload-${i}`);
    releaseRun();
    await sleep(1200);
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].includes('[20 events: SLACK_MSG]'), prompts[0]);
    assert.ok(prompts[0].includes('payload-19'));
    assert.ok(!prompts[0].includes('payload-20'));
    assert.ok(prompts[0].endsWith('(5 more events were dropped)'));
    unscheduleRoutine('rl_ev2');
  } finally {
    restoreEnv();
  }
});

test('unscheduleRoutine clears the buffer', () => {
  addRoutine('rl_ev3', 'b1', 'event:GMAIL_X');
  bufferEvent('rl_ev3', 'kept');
  assert.deepEqual(takeBuffered('rl_ev3'), ['kept']);
  bufferEvent('rl_ev3', 'dropped');
  unscheduleRoutine('rl_ev3');
  assert.deepEqual(takeBuffered('rl_ev3'), []);
});

test('an approval re-buffer schedules the next flush at least 30s away', () => {
  db.prepare('DELETE FROM routines').run();
  initRoutines(() => Promise.resolve());
  env.routineEventWindowSec = 0;
  env.routineMaxRunsPerDay = 0;
  try {
    addRoutine('rl_appr', 'b1', 'event:GMAIL_NEW');
    db.prepare('INSERT INTO pending_turns(bot_id,state) VALUES (?,?)').run('b1', '{}');
    try {
      handleRoutineEvent('rl_appr', 'Do the thing', 'payload');
    } finally {
      db.prepare('DELETE FROM pending_turns').run();
    }
    assert.ok(lastFlushDelay() >= 30_000, `delay was ${lastFlushDelay()}`);
    unscheduleRoutine('rl_appr');
  } finally {
    restoreEnv();
  }
});

test('initRoutines pauses an enabled routine that runs more often than the minimum', () => {
  db.prepare('DELETE FROM routines').run();
  env.routineMinIntervalMin = 5;
  try {
    addRoutine('rl_freq', 'b1', '*/2 * * * *', 1);
    initRoutines(() => Promise.resolve());
    assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get('rl_freq') as any).enabled, 0);
    const notes = eventRows('b1', 'rl_freq').filter((b) => b.event === 'routine-updated');
    assert.equal(notes.length, 1);
    assert.equal(notes[0].text, 'Routine paused: Routine rl_freq (runs more often than every 5 minutes; change its schedule to turn it back on)');
    unscheduleRoutine('rl_freq');
  } finally {
    restoreEnv();
  }
});
