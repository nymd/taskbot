import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db } from '../src/db.js';
import { hub } from '../src/lib/hub.js';
import { setSelfEnqueue } from '../src/agent/origin.js';
import {
  completeObjective,
  confirmObjective,
  createObjective,
  getObjectiveRow,
  objectivesApi,
  objectivesTick,
  setObjectivesClockForTests,
  updateObjectiveById,
} from '../src/objectives.js';
import { OBJECTIVE_TOOLS } from '../src/agent/tools-objectives.js';
import type { ToolCtx } from '../src/agent/tools.js';
import type { Objective, ServerEvent } from '../src/types.js';

const T0 = Date.parse('2026-03-01T09:00:00.000Z');
let t = T0;
const advance = (ms: number) => { t += ms; };

let wakes: { botId: string; text: string }[] = [];
let enqueueResult = true;

const ctxOf = (botId: string, userId = 'u1'): ToolCtx => ({
  userId, botId, depth: 0,
  enqueueBotMessage: () => {},
});

function tool(name: string) {
  const def = OBJECTIVE_TOOLS.find((x) => x.name === name);
  assert.ok(def, `tool ${name} exists`);
  return def!;
}

/** Call a tool; success resolves to { ok, ...objective }, refusal to { ok: false, error }. */
async function callTool(name: string, args: any, ctx: ToolCtx): Promise<any> {
  const res = await tool(name).impl(args, ctx);
  try {
    return { ok: true, ...(JSON.parse(res.output) as Objective) };
  } catch {
    return { ok: false, error: String(res.output) };
  }
}

/** Call a tool that must succeed; returns the objective. */
async function mustOk(name: string, args: any, ctx: ToolCtx): Promise<Objective> {
  const r = await callTool(name, args, ctx);
  assert.equal(r.ok, true, `${name}: ${r.error}`);
  return r as Objective;
}

function create(botId: string, args: Record<string, unknown>, userId = 'u1'): Objective {
  const r = createObjective(userId, botId, args);
  assert.ok(r.objective, `create ${JSON.stringify(args)}: ${r.error}`);
  return r.objective;
}

function refuse(fn: () => { error?: string }, what: string) {
  const r = fn();
  assert.ok(r.error, `${what} refused`);
  return r.error!;
}

const row = (id: string) => getObjectiveRow(id)!;

before(() => {
  db.prepare('DELETE FROM objectives').run();
  db.prepare('DELETE FROM objective_wakes').run();
  db.prepare('DELETE FROM auth_sessions').run();
  db.prepare('DELETE FROM users').run();
  db.prepare('DELETE FROM bots').run();
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u1', 'u1@example.test', 'U1', T0);
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u2', 'u2@example.test', 'U2', T0);
  for (const [id, userId] of [['b1', 'u1'], ['b2', 'u1'], ['b3', 'u2']]) {
    db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, `Bot ${id}`, T0, T0);
  }
  const realNow = Date.now();
  db.prepare('INSERT OR IGNORE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run('tok_u1', 'u1', realNow, realNow + 24 * 3600_000);
  db.prepare('INSERT OR IGNORE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run('tok_u2', 'u2', realNow, realNow + 24 * 3600_000);
});

beforeEach(() => {
  t = T0;
  wakes = [];
  enqueueResult = true;
  db.prepare('DELETE FROM objectives').run();
  db.prepare('DELETE FROM objective_wakes').run();
  setObjectivesClockForTests(() => t);
  setSelfEnqueue((botId, text) => { if (enqueueResult) wakes.push({ botId, text }); return enqueueResult; });
});

after(() => {
  setObjectivesClockForTests(null);
  setSelfEnqueue(null);
});

// ---------- tools exist with the contract labels ----------

test('the five tools exist with their labels and working activity', () => {
  assert.deepEqual(Object.fromEntries(OBJECTIVE_TOOLS.map((x) => [x.name, x.label])), {
    create_objective: 'Setting an objective',
    update_objective: 'Updating an objective',
    list_objectives: 'Checking objectives',
    complete_objective: 'Finishing an objective',
    confirm_objective: 'Verifying an objective',
  });
  for (const x of OBJECTIVE_TOOLS) assert.equal(x.activity, 'working');
});

// ---------- create -> tick ----------

test('create wakes once on the next tick, not again a minute later', async () => {
  const o = await mustOk('create_objective', { title: 'Ship report', steps: ['draft', 'review'] }, ctxOf('b1'));
  assert.equal(o.status, 'active');
  assert.equal(o.nextCheckAt, T0);
  objectivesTick();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].botId, 'b1');
  assert.match(wakes[0].text, /Ship report/);
  assert.match(wakes[0].text, /draft/);
  assert.match(wakes[0].text, /update_objective/);
  assert.equal(row(o.id).next_check_at, T0 + 60 * 60_000);
  advance(60_000);
  objectivesTick();
  assert.equal(wakes.length, 1);
});

test('enqueueSelf false -> retried after 5 min and no wake counted', () => {
  const o = create('b1', { title: 'Retry me' });
  enqueueResult = false;
  objectivesTick();
  assert.equal(wakes.length, 0);
  assert.equal(row(o.id).next_check_at, T0 + 5 * 60_000);
  advance(5 * 60_000);
  enqueueResult = true;
  objectivesTick();
  assert.equal(wakes.length, 1);
  assert.equal(row(o.id).next_check_at, T0 + 5 * 60_000 + 60 * 60_000);
});

test('24 wakes in a day -> the 25th due objective is not woken; after the window it is', () => {
  for (let i = 0; i < 20; i++) create('b1', { title: `Cap ${i}` });
  const ids = (db.prepare('SELECT id FROM objectives ORDER BY created_at, id').all() as any[]).map((r) => r.id);
  for (let i = 0; i < 20; i++) {
    db.prepare('UPDATE objectives SET next_check_at=? WHERE id=?').run(t, ids[i]);
    objectivesTick();
    assert.equal(wakes.length, i + 1, `wake ${i + 1}`);
    advance(60_000);
  }
  // The 20-objective cap forces churn: finish one, create one more, until 24 wakes fired.
  const extras: string[] = [];
  for (let i = 0; i < 5; i++) {
    db.prepare("UPDATE objectives SET status='done' WHERE id=?").run(ids[i]);
    extras.push(create('b1', { title: `Extra ${i}` }).id);
  }
  db.prepare('UPDATE objectives SET next_check_at=? WHERE id=?').run(t, extras[4]);
  objectivesTick();
  assert.equal(wakes.length, 21, 'wake 21');
  advance(60_000);
  db.prepare('UPDATE objectives SET next_check_at=? WHERE id=?').run(t, extras[1]);
  objectivesTick();
  assert.equal(wakes.length, 22, 'wake 22');
  advance(60_000);
  db.prepare('UPDATE objectives SET next_check_at=? WHERE id=?').run(t, extras[2]);
  objectivesTick();
  assert.equal(wakes.length, 23, 'wake 23');
  advance(60_000);
  db.prepare('UPDATE objectives SET next_check_at=? WHERE id=?').run(t, extras[3]);
  objectivesTick();
  assert.equal(wakes.length, 24, 'wake 24');
  advance(60_000);
  db.prepare('UPDATE objectives SET next_check_at=? WHERE id=?').run(t, extras[0]);
  objectivesTick();
  assert.equal(wakes.length, 24, '25th wake refused inside the window');
  // After the rolling 24 h window the first wakes age out.
  advance(24 * 60 * 60_000);
  objectivesTick();
  assert.equal(wakes.length, 25, 'woken after the window passed');
});

// ---------- per-tick fan-out ----------

test('one tick wakes both users: at most one wake per user, but never starving another user', () => {
  const a = create('b1', { title: 'User one' }, 'u1');
  const b = create('b3', { title: 'User two' }, 'u2');
  db.prepare('UPDATE objectives SET next_check_at=?').run(t);
  objectivesTick();
  assert.equal(wakes.length, 2, 'both users get a wake in one tick');
  const botIds = wakes.map((w) => w.botId).sort();
  assert.deepEqual(botIds, ['b1', 'b3']);
  assert.equal(row(a.id).next_check_at, t + 60 * 60_000);
  assert.equal(row(b.id).next_check_at, t + 60 * 60_000);
});

test('one user with two due objectives on different bots -> one wake in one tick', () => {
  const a = create('b1', { title: 'First' });
  const b = create('b2', { title: 'Second' });
  db.prepare('UPDATE objectives SET next_check_at=?').run(t);
  objectivesTick();
  assert.equal(wakes.length, 1, 'one user, one wake');
  assert.ok(['b1', 'b2'].includes(wakes[0].botId));
  const wokenId = wakes[0].botId === 'b1' ? a.id : b.id;
  const skippedId = wakes[0].botId === 'b1' ? b.id : a.id;
  assert.equal(row(wokenId).next_check_at, t + 60 * 60_000, 'the woken one is moved');
  assert.equal(row(skippedId).next_check_at, t, 'the skipped one stays due');
});

// ---------- dependencies ----------

test('B depending on A is not woken until A is confirmed, then is due at once', async () => {
  const a = await mustOk('create_objective', { title: 'A' }, ctxOf('b1'));
  const b = await mustOk('create_objective', { title: 'B', depends_on: [a.id] }, ctxOf('b2'));
  db.prepare('UPDATE objectives SET next_check_at=?').run(t);
  objectivesTick();
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].text, /A/);
  db.prepare('UPDATE objectives SET next_check_at=? WHERE id=?').run(t, b.id);
  objectivesTick();
  assert.equal(wakes.length, 1, 'B waits on A');
  await mustOk('complete_objective', { id: a.id, evidence: 'a is done' }, ctxOf('b1'));
  objectivesTick(); // queues the verification wake
  const conf = await mustOk('confirm_objective', { id: a.id, verified: true, note: 'checked' }, ctxOf('b1'));
  assert.equal(conf.status, 'done');
  assert.equal(row(b.id).next_check_at, t, 'B is due at once');
  objectivesTick();
  assert.equal(wakes.length, 3, 'A woke, verification woke, B woke');
  assert.match(wakes[2].text, /B/);
});

// ---------- verification gating ----------

test('complete then immediate confirm is refused; after a tick it is allowed', async () => {
  const o = await mustOk('create_objective', { title: 'Gated' }, ctxOf('b1'));
  const c1 = await mustOk('complete_objective', { id: o.id, evidence: 'I did it' }, ctxOf('b1'));
  assert.equal(c1.status, 'verifying');
  assert.equal(c1.nextCheckAt, t);
  assert.equal(row(o.id).verify_ready, 0);
  const refused = await callTool('confirm_objective', { id: o.id, verified: true, note: 'x' }, ctxOf('b1'));
  assert.equal(refused.ok, false);
  assert.match(refused.error, /later turn/);
  assert.equal(row(o.id).status, 'verifying');
  objectivesTick();
  assert.equal(wakes.length, 1);
  assert.match(wakes[0].text, /I did it/);
  assert.match(wakes[0].text, /confirm_objective/);
  assert.equal(row(o.id).verify_ready, 1);
  const ok = await mustOk('confirm_objective', { id: o.id, verified: true, note: 'checked' }, ctxOf('b1'));
  assert.equal(ok.status, 'done');
});

test('confirm_objective on an active objective is refused', async () => {
  const o = create('b1', { title: 'No verify' });
  const r = await callTool('confirm_objective', { id: o.id, verified: true, note: 'x' }, ctxOf('b1'));
  assert.equal(r.ok, false);
  assert.match(r.error, /later turn/);
});

test('complete_objective on a paused and on a canceled objective is refused', async () => {
  const p = create('b1', { title: 'Paused' });
  const c = create('b1', { title: 'Canceled' });
  db.prepare("UPDATE objectives SET status='paused' WHERE id=?").run(p.id);
  db.prepare("UPDATE objectives SET status='canceled' WHERE id=?").run(c.id);
  assert.match(refuse(() => completeObjective('u1', 'b1', { id: p.id, evidence: 'x' }), 'complete paused'), /paused/);
  assert.match(refuse(() => completeObjective('u1', 'b1', { id: c.id, evidence: 'x' }), 'complete canceled'), /canceled/);
  assert.match(refuse(() => completeObjective('u1', 'b1', { id: p.id, evidence: ' ' }), 'empty evidence'), /evidence/);
});

// ---------- blocked ----------

test('blocked -> update_objective status active -> due at once', async () => {
  const o = create('b1', { title: 'Blocked thing' });
  const blocked = await mustOk('update_objective', { id: o.id, status: 'blocked', blocker: 'need the VPN' }, ctxOf('b1'));
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.nextCheckAt, null);
  assert.equal(row(o.id).blocker, 'need the VPN');
  objectivesTick();
  assert.equal(wakes.length, 0, 'blocked is not due');
  assert.match(refuse(() => updateObjectiveById('u1', 'b1', { id: o.id, status: 'blocked' }), 'blocked without blocker'), /blocker/);
  assert.match(refuse(() => updateObjectiveById('u1', 'b1', { id: o.id, status: 'blocked', blocker: 'x', check_in_min: 30 }), 'blocked with check_in_min'), /check_in_min/);
  const back = await mustOk('update_objective', { id: o.id, status: 'active' }, ctxOf('b1'));
  assert.equal(back.status, 'active');
  assert.equal(back.nextCheckAt, t);
  assert.equal(row(o.id).blocker, '');
  objectivesTick();
  assert.equal(wakes.length, 1);
});

// ---------- confirm outcomes ----------

test('verifying -> confirm false -> active; confirm true -> done; with cadence -> active and future nextCheckAt', async () => {
  const o = create('b1', { title: 'Flip', detail: 'base' });
  await mustOk('complete_objective', { id: o.id, evidence: 'ev' }, ctxOf('b1'));
  objectivesTick();
  const falseR = await mustOk('confirm_objective', { id: o.id, verified: false, note: 'not really' }, ctxOf('b1'));
  assert.equal(falseR.status, 'active');
  assert.equal(falseR.nextCheckAt, t + 15 * 60_000);
  assert.equal(falseR.detail, 'base\nnot really');
  const again = await callTool('confirm_objective', { id: o.id, verified: true, note: 'x' }, ctxOf('b1'));
  assert.equal(again.ok, false, 'active objective cannot be confirmed');

  await mustOk('complete_objective', { id: o.id, evidence: 'ev2' }, ctxOf('b1'));
  objectivesTick();
  const trueR = await mustOk('confirm_objective', { id: o.id, verified: true, note: 'good' }, ctxOf('b1'));
  assert.equal(trueR.status, 'done');
  assert.equal(trueR.nextCheckAt, null);

  const rec = create('b1', { title: 'Recurring', cadence_min: 60, steps: ['a', 'b'] });
  db.prepare('UPDATE objectives SET steps=? WHERE id=?').run(JSON.stringify([{ text: 'a', done: true }, { text: 'b', done: false }]), rec.id);
  await mustOk('complete_objective', { id: rec.id, evidence: 'ev3' }, ctxOf('b1'));
  objectivesTick();
  const recR = await mustOk('confirm_objective', { id: rec.id, verified: true, note: 'again' }, ctxOf('b1'));
  assert.equal(recR.status, 'active');
  assert.equal(recR.nextCheckAt, t + 60 * 60_000);
  assert.deepEqual(recR.steps, [{ text: 'a', done: false }, { text: 'b', done: false }]);
});

// ---------- scoping and refusals ----------

test('update_objective on a paused objective is refused; another bot\'s id is refused', async () => {
  const p = create('b1', { title: 'P' });
  db.prepare("UPDATE objectives SET status='paused' WHERE id=?").run(p.id);
  assert.match(refuse(() => updateObjectiveById('u1', 'b1', { id: p.id, detail: 'x' }), 'update paused'), /paused/);
  const other = create('b2', { title: 'Other bot' });
  assert.match(refuse(() => updateObjectiveById('u1', 'b1', { id: other.id, detail: 'x' }), 'foreign bot update'), /not found/);
  assert.match(refuse(() => completeObjective('u1', 'b1', { id: other.id, evidence: 'x' }), 'foreign bot complete'), /not found/);
  assert.match(refuse(() => confirmObjective('u1', 'b1', { id: other.id, verified: true, note: 'x' }), 'foreign bot confirm'), /not found/);
});

test('depends_on validation: foreign, canceled and recurring ids are refused', () => {
  const foreign = create('b3', { title: 'Foreign' }, 'u2');
  const canceled = create('b1', { title: 'Canc' });
  db.prepare("UPDATE objectives SET status='canceled' WHERE id=?").run(canceled.id);
  const recurring = create('b1', { title: 'Rec', cadence_min: 60 });
  assert.match(refuse(() => createObjective('u1', 'b1', { title: 'X', depends_on: [foreign.id] }), 'foreign dep'), /does not exist/);
  assert.match(refuse(() => createObjective('u1', 'b1', { title: 'X', depends_on: [canceled.id] }), 'canceled dep'), /canceled/);
  assert.match(refuse(() => createObjective('u1', 'b1', { title: 'X', depends_on: [recurring.id] }), 'recurring dep'), /recurring/);
});

// ---------- cadence_min / check_in_min validation ----------

test('cadence_min of 0, 5 and NaN are refused; check_in_min likewise', () => {
  for (const bad of [0, 5, Number.NaN]) {
    assert.ok(refuse(() => createObjective('u1', 'b1', { title: 'Bad cadence', cadence_min: bad }), `cadence_min ${bad}`));
  }
  const good = create('b1', { title: 'Ok' });
  for (const bad of [0, 5, Number.NaN, 14]) {
    assert.ok(refuse(() => updateObjectiveById('u1', 'b1', { id: good.id, check_in_min: bad }), `check_in_min ${bad}`));
  }
  const ok = updateObjectiveById('u1', 'b1', { id: good.id, check_in_min: 15 })!;
  assert.equal(ok.objective!.nextCheckAt, t + 15 * 60_000);
});

test('at most 20 non-finished objectives per user', () => {
  for (let i = 0; i < 20; i++) create('b1', { title: `N${i}` });
  assert.ok(refuse(() => createObjective('u1', 'b2', { title: 'One too many' }), '21st'), '21st refused');
  db.prepare("UPDATE objectives SET status='done' WHERE title='N0'").run();
  assert.ok(createObjective('u1', 'b2', { title: 'Fits again' }).objective, 'fits after finishing one');
});

// ---------- routes ----------

test('routes: list, patch, delete, scoping', async () => {
  const root = new Hono().route('/api/objectives', objectivesApi);
  const cookie = 'grokbot_session=tok_u1';

  const o1 = create('b1', { title: 'R1' });
  const o2 = create('b1', { title: 'R2' });
  advance(1000);
  updateObjectiveById('u1', 'b1', { id: o1.id, detail: 'bumped' });
  const listRes = await root.request('/api/objectives', { headers: { cookie } });
  assert.equal(listRes.status, 200);
  const list = ((await listRes.json()) as any).objectives;
  assert.ok(Array.isArray(list), `objectives is a list, got ${JSON.stringify(list)}`);
  assert.deepEqual(list.map((x: any) => x.id), [o1.id, o2.id], 'newest updated first');

  assert.equal((await root.request('/api/objectives')).status, 401);

  const bad = await root.request(`/api/objectives/${o2.id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'verifying' }) });
  assert.equal(bad.status, 400);

  const pause = await root.request(`/api/objectives/${o2.id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'paused' }) });
  assert.equal(pause.status, 200);
  assert.equal((await pause.json() as any).objective.status, 'paused');

  const resume = await root.request(`/api/objectives/${o2.id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'active' }) });
  assert.equal(resume.status, 200);
  assert.equal((await resume.json() as any).objective.nextCheckAt, t);

  const foreignPatch = await root.request(`/api/objectives/${o2.id}`, { method: 'PATCH', headers: { cookie: 'grokbot_session=tok_u2', 'content-type': 'application/json' }, body: JSON.stringify({ status: 'paused' }) });
  assert.equal(foreignPatch.status, 404);
  const foreignDelete = await root.request(`/api/objectives/${o2.id}`, { method: 'DELETE', headers: { cookie: 'grokbot_session=tok_u2' } });
  assert.equal(foreignDelete.status, 404);

  const del = await root.request(`/api/objectives/${o1.id}`, { method: 'DELETE', headers: { cookie } });
  assert.deepEqual(await del.json(), { ok: true });
  assert.equal(getObjectiveRow(o1.id), null);
});

test('routes: activating done or canceled is 400; canceling and deleting strip dependents', async () => {
  const root = new Hono().route('/api/objectives', objectivesApi);
  const cookie = 'grokbot_session=tok_u1';
  const done = create('b1', { title: 'Fin' });
  db.prepare("UPDATE objectives SET status='done' WHERE id=?").run(done.id);
  const r1 = await root.request(`/api/objectives/${done.id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'active' }) });
  assert.equal(r1.status, 400);

  const dep = create('b1', { title: 'Dep', depends_on: [done.id] });
  const dep2 = create('b1', { title: 'Dep2', depends_on: [done.id] });
  const cancel = await root.request(`/api/objectives/${done.id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'canceled' }) });
  assert.equal(cancel.status, 200);
  assert.deepEqual(JSON.parse(row(dep.id).depends_on), [], 'dependency removed on cancel');
  assert.deepEqual(JSON.parse(row(dep2.id).depends_on), [], 'dependency removed on cancel');

  const delTarget = create('b1', { title: 'DelTarget' });
  const delDep = create('b1', { title: 'DelDep', depends_on: [delTarget.id] });
  const del = await root.request(`/api/objectives/${delTarget.id}`, { method: 'DELETE', headers: { cookie } });
  assert.deepEqual(await del.json(), { ok: true });
  assert.deepEqual(JSON.parse(row(delDep.id).depends_on), [], 'dependency removed on delete');
});

// ---------- hub events ----------

test('every change emits {type:objectives}', async () => {
  const events: ServerEvent[] = [];
  const unsub = hub.subscribe('u1', (ev) => events.push(ev));
  try {
    const o = create('b1', { title: 'Evented' });
    await mustOk('update_objective', { id: o.id, detail: 'd' }, ctxOf('b1'));
    await mustOk('complete_objective', { id: o.id, evidence: 'e' }, ctxOf('b1'));
    objectivesTick();
    await mustOk('confirm_objective', { id: o.id, verified: true, note: 'n' }, ctxOf('b1'));
    const objEvents = events.filter((e) => e.type === 'objectives');
    assert.ok(objEvents.length >= 4, `expected at least 4 objectives events, got ${objEvents.length}`);
    assert.ok(events.every((e) => e.type === 'objectives' || e.type === 'inbox'), `unexpected event types: ${JSON.stringify([...new Set(events.map((e) => e.type))])}`);
  } finally {
    unsub();
  }
});
