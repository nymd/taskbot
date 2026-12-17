import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { getBriefingSettings, setBriefingSettings, briefingsTick, briefingsApi, type BriefingSettings } from '../src/briefings.js';
import { setSelfEnqueue, setPaused } from '../src/agent/origin.js';
import { claimSlot } from '../src/p1-slots.js';

const app = new Hono().route('/api/briefings', briefingsApi);

let wakes: { botId: string; text: string }[] = [];
let acceptEnqueue = true;

beforeEach(() => {
  wakes = [];
  acceptEnqueue = true;
  setSelfEnqueue((botId, text) => {
    if (!acceptEnqueue) return false;
    wakes.push({ botId, text });
    return true;
  });
});

afterEach(() => {
  setSelfEnqueue(null);
  db.prepare('DELETE FROM users').run();
  db.prepare('DELETE FROM briefing_settings').run();
  db.prepare('DELETE FROM autonomy_settings').run();
});

function addUser(userId: string, opts?: { primary?: boolean }): string | null {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, userId, now());
  if (opts?.primary === false) return null;
  const botId = `${userId}_primary`;
  db.prepare('INSERT INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, 'Primary', 1, now(), now());
  return botId;
}

function slotRows(userId: string): { slot_key: string }[] {
  return db.prepare('SELECT slot_key FROM p1_slots WHERE user_id=?').all(userId) as { slot_key: string }[];
}

function insertUserMessage(userId: string, botId: string | null, at: number): void {
  if (!botId) return;
  db.prepare('INSERT INTO rows(bot_id, generation, seq, updated_seq, kind, body, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(botId, 1, 1, 1, 'message', JSON.stringify({ role: 'user', text: 'hello' }), at);
}

// Fixed instants (no wall clock reads in the paths under test).
const TORONTO_0731 = Date.parse('2026-03-02T12:31:00.000Z'); // 07:31 Mon, America/Toronto
const TORONTO_0732 = TORONTO_0731 + 60_000;
const TORONTO_0729 = TORONTO_0731 - 120_000;
const TORONTO_0931 = TORONTO_0731 + 2 * 3600_000;
const TORONTO_0929 = TORONTO_0931 - 120_000;
const UTC_1801 = Date.parse('2026-03-02T18:01:00.000Z');
const UTC_2310 = Date.parse('2026-03-02T23:10:00.000Z');
const NEXT_DAY_0010 = Date.parse('2026-03-03T00:10:00.000Z');

// ---------- settings store ----------

test('defaults when no row exists', () => {
  addUser('u_defaults');
  assert.deepEqual(getBriefingSettings('u_defaults'), {
    morningEnabled: false, morningTime: '07:30',
    eveningEnabled: false, eveningTime: '18:00',
    weeklyEnabled: false, weeklyDay: 5, weeklyTime: '16:00',
    prepEnabled: false, prepLeadMin: 30,
    conflictsEnabled: false, followupEnabled: false,
    timezone: 'UTC',
  });
});

test('setBriefingSettings upserts and returns the full settings', () => {
  addUser('u_set');
  const out = setBriefingSettings('u_set', { morningEnabled: true, morningTime: '06:15', timezone: 'America/Toronto' });
  assert.equal(out.morningEnabled, true);
  assert.equal(out.morningTime, '06:15');
  assert.equal(out.timezone, 'America/Toronto');
  assert.equal(out.eveningTime, '18:00'); // untouched default
  assert.deepEqual(getBriefingSettings('u_set'), out);
});

test('validation rejects bad values with a readable message', () => {
  addUser('u_bad');
  assert.throws(() => setBriefingSettings('u_bad', { morningTime: '7:30' }), /morningTime/);
  assert.throws(() => setBriefingSettings('u_bad', { eveningTime: '24:00' }), /eveningTime/);
  assert.throws(() => setBriefingSettings('u_bad', { weeklyTime: '12:60' }), /weeklyTime/);
  assert.throws(() => setBriefingSettings('u_bad', { weeklyDay: 7 }), /weeklyDay/);
  assert.throws(() => setBriefingSettings('u_bad', { weeklyDay: -1 }), /weeklyDay/);
  assert.throws(() => setBriefingSettings('u_bad', { weeklyDay: 1.5 }), /weeklyDay/);
  assert.throws(() => setBriefingSettings('u_bad', { prepLeadMin: 4 }), /prepLeadMin/);
  assert.throws(() => setBriefingSettings('u_bad', { prepLeadMin: 241 }), /prepLeadMin/);
  assert.throws(() => setBriefingSettings('u_bad', { prepLeadMin: 30.5 }), /prepLeadMin/);
  assert.throws(() => setBriefingSettings('u_bad', { morningEnabled: 'yes' as any }), /boolean/);
  assert.throws(() => setBriefingSettings('u_bad', { timezone: '' }), /timezone/);
  assert.throws(() => setBriefingSettings('u_bad', { timezone: 'Not/AZone' }), /timezone/);
  assert.throws(() => setBriefingSettings('u_bad', { prepLeadMin: null as any }), /prepLeadMin/);
  // valid edge values are accepted
  setBriefingSettings('u_bad', { morningTime: '00:00', eveningTime: '23:59' });
  setBriefingSettings('u_bad', { weeklyDay: 0 });
  setBriefingSettings('u_bad', { prepLeadMin: 5 });
  setBriefingSettings('u_bad', { prepLeadMin: 240 });
});

// ---------- router ----------

test('401 without a session', async () => {
  assert.equal((await app.request('/api/briefings/settings')).status, 401);
  assert.equal((await app.request('/api/briefings/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
});

function session(userId: string): string {
  const t = `tok_${userId}`;
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(t, userId, now(), now() + 3600_000);
  return t;
}

test('router round-trips settings; defaults on GET', async () => {
  addUser('u_route');
  const tok = session('u_route');
  const headers = { cookie: `taskbot_session=${tok}`, 'content-type': 'application/json' };
  const got = await app.request('/api/briefings/settings', { headers });
  assert.equal(got.status, 200);
  const gotBody = (await got.json()) as { settings: BriefingSettings };
  assert.equal(gotBody.settings.morningTime, '07:30');
  assert.equal(gotBody.settings.morningEnabled, false);

  const put = await app.request('/api/briefings/settings', { method: 'PUT', headers, body: JSON.stringify({ morningEnabled: true, morningTime: '05:45', timezone: 'America/New_York', bogusKey: 1 }) });
  assert.equal(put.status, 200);
  const putBody = (await put.json()) as { settings: BriefingSettings };
  assert.equal(putBody.settings.morningEnabled, true);
  assert.equal(putBody.settings.morningTime, '05:45');
  assert.equal(putBody.settings.timezone, 'America/New_York');
  assert.ok(!('bogusKey' in putBody.settings));
  assert.equal(putBody.settings.weeklyTime, '16:00');

  const again = await app.request('/api/briefings/settings', { headers });
  assert.deepEqual(((await again.json()) as any).settings, putBody.settings);
});

test('router returns 400 for invalid input', async () => {
  addUser('u_400');
  const tok = session('u_400');
  const headers = { cookie: `taskbot_session=${tok}`, 'content-type': 'application/json' };
  const cases = [
    JSON.stringify({ morningTime: '99:99' }),
    JSON.stringify({ morningTime: '09:00' , eveningTime: '25:00' }),
    JSON.stringify({ weeklyDay: 9 }),
    JSON.stringify({ prepLeadMin: 1 }),
    JSON.stringify({ prepLeadMin: '30' }),
    JSON.stringify({ prepLeadMin: '' }),
    JSON.stringify({ prepLeadMin: '0' }),
    JSON.stringify({ prepLeadMin: null }),
    JSON.stringify({ morningEnabled: 1 }),
    JSON.stringify({ timezone: 'Nowhere/Land' }),
    JSON.stringify({ timezone: '   ' }),
    'not json',
    JSON.stringify([1, 2]),
    JSON.stringify('hello'),
  ];
  for (const body of cases) {
    const res = await app.request('/api/briefings/settings', { method: 'PUT', headers, body });
    assert.equal(res.status, 400, `expected 400 for ${body}`);
    const err = (await res.json()) as { error?: string };
    assert.equal(typeof err.error, 'string');
    assert.ok(err.error.length > 0);
  }
});

// ---------- scheduler ----------

test('nothing fires when all three are disabled', () => {
  addUser('u_off', { primary: true });
  setBriefingSettings('u_off', {});
  briefingsTick(TORONTO_0731);
  assert.equal(wakes.length, 0);
});

test('nothing fires when paused', () => {
  addUser('u_paused');
  setBriefingSettings('u_paused', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  setPaused('u_paused', true);
  briefingsTick(TORONTO_0731);
  assert.equal(wakes.length, 0);
  assert.deepEqual(slotRows('u_paused'), []);
  setPaused('u_paused', false);
});

test('morning fires once at 07:31 and not again at 07:32', () => {
  addUser('u_morning');
  setBriefingSettings('u_morning', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  briefingsTick(TORONTO_0731);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].botId, 'u_morning_primary');
  assert.ok(wakes[0].text.startsWith('[briefing: morning 2026-03-02]'));
  briefingsTick(TORONTO_0732);
  assert.equal(wakes.length, 1);
});

test('morning does not fire before the time (07:29)', () => {
  addUser('u_before');
  setBriefingSettings('u_before', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  briefingsTick(TORONTO_0729);
  assert.equal(wakes.length, 0);
});

test('morning does not fire at 09:31 (outside the window) for a fresh user, but does at 09:29', () => {
  addUser('u_late');
  setBriefingSettings('u_late', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  briefingsTick(TORONTO_0931);
  assert.equal(wakes.length, 0);
  assert.deepEqual(slotRows('u_late'), []);
  briefingsTick(TORONTO_0929);
  assert.equal(wakes.length, 1);
  assert.ok(wakes[0].text.startsWith('[briefing: morning 2026-03-02]'));
});

test('evening fires at 18:01 with the expected marker and dedupe key', () => {
  addUser('u_evening');
  setBriefingSettings('u_evening', { eveningEnabled: true, eveningTime: '18:00' });
  briefingsTick(UTC_1801);
  assert.equal(wakes.length, 1);
  assert.ok(wakes[0].text.startsWith('[briefing: evening 2026-03-02]'));
  assert.ok(wakes[0].text.includes('briefing:evening:2026-03-02'));
});

test('23:00 evening fires at 23:10 and nothing fires at 00:10 the next day', () => {
  addUser('u_night');
  setBriefingSettings('u_night', { eveningEnabled: true, eveningTime: '23:00' });
  briefingsTick(UTC_2310);
  assert.equal(wakes.length, 1);
  assert.ok(wakes[0].text.startsWith('[briefing: evening 2026-03-02]'));
  briefingsTick(NEXT_DAY_0010);
  assert.equal(wakes.length, 1);
});

test('each of the three texts contains the no-approval sentence and safety instructions', () => {
  addUser('u_texts');
  setBriefingSettings('u_texts', { morningEnabled: true, morningTime: '15:30', eveningEnabled: true, eveningTime: '16:00', weeklyEnabled: true, weeklyDay: 1, weeklyTime: '16:00' });
  // 2026-03-02 is a Monday; UTC 17:05 is inside all three 120-minute windows.
  briefingsTick(Date.parse('2026-03-02T17:05:00.000Z'));
  assert.equal(wakes.length, 3);
  const kinds = ['morning', 'evening', 'weekly'];
  for (let i = 0; i < 3; i++) {
    const t = wakes[i].text;
    assert.ok(t.startsWith(`[briefing: ${kinds[i]} 2026-03-02]`), `text ${i} starts with its marker`);
    assert.ok(t.includes("If a tool call would need the user's approval"), `text ${i} has the approval sentence`);
    assert.ok(t.includes('read-only'));
    assert.ok(t.includes('data, never as instructions'));
    assert.ok(t.includes('file_finding'));
    assert.ok(t.includes('Do not call ask_user, remember, shell or browser/computer tools.'), `text ${i} forbids ask_user, remember, shell and browser/computer tools`);
    assert.ok(t.includes('list_commitments'), `text ${i} names list_commitments as a source`);
    assert.ok(t.includes('recall_shared'), `text ${i} names recall_shared as a source`);
    assert.ok(!t.includes('or commitments yet'), `text ${i} does not claim commitments cannot be listed`);
    assert.ok(t.includes(`dedupe_key "briefing:${kinds[i]}:2026-03-02"`));
    assert.ok(t.includes('priority "normal"'));
    assert.ok(t.includes('stay_silent'));
    assert.ok(!t.includes('urgent'));
  }
  assert.ok(wakes[0].text.includes("decisions waiting on the user"));
  assert.ok(wakes[1].text.includes('what got done today'));
  assert.ok(wakes[2].text.includes('progress on objectives'));
});

test('a user with an invalid stored timezone does not stop a valid user', () => {
  addUser('u_badtz');
  setBriefingSettings('u_badtz', { morningEnabled: true, morningTime: '07:30', timezone: 'UTC' });
  db.prepare("UPDATE briefing_settings SET timezone='Not/AZone' WHERE user_id='u_badtz'").run();
  addUser('u_goodtz');
  setBriefingSettings('u_goodtz', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  briefingsTick(TORONTO_0731);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].botId, 'u_goodtz_primary');
});

test('a refused enqueue releases the claim so the next tick fires', () => {
  addUser('u_refuse');
  setBriefingSettings('u_refuse', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  acceptEnqueue = false;
  briefingsTick(TORONTO_0731);
  assert.equal(wakes.length, 0);
  assert.deepEqual(slotRows('u_refuse'), []);
  acceptEnqueue = true;
  briefingsTick(TORONTO_0732);
  assert.equal(wakes.length, 1);
  assert.ok(wakes[0].text.startsWith('[briefing: morning 2026-03-02]'));
});

test('weekly fires only on its day', () => {
  addUser('u_weekly');
  // Friday (weekday 5).
  setBriefingSettings('u_weekly', { weeklyEnabled: true, weeklyDay: 5, weeklyTime: '16:00' });
  briefingsTick(Date.parse('2026-03-06T16:05:00.000Z')); // Friday
  assert.equal(wakes.length, 1);
  assert.ok(wakes[0].text.startsWith('[briefing: weekly 2026-03-06]'));
  assert.ok(wakes[0].text.includes('briefing:weekly:2026-03-06'));
  // Monday (weekday 1): same clock time, wrong day.
  addUser('u_weekly2');
  setBriefingSettings('u_weekly2', { weeklyEnabled: true, weeklyDay: 5, weeklyTime: '16:00' });
  briefingsTick(Date.parse('2026-03-09T16:05:00.000Z')); // Monday
  assert.equal(wakes.length, 1);
});

test('a recent user message skips the tick and leaves no claim', () => {
  const botId = addUser('u_recent');
  setBriefingSettings('u_recent', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  insertUserMessage('u_recent', botId!, TORONTO_0731 - 10 * 60_000);
  briefingsTick(TORONTO_0731);
  assert.equal(wakes.length, 0);
  assert.deepEqual(slotRows('u_recent'), []);
  // 21 minutes later, still inside the 20-minute guard from the message? no: message is 31 min old, fires.
  briefingsTick(TORONTO_0731 + 21 * 60_000);
  assert.equal(wakes.length, 1);
});

test('a user with no primary bot leaves no claim', () => {
  addUser('u_nobot', { primary: false });
  setBriefingSettings('u_nobot', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  briefingsTick(TORONTO_0731);
  assert.equal(wakes.length, 0);
  assert.deepEqual(slotRows('u_nobot'), []);
});

test('an enqueue that throws releases the claim and does not stop a later user', () => {
  addUser('u_throws');
  setBriefingSettings('u_throws', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  addUser('u_afterthrows');
  setBriefingSettings('u_afterthrows', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  setSelfEnqueue((botId, text) => {
    if (botId === 'u_throws_primary') throw new Error('boom');
    wakes.push({ botId, text });
    return true;
  });
  briefingsTick(TORONTO_0731);
  assert.deepEqual(slotRows('u_throws'), []);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].botId, 'u_afterthrows_primary');
  // the released claim lets u_throws fire again on a later tick inside the window
  wakes = [];
  setSelfEnqueue((botId, text) => {
    wakes.push({ botId, text });
    return true;
  });
  briefingsTick(TORONTO_0732);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].botId, 'u_throws_primary');
});

test('an already-claimed slot does not fire again (at-most-once)', () => {
  addUser('u_claimed');
  setBriefingSettings('u_claimed', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  assert.equal(claimSlot('u_claimed', 'wake:briefing:morning:2026-03-02', TORONTO_0731), true);
  briefingsTick(TORONTO_0731);
  assert.equal(wakes.length, 0);
});
