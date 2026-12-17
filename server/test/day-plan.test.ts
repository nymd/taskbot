import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { createApp } from '../src/app.js';
import { saveDayPlan, getDayPlan, type NewItem } from '../src/day-plan.js';
import { toolMap, type ToolCtx } from '../src/agent/tools.js';
import { enqueue, setComposioToolsForTests, setModelCallForTests, isBotBusy } from '../src/agent/loop.js';
import { setPaused, setFullPause } from '../src/agent/origin.js';
import { initChannels } from '../src/channels.js';
import { briefingsTick } from '../src/briefings.js';
import { setBriefingSettings } from '../src/briefings.js';
import { readHeldForBot } from '../src/agent/held.js';
import { briefingsApi } from '../src/briefings.js';
import { Hono } from 'hono';
import { findConflicts, calendarTick, setFetchTimeoutMsForTests, type CalEvent } from '../src/calendar-watch.js';
import { setAccountsApiForTests, type AccountsApi } from '../src/composio.js';
import { setAppToolRunnerForTests } from '../src/meetings/google.js';
import { claimSlot } from '../src/p1-slots.js';
import { setSelfEnqueue } from '../src/agent/origin.js';

initChannels();

const app = createApp();
const briefingsApp = new Hono().route('/api/briefings', briefingsApi);

const AT = Date.parse('2026-03-02T10:00:00.000Z');
const MIN = 60_000;
const HOUR = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const msg = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

let seq = 0;
function seed(userId = `u_dp_${++seq}`): { userId: string; botId: string; cookie: string } {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  const botId = `${userId}_primary`;
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, 'B', 1, t, t);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
  return { userId, botId, cookie: `taskbot_session=tok_${userId}` };
}

const item = (over: Partial<NewItem> = {}): NewItem => ({
  kind: 'appointment',
  title: 'Standup',
  startAt: AT,
  endAt: AT + 15 * MIN,
  effortMin: 15,
  bucket: 'today',
  ref: 'event:cal1',
  reason: '',
  ...over,
});

const settled = async (botId: string) => {
  const deadline = Date.now() + 5000;
  while (isBotBusy(botId) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(!isBotBusy(botId), `${botId} is still busy`);
};

afterEach(() => {
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  setAppToolRunnerForTests(null);
  setAccountsApiForTests(null);
  setFetchTimeoutMsForTests(null);
  setSelfEnqueue(null);
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM held_turns').run();
  db.prepare('DELETE FROM day_plan_items').run();
  db.prepare('DELETE FROM day_plans').run();
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) {
    setPaused(u.id, false);
    setFullPause(u.id, false);
  }
});

// ---------- save / replace / merge ----------

test('save, replace and merge behave as specified', () => {
  const { userId } = seed('u_dp_sm');
  const date = '2026-03-02';
  const p1 = saveDayPlan(userId, date, [item({ ref: 'event:a' }), item({ ref: 'task:b', kind: 'task', title: 'Write report' })], 'replace');
  assert.equal(p1.items.length, 2);
  assert.equal(p1.rev, 1);
  const ids = p1.items.map((i) => i.id);

  // Merge appends and leaves the rest.
  const p2 = saveDayPlan(userId, date, [item({ ref: 'event:c', title: 'Review' })], 'merge');
  assert.equal(p2.rev, 2);
  assert.equal(p2.items.length, 3);
  for (const id of ids) assert.ok(p2.items.some((i) => i.id === id), 'the first two items keep their ids');
  assert.deepEqual(p2.items.map((i) => i.ref), ['event:a', 'task:b', 'event:c'], 'merge appends after the current maximum and keeps existing positions');

  // Replace removes the unlisted ones.
  const p3 = saveDayPlan(userId, date, [item({ ref: 'task:b', kind: 'task', title: 'Write report' })], 'replace');
  assert.equal(p3.items.length, 1);
  assert.equal(p3.rev, 3);
  assert.ok(p3.items[0].id, 'the kept item survives');
  assert.equal(getDayPlan(userId, '2026-03-03'), null);
});

test('a user_set item keeps its bucket and status through a replace', () => {
  const { userId } = seed('u_dp_us');
  const date = '2026-03-02';
  saveDayPlan(userId, date, [item({ ref: 'event:a', title: 'Standup' })], 'replace');
  const id = getDayPlan(userId, date)!.items[0].id;
  // The route sets user_set; simulate the PATCH write.
  db.prepare("UPDATE day_plan_items SET bucket='later', status='done', user_set=1 WHERE id=?").run(id);
  const p = saveDayPlan(userId, date, [item({ ref: 'event:a', title: 'Standup moved', bucket: 'move' })], 'replace');
  const kept = p.items[0];
  assert.equal(kept.id, id);
  assert.equal(kept.bucket, 'later', 'the user bucket survives');
  assert.equal(kept.status, 'done', 'the user status survives');
  assert.equal(kept.title, 'Standup moved', 'the refreshed content is kept');
});

// ---------- validation ----------

test('saveDayPlan validates every rule and writes nothing on failure', () => {
  const { userId } = seed('u_dp_val');
  const date = '2026-03-02';
  const ok = item();
  // date
  for (const d of ['2026-3-2', '2026-13-01', 'not-a-date', '2026-02-30', '']) {
    assert.throws(() => saveDayPlan(userId, d, [ok], 'replace'), /date/);
  }
  // count
  const many = Array.from({ length: 41 }, (_, i) => item({ ref: `event:e${i}` }));
  assert.throws(() => saveDayPlan(userId, date, many, 'replace'), /40/);
  // title
  assert.throws(() => saveDayPlan(userId, date, [item({ title: '' })], 'replace'), /title/);
  assert.throws(() => saveDayPlan(userId, date, [item({ title: 'x'.repeat(201) })], 'replace'), /title/);
  assert.throws(() => saveDayPlan(userId, date, [item({ title: 'a\nb' })], 'replace'), /title/);
  // ref: the shape, not any text
  assert.throws(() => saveDayPlan(userId, date, [item({ ref: '' })], 'replace'), /ref/);
  assert.throws(() => saveDayPlan(userId, date, [item({ ref: 'free text' })], 'replace'), /ref/);
  assert.throws(() => saveDayPlan(userId, date, [item({ ref: 'event:' })], 'replace'), /ref/);
  assert.throws(() => saveDayPlan(userId, date, [item({ ref: 'note:abc' })], 'replace'), /ref/);
  assert.throws(() => saveDayPlan(userId, date, [item({ ref: 'event:a b' })], 'replace'), /ref/);
  assert.throws(() => saveDayPlan(userId, date, [item({ ref: 'x'.repeat(201) })], 'replace'), /ref/);
  assert.throws(() => saveDayPlan(userId, date, [item({ ref: 'event:a' }), item({ ref: 'event:a', title: 'Two' })], 'replace'), /more than once/);
  // reason
  assert.throws(() => saveDayPlan(userId, date, [item({ reason: 'x'.repeat(301) })], 'replace'), /reason/);
  // effortMin
  assert.throws(() => saveDayPlan(userId, date, [item({ effortMin: -1 })], 'replace'), /effortMin/);
  assert.throws(() => saveDayPlan(userId, date, [item({ effortMin: 1441 })], 'replace'), /effortMin/);
  assert.throws(() => saveDayPlan(userId, date, [item({ effortMin: 1.5 })], 'replace'), /effortMin/);
  // kind / bucket
  assert.throws(() => saveDayPlan(userId, date, [item({ kind: 'errand' as any })], 'replace'), /kind/);
  assert.throws(() => saveDayPlan(userId, date, [item({ bucket: 'soon' as any })], 'replace'), /bucket/);
  assert.throws(() => saveDayPlan(userId, date, [ok], 'squash' as any), /mode/);
  // nothing was written by any failure above
  assert.equal(getDayPlan(userId, date), null);
  // every ref shape is accepted
  saveDayPlan(userId, date, [item({ ref: 'commitment:c1' }), item({ ref: 'focus:2026-11-03T14:00', kind: 'focus', startAt: null, endAt: null, effortMin: null })], 'replace');
  const after = getDayPlan(userId, date)!;
  assert.deepEqual(after.items.map((i) => i.ref), ['commitment:c1', 'focus:2026-11-03T14:00']);
});

// ---------- the tool ----------

const callTool = (userId: string, botId: string, args: any) =>
  toolMap.get('save_day_plan')!.impl(args, { userId, botId, depth: 0, origin: 'user', enqueueBotMessage: () => {} } as unknown as ToolCtx);

test('save_day_plan saves with local times and reports errors as output', async () => {
  const { userId, botId } = seed('u_dp_tool');
  setBriefingSettings(userId, { timezone: 'America/Vancouver' });
  const res = await callTool(userId, botId, {
    date: '2026-03-02',
    items: [{ kind: 'appointment', title: 'Standup', bucket: 'today', ref: 'event:cal1', start: '2026-03-02T09:00', end: '2026-03-02T09:15' }],
  });
  assert.match(String(res.output), /Saved the day plan for 2026-03-02/);
  const plan = getDayPlan(userId, '2026-03-02')!;
  assert.equal(plan.items[0].startAt, Date.parse('2026-03-02T17:00:00Z'), '09:00 Vancouver in March is 17:00 UTC');
  assert.equal(plan.items[0].status, 'open');
  const row = db.prepare('SELECT user_set FROM day_plan_items WHERE user_id=?').get(userId) as any;
  assert.equal(row.user_set, 0, 'tool items are not user_set');

  const badDate = await callTool(userId, botId, { date: 'yesterday', items: [] });
  assert.match(String(badDate.output), /date/);
  const badTime = await callTool(userId, botId, { date: '2026-03-02', items: [{ kind: 'task', title: 't', bucket: 'today', ref: 'task:1', start: 'noon' }] });
  assert.match(String(badTime.output), /start/);
  const badBucket = await callTool(userId, botId, { date: '2026-03-02', items: [{ kind: 'task', title: 't', bucket: 'soon', ref: 'task:1' }] });
  assert.match(String(badBucket.output), /bucket/);
  const badRef = await callTool(userId, botId, { date: '2026-03-02', items: [{ kind: 'task', title: 't', bucket: 'today', ref: 'free text' }] });
  assert.match(String(badRef.output), /ref/);
});

test('save_day_plan is refused from a channel thread', async () => {
  const { userId } = seed('u_dp_ch');
  const t = now();
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,label,hidden,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run('b_dp_ch', userId, 'Channel', 'Channel', 1, t, t);
  const res = await callTool(userId, 'b_dp_ch', { date: '2026-03-02', items: [] });
  assert.match(String(res.output), /channel/i);
  assert.equal(getDayPlan(userId, '2026-03-02'), null);
});

// ---------- routes ----------

test('routes: auth, get, patch, not-found and cross-site', async () => {
  const { userId, cookie } = seed('u_dp_routes');
  const date = '2026-03-02';
  saveDayPlan(userId, date, [item({ ref: 'event:a' })], 'replace');
  const id = getDayPlan(userId, date)!.items[0].id;

  const anon = await app.request('/api/day-plan', { method: 'GET' });
  assert.equal(anon.status, 401);

  const get = await app.request(`/api/day-plan?date=${date}`, { headers: { cookie } });
  assert.equal(get.status, 200);
  const body: any = await get.json();
  assert.equal(body.plan.date, date);
  assert.equal(body.plan.items.length, 1);

  // Another user's item: 404.
  const other = seed('u_dp_routes2');
  const stolen = await app.request(`/api/day-plan/items/${id}`, { method: 'PATCH', headers: { cookie: other.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ bucket: 'move' }) });
  assert.equal(stolen.status, 404);

  const patch = await app.request(`/api/day-plan/items/${id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ bucket: 'move' }) });
  assert.equal(patch.status, 200);
  const patched: any = await patch.json();
  assert.equal(patched.plan.items[0].bucket, 'move');
  const rev = (db.prepare('SELECT rev FROM day_plans WHERE user_id=? AND date=?').get(userId, date) as any).rev;
  assert.equal(rev, 2, 'the patch bumps rev');
  assert.equal((db.prepare('SELECT user_set FROM day_plan_items WHERE id=?').get(id) as any).user_set, 1);

  const badBucket = await app.request(`/api/day-plan/items/${id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ bucket: 'nope' }) });
  assert.equal(badBucket.status, 400);
  const badStatus = await app.request(`/api/day-plan/items/${id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'maybe' }) });
  assert.equal(badStatus.status, 400);

  // Cookie POST/PATCH cross-site and foreign Origin are refused; device bearers pass.
  const xsrf = await app.request(`/api/day-plan/items/${id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, body: JSON.stringify({ bucket: 'later' }) });
  assert.equal(xsrf.status, 403);
  const foreign = await app.request(`/api/day-plan/items/${id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ bucket: 'later' }) });
  assert.equal(foreign.status, 403);
  const own = await app.request(`/api/day-plan/items/${id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json', origin: env.appUrl }, body: JSON.stringify({ bucket: 'focus' }) });
  assert.equal(own.status, 200);
});

test('routes: refresh enqueues a deferred turn without the item title and pauses 409', async () => {
  const { userId, botId, cookie } = seed('u_dp_refresh');
  const date = '2026-03-02';
  saveDayPlan(userId, date, [item({ ref: 'event:a', title: 'Standup' })], 'replace');
  const seen: string[] = [];
  setModelCallForTests(async (_ctx, _tools, _system, _signal, _nudge, prepared) => {
    seen.push(JSON.stringify(prepared?.input ?? []));
    return { output: [msg('ok')] };
  });
  const res = await app.request('/api/day-plan/refresh', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ date }) });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  await settled(botId);
  assert.equal(seen.length, 1, 'the refresh turn ran');
  assert.ok(seen[0].includes(date), 'the turn names the date');
  assert.ok(seen[0].includes('save_day_plan'));
  assert.ok(!seen[0].includes('Standup'), 'the turn does not contain the item title');

  // A parked approval: the refresh turn is held, the approval stays pending.
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run(botId, JSON.stringify({ id: 'batch1' }));
  const res2 = await app.request('/api/day-plan/refresh', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ date }) });
  assert.equal(res2.status, 200);
  await settled(botId);
  assert.ok(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId), 'the approval is still pending');
  const held = readHeldForBot(botId);
  assert.ok(held.some((h) => h.reason === 'approval' && h.trigger.type === 'system'), 'the refresh turn waits as a hold');
  assert.equal(seen.length, 1, 'the deferred turn did not run');
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);

  // Fully paused: 409.
  setFullPause(userId, true);
  const paused = await app.request('/api/day-plan/refresh', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(paused.status, 409);
  assert.deepEqual(await paused.json(), { error: 'Taskbot is paused.' });
  const pausedPatch = await app.request(`/api/day-plan/items/none`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ bucket: 'later' }) });
  assert.equal(pausedPatch.status, 409);
  setFullPause(userId, false);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
  db.prepare('DELETE FROM held_turns WHERE bot_id=?').run(botId);
});

test('routes: refresh without a primary bot is 409', async () => {
  const userId = 'u_dp_noprimary';
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  const res = await app.request('/api/day-plan/refresh', { method: 'POST', headers: { cookie: `taskbot_session=tok_${userId}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 409);
});

test('routes: move only for appointments with a start time, and the turn carries no title', async () => {
  const { userId, botId, cookie } = seed('u_dp_move');
  const date = '2026-03-02';
  saveDayPlan(
    userId,
    date,
    [item({ ref: 'event:a', title: 'Secret title' }), item({ kind: 'task', ref: 'task:b', title: 'Report', startAt: AT })],
    'replace',
  );
  const items = getDayPlan(userId, date)!.items;
  const appt = items.find((i) => i.kind === 'appointment')!;
  const task = items.find((i) => i.kind === 'task')!;

  const moveAppt = app.request(`/api/day-plan/items/${appt.id}/move`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ when: 'later in the afternoon' }) });
  const moveTask = app.request(`/api/day-plan/items/${task.id}/move`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ when: 'tomorrow' }) });
  const [, taskRes] = await Promise.all([moveAppt, moveTask]);
  assert.equal(taskRes.status, 400);
  assert.equal((await moveAppt).status, 200);
  await settled(botId);
  const whenRes = await app.request(`/api/day-plan/items/${appt.id}/move`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ when: '' }) });
  assert.equal(whenRes.status, 400);
});

test('the move turn names the ref and start time, quotes the user text and allows the calendar update', async () => {
  const { userId, botId, cookie } = seed('u_dp_movetext');
  const date = '2026-03-02';
  saveDayPlan(userId, date, [item({ ref: 'event:calX', title: 'Top secret sync' })], 'replace');
  const id = getDayPlan(userId, date)!.items[0].id;
  const seen: string[] = [];
  setModelCallForTests(async (_ctx, _tools, _system, _signal, _nudge, prepared) => {
    seen.push(JSON.stringify(prepared?.input ?? []));
    return { output: [msg('ok')] };
  });
  const res = await app.request(`/api/day-plan/items/${id}/move`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ when: 'two hours later' }) });
  assert.equal(res.status, 200);
  await settled(botId);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].includes('event:calX'), 'the turn gives the ref');
  assert.ok(seen[0].includes(iso(AT)), 'the turn gives the start time');
  assert.ok(seen[0].includes('\\"two hours later\\"'), 'the user text is quoted');
  assert.ok(seen[0].includes('approval card'), 'the turn allows the calendar update so its approval card appears');
  assert.ok(!seen[0].includes('Top secret sync'), 'the turn does not contain the title');
});

// ---------- wake texts ----------

test('the morning briefing text mentions save_day_plan; evening does not', () => {
  let wakes: string[] = [];
  setSelfEnqueue((botId, text) => { wakes.push(text); return true; });
  const { userId } = seed('u_dp_brief');
  setBriefingSettings(userId, { morningEnabled: true, morningTime: '07:30', eveningEnabled: true, eveningTime: '18:00', timezone: 'UTC' });
  db.prepare('UPDATE bots SET is_primary=1 WHERE user_id=?').run(userId);
  briefingsTick(Date.parse('2026-03-02T07:35:00.000Z'));
  briefingsTick(Date.parse('2026-03-02T18:05:00.000Z'));
  assert.equal(wakes.length, 2, 'the morning and evening briefings both fired');
  const morning = wakes.find((w) => w.startsWith('[briefing: morning'))!;
  assert.ok(morning.includes('save_day_plan'), 'morning mentions save_day_plan');
  assert.ok(morning.includes('replace'));
  const evening = wakes.find((w) => w.startsWith('[briefing: evening'))!;
  assert.ok(!evening.includes('save_day_plan'), 'evening does not');
});

test('the conflict text mentions save_day_plan merge and the local dates', async () => {
  let wakes: string[] = [];
  setSelfEnqueue((botId, text) => { wakes.push(text); return true; });
  const { userId } = seed('u_dp_conflict');
  setBriefingSettings(userId, { conflictsEnabled: true, timezone: 'UTC' });
  const accounts: AccountsApi = {
    async list() { return [{ id: 'a1', alias: 'main', status: 'ACTIVE', toolkit: { slug: 'googlecalendar' } }]; },
    async authorize() { throw new Error('unused'); },
    async setAlias() {},
    async remove() {},
    async refresh() { return { redirectUrl: '' }; },
  };
  setAccountsApiForTests(accounts);
  const evs: any[] = [
    { id: 'w1', iCalUID: 'w1', start: { dateTime: iso(AT + HOUR) }, end: { dateTime: iso(AT + 2 * HOUR) } },
    { id: 'w2', iCalUID: 'w2', start: { dateTime: iso(AT + HOUR + 30 * MIN) }, end: { dateTime: iso(AT + 2 * HOUR + 30 * MIN) } },
  ];
  setAppToolRunnerForTests(async (_u, _slug, _args, _acc) => ({ items: evs }));
  await calendarTick(AT);
  assert.equal(wakes.length, 1);
  const text = wakes[0];
  assert.ok(text.includes('save_day_plan'), 'the conflict text mentions save_day_plan');
  assert.ok(text.includes('merge'));
  assert.ok(text.includes('"move"') || text.includes('move'), 'the moved event gets bucket move');
  assert.ok(/2026-03-02/.test(text), 'the local date is named');
  assert.ok(text.includes('read-only') || text.includes('Change nothing'), 'safety sentences stay');
});