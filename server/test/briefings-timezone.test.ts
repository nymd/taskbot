import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { setBriefingSettings, briefingsTick } from '../src/briefings.js';
import { setSelfEnqueue, setPaused } from '../src/agent/origin.js';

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
  db.prepare('DELETE FROM bots').run();
  db.prepare('DELETE FROM briefing_settings').run();
  db.prepare('DELETE FROM autonomy_settings').run();
  db.prepare('DELETE FROM p1_slots').run();
});

function addUser(userId: string): string {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, userId, now());
  const botId = `${userId}_primary`;
  db.prepare('INSERT INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, 'Primary', 1, now(), now());
  return botId;
}

// 2026-03-02T12:31Z is 07:31 in America/Toronto (EST) and 07:31 on 2026-03-03 in Pacific/Kiritimati.
const MORNING_TORONTO = Date.parse('2026-03-02T12:31:00.000Z');
const AFTER_TZ_SWITCH = Date.parse('2026-03-02T17:30:00.000Z');
const NEXT_MORNING = Date.parse('2026-03-03T12:31:00.000Z');

test('a timezone change does not fire the same briefing twice', () => {
  addUser('u_tz');
  setBriefingSettings('u_tz', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  briefingsTick(MORNING_TORONTO);
  assert.equal(wakes.length, 1);
  assert.ok(wakes[0].text.startsWith('[briefing: morning 2026-03-02]'));

  setBriefingSettings('u_tz', { timezone: 'Pacific/Kiritimati' });
  briefingsTick(AFTER_TZ_SWITCH);
  assert.equal(wakes.length, 1);

  // The user is not stuck: a genuinely new day still fires.
  briefingsTick(Date.parse('2026-03-03T17:30:00.000Z'));
  assert.equal(wakes.length, 2);
  assert.ok(wakes[1].text.startsWith('[briefing: morning 2026-03-04]'));
});

test('a user with no timezone change fires again the next morning', () => {
  addUser('u_repeat');
  setBriefingSettings('u_repeat', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  briefingsTick(MORNING_TORONTO);
  assert.equal(wakes.length, 1);
  assert.ok(wakes[0].text.startsWith('[briefing: morning 2026-03-02]'));
  briefingsTick(NEXT_MORNING);
  assert.equal(wakes.length, 2);
  assert.ok(wakes[1].text.startsWith('[briefing: morning 2026-03-03]'));
});

test('a refused enqueue still lets a tick a minute later fire', () => {
  addUser('u_refused');
  setBriefingSettings('u_refused', { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  acceptEnqueue = false;
  briefingsTick(MORNING_TORONTO);
  assert.equal(wakes.length, 0);
  acceptEnqueue = true;
  briefingsTick(MORNING_TORONTO + 60_000);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].botId, 'u_refused_primary');
  assert.ok(wakes[0].text.startsWith('[briefing: morning 2026-03-02]'));
});

test('the guard is per user', () => {
  addUser('u_one');
  addUser('u_two');
  for (const id of ['u_one', 'u_two']) setBriefingSettings(id, { morningEnabled: true, morningTime: '07:30', timezone: 'America/Toronto' });
  briefingsTick(MORNING_TORONTO);
  assert.equal(wakes.length, 2);
  setBriefingSettings('u_one', { timezone: 'Pacific/Kiritimati' });
  setBriefingSettings('u_two', { timezone: 'Pacific/Kiritimati' });
  briefingsTick(AFTER_TZ_SWITCH);
  assert.equal(wakes.length, 2); // neither repeats after the switch
  addUser('u_three');
  setBriefingSettings('u_three', { morningEnabled: true, morningTime: '07:30', timezone: 'Pacific/Kiritimati' });
  briefingsTick(AFTER_TZ_SWITCH);
  assert.equal(wakes.length, 3); // a user without a recent claim still fires
  assert.ok(wakes[2].text.startsWith('[briefing: morning 2026-03-03]'));
});