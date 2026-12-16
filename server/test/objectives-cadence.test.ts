import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { setSelfEnqueue } from '../src/agent/origin.js';
import {
  completeObjective,
  createObjective,
  getObjectiveRow,
  objectivesTick,
  setObjectivesClockForTests,
} from '../src/objectives.js';

const T0 = Date.parse('2026-04-01T09:00:00.000Z');
const MIN = 60_000;
let t = T0;
const advance = (ms: number) => { t += ms; };

let wakes: { botId: string; text: string }[] = [];

const row = (id: string) => getObjectiveRow(id)!;

function create(botId: string, args: Record<string, unknown>): any {
  const r = createObjective('u1', botId, args);
  assert.ok(r.objective, `create ${JSON.stringify(args)}: ${r.error}`);
  return r.objective;
}

before(() => {
  db.prepare('DELETE FROM objectives').run();
  db.prepare('DELETE FROM objective_wakes').run();
  db.prepare('DELETE FROM bots').run();
  db.prepare('DELETE FROM users').run();
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u1', 'u1@example.test', 'U1', T0);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b1', 'u1', 'Bot b1', T0, T0);
});

beforeEach(() => {
  t = T0;
  wakes = [];
  db.prepare('DELETE FROM objectives').run();
  db.prepare('DELETE FROM objective_wakes').run();
  setObjectivesClockForTests(() => t);
  setSelfEnqueue((botId, text) => { wakes.push({ botId, text }); return true; });
});

after(() => {
  setObjectivesClockForTests(null);
  setSelfEnqueue(null);
});

test('a weekly cadence wakes on the cadence, not hourly', () => {
  const o = create('b1', { title: 'Weekly review', cadence_min: 10080 });
  objectivesTick();
  assert.equal(wakes.length, 1);
  assert.equal(row(o.id).next_check_at, T0 + 10080 * MIN, 'the next check is one week out');
  advance(61 * MIN);
  objectivesTick();
  assert.equal(wakes.length, 1, 'no hourly wake');
  advance(10080 * MIN - 61 * MIN + 1 * MIN);
  objectivesTick();
  assert.equal(wakes.length, 2, 'woken on the cadence');
});

test('an objective without a cadence wakes again after an hour', () => {
  const o = create('b1', { title: 'One-off thing' });
  objectivesTick();
  assert.equal(row(o.id).next_check_at, T0 + 60 * MIN);
  advance(61 * MIN);
  objectivesTick();
  assert.equal(wakes.length, 2);
});

test('a verifying wake keeps the 60 minute schedule even with a cadence', () => {
  const o = create('b1', { title: 'Recurring', cadence_min: 10080 });
  completeObjective('u1', 'b1', { id: o.id, evidence: 'did it' });
  objectivesTick();
  assert.equal(wakes.length, 1);
  assert.equal(row(o.id).next_check_at, T0 + 60 * MIN);
});

test('the wake text names the recurring cadence only when one is set', () => {
  const rec = create('b1', { title: 'Recurring', cadence_min: 10080 });
  objectivesTick();
  assert.match(wakes[0].text, /This is a recurring responsibility, checked every 10080 minutes\. Pass check_in_min to update_objective only if it needs attention sooner\./);

  create('b1', { title: 'One-off' });
  objectivesTick();
  assert.equal(wakes.length, 2);
  assert.doesNotMatch(wakes[1].text, /recurring responsibility/);
  assert.match(wakes[1].text, /One-off/);
});