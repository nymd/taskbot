import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { taskDraftsApi, recoverTaskDrafts, setSendDeadlineForTests, setSendInFlightCeilingForTests } from '../src/task-drafts.js';
import { api } from '../src/routes.js';
import type { AuthVars } from '../src/lib/auth.js';
import { createTask, ensureTaskThread } from '../src/task-threads.js';
import { toolMap, policyFor, type ToolCtx } from '../src/agent/tools.js';
import { setAccountsApiForTests, setComposioExecuteForTests } from '../src/composio.js';
import { listRows } from '../src/store.js';
import { setComposioToolsForTests, setModelCallForTests, enqueue, isBotBusy } from '../src/agent/loop.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);
setContextTokensForTests(null);

const USER = 'u_td_a';
const OTHER = 'u_td_b';
const T0 = now();
db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(USER, 'a@example.test', 'A', T0);
db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(OTHER, 'b@example.test', 'B', T0);
for (const u of [USER, OTHER]) {
  db.prepare('INSERT OR IGNORE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${u}`, u, T0, T0 + 30 * 86_400_000);
}

const cookie = (u: string) => `grokbot_session=tok_${u}`;
const req = (method: string, path: string, u = USER, headers: Record<string, string> = {}, body?: unknown) =>
  taskDraftsApi.request(path, { method, headers: { cookie: cookie(u), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) , ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

const json = async (res: Response) => (await res.json()) as any;

/** The task a draft belongs to, with its thread bot already created. */
function mkTask(title: string): string {
  const r = createTask(USER, title);
  assert.ok(r.ok);
  ensureTaskThread(r.task.id);
  return r.task.id;
}

const threadBotOf = (taskId: string) => (db.prepare('SELECT thread_bot_id FROM tasks WHERE id=?').get(taskId) as any).thread_bot_id as string;

const toolCtx = (botId: string, u = USER): ToolCtx =>
  ({ userId: u, botId, depth: 0, origin: 'user', enqueueBotMessage: () => {} }) as unknown as ToolCtx;

const propose = (taskId: string, args: any, u = USER) => toolMap.get('propose_email_draft')!.impl(args, toolCtx(threadBotOf(taskId), u));

const draftsOf = async (taskId: string, u = USER): Promise<any[]> => {
  const res = await req('GET', `/tasks/${taskId}/drafts`, u);
  if (res.status !== 200) throw new Error(`GET /tasks/${taskId}/drafts -> ${res.status} ${await res.text()}`);
  return (await res.json()).drafts;
};
const draftRow = (id: string) => db.prepare('SELECT * FROM task_drafts WHERE id=?').get(id) as any;

const gmail = (id: string, alias: string | null) => ({ id, toolkit: { slug: 'gmail' }, status: 'ACTIVE', ...(alias ? { alias } : {}) });
const sentResponse = () => ({ data: { results: [{ response: { successful: true, messageId: 'm1' } }] }, resultType: 'completed' });

/** Every Composio execute this process made; the send seam is on the real execute path. */
let executes: { userId: string; name: string; args: any }[] = [];
let nextResponse: () => any = sentResponse;
setComposioExecuteForTests(async (userId, name, args) => {
  executes.push({ userId, name, args });
  return nextResponse();
});

const accounts = (items: any[]) => setAccountsApiForTests({ list: async () => items, authorize: (async () => { throw new Error('no'); }) as any, setAlias: async () => {}, remove: async () => {}, refresh: async () => {} });

beforeEach(() => {
  db.prepare("INSERT OR IGNORE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,'Primary',1,?,?)").run('b_td_primary', USER, T0, T0);
  db.prepare("INSERT OR IGNORE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,'Primary',1,?,?)").run('b_td_primary_other', OTHER, T0, T0);
  executes = [];
  nextResponse = sentResponse;
  accounts([gmail('acct_work', 'work')]);
});

afterEach(async () => {
  setSendDeadlineForTests(null);
  setSendInFlightCeilingForTests(null);
  setModelCallForTests(null);
  db.prepare("DELETE FROM task_drafts WHERE user_id IN ('u_td_a','u_td_b')").run();
  db.prepare("DELETE FROM tasks WHERE bot_id IN ('b_td_primary','b_td_primary_other')").run();
  db.prepare('DELETE FROM bots WHERE id LIKE ?').run('b_td_%');
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) {
    while (isBotBusy(b.id)) await new Promise((r) => setTimeout(r, 5));
  }
  db.prepare('DELETE FROM approvals WHERE bot_id LIKE ?').run('b_td_%');
});

// ---------- the tool ----------

test('propose_email_draft is registered and only works while working on a task', async () => {
  assert.ok(toolMap.has('propose_email_draft'));
  const d = toolMap.get('propose_email_draft')!.description;
  assert.ok(d.includes('review') && d.includes('send themselves'), d);
  assert.ok(d.includes('attachment'), d);
  const taskId = mkTask('drafts tool scope');
  db.prepare('DELETE FROM bots WHERE id=?').run(threadBotOf(taskId));
  db.prepare('UPDATE tasks SET thread_bot_id=NULL WHERE id=?').run(taskId);
  const plain = await toolMap.get('propose_email_draft')!.impl({ to: ['a@b.test'], subject: 's', body: 'b' }, toolCtx('b_td_primary'));
  assert.equal(plain.output, 'Only available while working on a task.');
  assert.equal((await draftsOf(taskId)).length, 0);
});

test('proposing from the thread creates one draft with the owner-visible shape', async () => {
  const taskId = mkTask('propose shape');
  const r = await propose(taskId, { to: ['Boss <boss@x.test>'], cc: ['cc@x.test'], subject: 'Status', body: 'All good.' });
  const o = JSON.parse(String(r.output));
  assert.equal(o.ok, true);
  assert.equal(o.status, 'draft');
  const [d] = await draftsOf(taskId);
  assert.deepEqual(
    { id: d.id, taskId: d.taskId, account: d.account, accountId: d.accountId, from: d.from, to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, body: d.body, threadId: d.threadId, rev: d.rev, status: d.status, error: d.error },
    { id: o.id, taskId, account: null, accountId: 'acct_work', from: 'work', to: ['boss@x.test'], cc: ['cc@x.test'], bcc: [], subject: 'Status', body: 'All good.', threadId: null, rev: 1, status: 'draft', error: null },
  );
  assert.equal(typeof d.updatedAt, 'number');
  assert.equal(executes.length, 0, 'proposing calls no provider');
});

test('proposing twice upserts the same draft and bumps its rev', async () => {
  const taskId = mkTask('upsert');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 'one', body: 'x' })).output));
  const second = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 'two', body: 'y' })).output));
  assert.equal(second.id, first.id);
  assert.equal(second.rev, 2);
  const [d] = await draftsOf(taskId);
  assert.equal(d.subject, 'two');
  assert.equal(d.body, 'y');
});

test('proposing refuses while the draft is sending or unknown', async () => {
  const taskId = mkTask('busy refuse');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  for (const status of ['sending', 'unknown'] as const) {
    db.prepare('UPDATE task_drafts SET status=? WHERE id=?').run(status, first.id);
    const r = await propose(taskId, { to: ['a@b.test'], subject: 'other', body: 'b' });
    assert.ok(String(r.output).includes('awaiting confirmation'), `${status}: ${r.output}`);
    assert.equal(draftRow(first.id).subject, 's', 'the row is untouched');
  }
});

test('control characters are refused even inside a display name', async () => {
  const taskId = mkTask('ctrl');
  const r = await propose(taskId, { to: ['Bob\nEvil <x@y.test>'], subject: 's', body: 'b' });
  assert.ok(String(r.output).includes('control characters'), String(r.output));
  assert.equal((await draftsOf(taskId)).length, 0);
  const r2 = await propose(taskId, { to: ['a@b.test'], subject: 's\u0000', body: 'b' });
  assert.ok(String(r2.output).includes('control characters'));
  for (const bad of ['', ' ', ' ']) {
    assert.ok(String((await propose(taskId, { to: ['Bob' + bad + 'Evil <x@y.test>'], subject: 's', body: 'b' })).output).includes('control characters'), 'recipient ' + bad.charCodeAt(0));
    assert.ok(String((await propose(taskId, { to: ['a@b.test'], subject: 's' + bad, body: 'b' })).output).includes('control characters'), 'subject ' + bad.charCodeAt(0));
  }
});

test('account resolution: one account is used, several need a selector, a selector matches by id or label', async () => {
  accounts([gmail('acct_one', 'one'), gmail('acct_two', 'two')]);
  const taskId = mkTask('accounts');
  const none = await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' });
  assert.ok(String(none.output).includes('one, two'), String(none.output));
  assert.ok(String(none.output).includes('account'), String(none.output));
  assert.equal((await draftsOf(taskId)).length, 0, 'no unresolved draft is stored');
  const byLabel = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b', account: 'TWO' })).output));
  assert.equal(byLabel.ok, true);
  const d = (await draftsOf(taskId))[0];
  assert.equal(d.accountId, 'acct_two');
  assert.equal(d.from, 'two');
  assert.equal(d.account, 'TWO', 'the selector the agent named is what is stored');
  const byId = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b', account: 'acct_one' })).output));
  assert.equal(byId.id, byLabel.id);
  assert.equal((await draftsOf(taskId))[0].from, 'one');
});

test('a named account that does not resolve is refused with the available labels', async () => {
  accounts([gmail('acct_one', 'one'), gmail('acct_two', 'two')]);
  const taskId = mkTask('bad selector');
  const bad = await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b', account: 'three' });
  assert.ok(String(bad.output).includes('does not match'), String(bad.output));
  assert.ok(String(bad.output).includes('one, two'), String(bad.output));
  assert.equal((await draftsOf(taskId)).length, 0);
});

test('the refusal lists values pickAccount accepts: each listed value resolves when passed back', async () => {
  accounts([
    { id: 'acct_a', toolkit: { slug: 'gmail' }, status: 'ACTIVE', alias: 'alpha', state: { val: { displayName: 'a@x.test' } } },
    { id: 'acct_b', toolkit: { slug: 'gmail' }, status: 'ACTIVE', alias: 'beta', state: { val: { displayName: 'b@x.test' } } },
  ]);
  const taskId = mkTask('listed values');
  const none = await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' });
  const out = String(none.output);
  const listed = out.slice(out.indexOf('Connected accounts: ') + 'Connected accounts: '.length).split('. Pass one')[0].split(', ');
  assert.deepEqual(listed, ['alpha', 'beta'], out);
  let firstId: string | undefined;
  for (const value of listed) {
    const r = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b', account: value })).output));
    assert.equal(r.ok, true, `${value}: ${r.output}`);
    firstId ??= r.id;
    assert.equal(r.id, firstId, `${value}: same draft`);
  }
  const [d] = await draftsOf(taskId);
  assert.equal(d.accountId, 'acct_b');
  assert.equal(d.from, 'beta <b@x.test>');
});

test('an account-list outage is a friendly answer, not a tool error', async () => {
  setAccountsApiForTests({ list: async () => { throw new Error('Composio /connected_accounts: 503'); }, authorize: (async () => { throw new Error('no'); }) as any, setAlias: async () => {}, remove: async () => {}, refresh: async () => {} });
  const taskId = mkTask('outage');
  const r = await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' });
  assert.equal(r.output, 'Could not check the connected Gmail accounts right now. Try again in a minute.');
  assert.equal(r.summary, 'Nothing proposed');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM task_drafts WHERE task_id=?').get(taskId) as any).n, 0);
});

test('from falls back to displayName then id when there is no alias', async () => {
  accounts([{ id: 'acct_display', toolkit: { slug: 'gmail' }, status: 'ACTIVE', state: { val: { displayName: 'Display Name' } } }]);
  const taskId = mkTask('display name');
  await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' });
  assert.equal((await draftsOf(taskId))[0].from, 'Display Name');
});

test('from pairs the alias with the account address, or is the address alone, or stays the label without one', async () => {
  accounts([{ id: 'acct_lab', toolkit: { slug: 'gmail' }, status: 'ACTIVE', alias: 'personal', state: { val: { displayName: 'me@gmail.test' } } }]);
  const labelled = mkTask('from alias and address');
  await propose(labelled, { to: ['a@b.test'], subject: 's', body: 'b' });
  assert.equal((await draftsOf(labelled))[0].from, 'personal <me@gmail.test>');

  accounts([{ id: 'acct_addr', toolkit: { slug: 'gmail' }, status: 'ACTIVE', state: { val: { displayName: 'solo@gmail.test' } } }]);
  const bare = mkTask('from address alone');
  await propose(bare, { to: ['a@b.test'], subject: 's', body: 'b' });
  assert.equal((await draftsOf(bare))[0].from, 'solo@gmail.test');

  accounts([gmail('acct_plain', 'plain')]);
  const plain = mkTask('from label without address');
  await propose(plain, { to: ['a@b.test'], subject: 's', body: 'b' });
  assert.equal((await draftsOf(plain))[0].from, 'plain');
});

test('a displayName that is not an address stays the label, not "alias <Name>"', async () => {
  accounts([{ id: 'acct_name', toolkit: { slug: 'gmail' }, status: 'ACTIVE', alias: 'personal', state: { val: { displayName: 'Alex Firmani' } } }]);
  const taskId = mkTask('name not address');
  await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' });
  assert.equal((await draftsOf(taskId))[0].from, 'personal');
});

test('the tool is never created by a self-origin call', async () => {
  const taskId = mkTask('self origin');
  const bot = threadBotOf(taskId);
  assert.notEqual(policyFor(USER, 'propose_email_draft', {}, { origin: 'user' }).decision, 'ask', 'a user turn may call it without asking');
  assert.equal(policyFor(USER, 'propose_email_draft', {}, { origin: 'self', botId: bot }).decision, 'block', 'a self turn on the hidden thread bot is blocked');
  assert.equal((await draftsOf(taskId)).length, 0, 'no self turn has produced a draft');
});

// ---------- routes ----------

test('the task-drafts router puts auth only on its own paths, not on later /api routes', async () => {
  const app = new Hono<AuthVars>();
  app.route('/api', taskDraftsApi);
  app.route('/api', api);
  const me = await app.request('/api/auth/me');
  assert.equal(me.status, 200, 'a later /api route is not behind the drafts auth');
  assert.equal((await me.json()).user, null);
  const drafts = await app.request('/api/tasks/x/drafts');
  assert.equal(drafts.status, 401, 'this module\'s own path still requires a session');
});

test('the drafts list is owner-scoped', async () => {
  const taskId = mkTask('list scope');
  await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' });
  assert.equal((await draftsOf(taskId)).length, 1);
  assert.equal((await req('GET', `/tasks/${taskId}/drafts`, OTHER)).status, 404, "another user's task is 404");
});

test('PATCH edits with the current rev, rejects a stale rev and cross-site requests', async () => {
  const taskId = mkTask('patch');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  const res = await req('PATCH', `/task-drafts/${first.id}`, USER, {}, { rev: 1, subject: 'edited', body: 'new body', to: ['Other <o@x.test>'] });
  assert.equal(res.status, 200);
  const d = await json(res);
  assert.equal(d.draft.rev, 2);
  assert.equal(d.draft.subject, 'edited');
  assert.deepEqual(d.draft.to, ['o@x.test']);
  const stale = await req('PATCH', `/task-drafts/${first.id}`, USER, {}, { rev: 1, subject: 'x' });
  assert.equal(stale.status, 409);
  const cross = await req('PATCH', `/task-drafts/${first.id}`, USER, { 'sec-fetch-site': 'cross-site' }, { rev: 2, subject: 'x' });
  assert.equal(cross.status, 403);
  assert.equal((await req('PATCH', `/task-drafts/${first.id}`, USER, { 'sec-fetch-site': 'same-origin' }, { rev: 2, subject: 'y' })).status, 200);
  assert.equal((await req('PATCH', `/task-drafts/${first.id}`, USER, { 'sec-fetch-site': 'none' }, { rev: 3, subject: 'z' })).status, 200);
  const bad = await req('PATCH', `/task-drafts/${first.id}`, USER, {}, { rev: 4, subject: 'ok', to: ['Bob\nEvil <x@y.test>'] });
  assert.equal(bad.status, 400);
  const missing = await req('PATCH', `/task-drafts/${first.id}`, OTHER, {}, { rev: 5 });
  assert.equal(missing.status, 404);
});

test('PATCH accepts an account that resolves to a connected Gmail account, 400 otherwise', async () => {
  accounts([gmail('acct_one', 'one'), gmail('acct_two', 'two')]);
  const taskId = mkTask('patch account');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b', account: 'one' })).output));
  const bad = await req('PATCH', `/task-drafts/${first.id}`, USER, {}, { rev: 1, account: 'three' });
  assert.equal(bad.status, 400);
  assert.equal(draftRow(first.id).account, 'one', 'a rejected account does not touch the row');
  const ok = await req('PATCH', `/task-drafts/${first.id}`, USER, {}, { rev: 1, account: 'two' });
  assert.equal(ok.status, 200);
  const d = await json(ok);
  assert.equal(d.draft.account, 'two');
  assert.equal(d.draft.accountId, 'acct_two');
  assert.equal(d.draft.from, 'two');
  assert.equal(draftRow(first.id).account, 'two');
});

test('two concurrent PATCHes of the same rev: one wins, the loser gets 409', async () => {
  const taskId = mkTask('patch race');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  const [a, b] = await Promise.all([
    req('PATCH', `/task-drafts/${first.id}`, USER, {}, { rev: 1, subject: 'x' }),
    req('PATCH', `/task-drafts/${first.id}`, USER, {}, { rev: 1, subject: 'y' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(draftRow(first.id).rev, 2);
});

test('a draft of another user is 404 on every mutating route', async () => {
  const taskId = mkTask('foreign');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  assert.equal((await req('PATCH', `/task-drafts/${first.id}`, OTHER, {}, { rev: 1 })).status, 404);
  assert.equal((await req('POST', `/task-drafts/${first.id}/send`, OTHER, {}, { rev: 1, attempt: 0 })).status, 404);
  assert.equal((await req('POST', `/task-drafts/${first.id}/discard`, OTHER, {}, { rev: 1 })).status, 404);
});

// ---------- send ----------

test('send runs the one execute call with the resolved account and no signature, and marks the draft sent', async () => {
  const taskId = mkTask('send happy');
  const first = JSON.parse(String((await propose(taskId, { to: ['Boss <boss@x.test>', 'cc2@x.test'], cc: ['cc@x.test'], subject: 'Status', body: 'All good.' })).output));
  const res = await req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', attempt: 0 });
  assert.equal(res.status, 200);
  const d = await json(res);
  assert.equal(d.draft.status, 'sent');
  assert.equal(executes.length, 1);
  assert.equal(executes[0].name, 'COMPOSIO_MULTI_EXECUTE_TOOL');
  const tool = executes[0].args.tools[0];
  assert.equal(tool.tool_slug, 'GMAIL_SEND_EMAIL');
  assert.equal(tool.account, 'acct_work');
  assert.equal(tool.arguments.recipient_email, 'boss@x.test');
  assert.deepEqual(tool.arguments.extra_recipients, ['cc2@x.test']);
  assert.deepEqual(tool.arguments.cc, ['cc@x.test']);
  assert.equal(tool.arguments.subject, 'Status');
  assert.equal(tool.arguments.include_signature, false);
  assert.equal(tool.arguments.is_html, false);
  assert.equal(draftRow(first.id).thread_id, null, 'the reply tool is never used');
});

test('two concurrent sends of the same rev execute exactly once', async () => {
  const taskId = mkTask('concurrent');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  const [a, b] = await Promise.all([
    req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', attempt: 0 }),
    req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', attempt: 0 }),
  ]);
  assert.equal(a.status, 200);
  assert.ok(b.status === 409 || (await json(b)).draft.status === 'sent', `second send: ${b.status}`);
  assert.equal(executes.length, 1);
  assert.equal(draftRow(first.id).status, 'sent');
});

test('no second execute while the first is in flight, and a late success is recorded', async () => {
  setSendDeadlineForTests(60);
  const taskId = mkTask('attempt');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  const answers: ((r: any) => void)[] = [];
  nextResponse = () => new Promise((resolve) => { answers.push(resolve); });

  // attempt 1: the deadline turns the row unknown before any answer arrives
  const send1 = req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', attempt: 0 });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(draftRow(first.id).status, 'unknown');
  assert.equal(draftRow(first.id).attempt, 1);

  // "I checked, send it" while the first call is still running: 409, no second execute
  const blocked = await req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', checkedSent: true, attempt: 1 });
  assert.equal(blocked.status, 409);
  assert.equal((await json(blocked)).error, 'the first send is still in progress');
  const blockedPlain = await req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', attempt: 1 });
  assert.equal(blockedPlain.status, 409);
  assert.equal(executes.length, 1, 'no second execute call');
  assert.equal(draftRow(first.id).attempt, 1, 'the row is untouched');

  // the first call succeeds late over the unknown: it is recorded, not discarded
  answers[0](sentResponse());
  const r1 = await send1;
  assert.equal(r1.status, 200);
  assert.equal((await json(r1)).draft.status, 'sent');
  assert.equal(draftRow(first.id).status, 'sent');
});

test('once the in-flight call has returned (an empty set, as after a restart) an unknown draft can still be sent with checkedSent', async () => {
  setSendDeadlineForTests(30);
  const taskId = mkTask('restart');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  let release!: (r: any) => void;
  nextResponse = () => new Promise((resolve) => { release = resolve; });
  const inflight = req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', attempt: 0 });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(draftRow(first.id).status, 'unknown');
  // the late answer is itself unknown: the row stays unknown and the set is empty again
  release({ data: {}, resultType: 'completed' });
  await inflight;
  assert.equal(draftRow(first.id).status, 'unknown');
  nextResponse = sentResponse;
  const again = await req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', checkedSent: true, attempt: 1 });
  assert.equal(again.status, 200);
  assert.equal((await json(again)).draft.status, 'sent');
  assert.equal(executes.length, 2);
});

test('a stale attempt is refused: a tab that loaded before another tab attempted cannot send again', async () => {
  const taskId = mkTask('two tabs');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  // attempt 1 has already run and ended unknown
  db.prepare("UPDATE task_drafts SET status='unknown', attempt=1 WHERE id=?").run(first.id);

  // tab A loads the card and sees attempt 1
  const [d] = await draftsOf(taskId);
  assert.equal(d.attempt, 1);
  const tabA = { rev: d.rev, accountId: d.accountId, checkedSent: true, attempt: d.attempt };

  // tab B sends the same row: attempt 2 runs and ends unknown again
  nextResponse = () => ({ data: {}, resultType: 'completed' });
  const s = await req('POST', `/task-drafts/${first.id}/send`, USER, {}, tabA);
  assert.equal(s.status, 200);
  assert.equal((await json(s)).draft.status, 'unknown');
  assert.equal(draftRow(first.id).attempt, 2);
  assert.equal(executes.length, 1, 'the tab-B send is the one execute');

  // tab A posts what it loaded: its attempt is stale, so 409 and no further execute
  const stale = await req('POST', `/task-drafts/${first.id}/send`, USER, {}, tabA);
  assert.equal(stale.status, 409);
  assert.equal(executes.length, 1, 'the stale request did not execute again');
  assert.equal(draftRow(first.id).attempt, 2, 'the row is untouched');
});

test('send validates: stale rev, mismatched account, missing from, empty to', async () => {
  const taskId = mkTask('send validation');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  assert.equal((await req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 2, accountId: 'acct_work', attempt: 0 })).status, 409);
  assert.equal((await req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_other', attempt: 0 })).status, 409);
  assert.equal(draftRow(first.id).status, 'draft', 'a rejected send does not touch the row');

  accounts([]);
  db.prepare('DELETE FROM task_drafts').run();
  db.prepare("DELETE FROM tasks WHERE bot_id IN ('b_td_primary','b_td_primary_other')").run();
  const t2 = mkTask('send no account');
  const f2 = JSON.parse(String((await propose(t2, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  const noFrom = await req('POST', `/task-drafts/${f2.id}/send`, USER, {}, { rev: 1, accountId: null, attempt: 0 });
  assert.equal(noFrom.status, 400);
});

test('provider failure marks failed only on a structured 4xx, everything else is unknown', async () => {
  for (const [name, response, expect, error] of [
    ['failed-4xx', { data: { results: [{ response: { successful: false, error: { status_code: 400, message: 'mailbox locked' } } }] }, resultType: 'completed' }, 'failed', 'mailbox locked'],
    ['unknown-socket-hangup', { data: { results: [{ response: { successful: false, error: 'socket hang up' } }] }, resultType: 'completed' }, 'unknown', null],
    ['unknown-bad-gateway', { data: { results: [{ response: { successful: false, error: 'Bad Gateway' } }] }, resultType: 'completed' }, 'unknown', null],
    ['unknown-503', { data: { results: [{ response: { successful: false, error: { status_code: 503 } } }] }, resultType: 'completed' }, 'unknown', null],
    ['unknown-fetch-failed', { data: { results: [{ response: { successful: false, error: 'fetch failed' } }] }, resultType: 'completed' }, 'unknown', null],
    ['unknown-408', { data: { results: [{ response: { successful: false, error: { status_code: 408 } } }] }, resultType: 'completed' }, 'unknown', null],
    ['unknown-429', { data: { results: [{ response: { successful: false, error: { status_code: 429 } } }] }, resultType: 'completed' }, 'unknown', null],
    ['unknown-throw', 'throw', 'unknown', null],
    ['unknown-missing', { data: {}, resultType: 'completed' }, 'unknown', null],
    ['unknown-empty', { data: { results: [] }, resultType: 'completed' }, 'unknown', null],
    ['unknown-top-error', { error: { code: 429 } }, 'unknown', null],
  ] as const) {
    executes.length = 0;
    db.prepare('DELETE FROM task_drafts').run();
    const taskId = mkTask(`send classification ${name}`);
    const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
    nextResponse = response === 'throw' ? (() => { throw new Error('connection reset'); }) : () => response as any;
    const res = await req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', attempt: 0 });
    assert.equal(res.status, 200, name);
    const d = (await json(res)).draft;
    assert.equal(d.status, expect, name);
    if (expect === 'failed') assert.equal(d.error, error, name);
    assert.equal(executes.length, 1, name);
  }
});

test('an unknown draft needs checkedSent before it can be sent again', async () => {
  const taskId = mkTask('checked sent');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  db.prepare("UPDATE task_drafts SET status='unknown' WHERE id=?").run(first.id);
  assert.equal((await req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', attempt: 0 })).status, 409);
  assert.equal(executes.length, 0);
  const res = await req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', attempt: 0, checkedSent: true });
  assert.equal(res.status, 200);
  assert.equal((await json(res)).draft.status, 'sent');
  assert.equal(executes.length, 1);
});

test('the send deadline marks the row unknown, and a late success still marks it sent', async () => {
  setSendDeadlineForTests(30);
  const taskId = mkTask('deadline');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  let release!: (r: any) => void;
  nextResponse = () => new Promise((resolve) => { release = resolve; });
  const inflight = req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', attempt: 0 });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(draftRow(first.id).status, 'unknown');
  assert.equal(executes.length, 1);
  release(sentResponse());
  const res = await inflight;
  assert.equal((await json(res)).draft.status, 'sent');
  assert.equal(draftRow(first.id).status, 'sent');
});

test('a send that never returns stops blocking after the in-flight ceiling: a checkedSent resend goes through', async () => {
  setSendDeadlineForTests(30);
  setSendInFlightCeilingForTests(80);
  const taskId = mkTask('hung send');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  // The first Composio call never answers; the resend's call answers normally.
  let calls = 0;
  nextResponse = () => {
    calls++;
    return calls === 1 ? new Promise(() => {}) : Promise.resolve(sentResponse());
  };
  req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', attempt: 0 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(draftRow(first.id).status, 'unknown');
  assert.equal(executes.length, 1);

  // Within the ceiling the resend is blocked, exactly as before: no second execute.
  const blocked = await req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', checkedSent: true, attempt: 1 });
  assert.equal(blocked.status, 409);
  assert.equal((await json(blocked)).error, 'the first send is still in progress');
  assert.equal(executes.length, 1);
  assert.equal(draftRow(first.id).attempt, 1, 'the row is untouched');

  // Past the ceiling the unknown draft can be sent again with checkedSent.
  await new Promise((r) => setTimeout(r, 60));
  const again = await req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', checkedSent: true, attempt: 1 });
  assert.equal(again.status, 200);
  assert.equal((await json(again)).draft.status, 'sent');
  assert.equal(executes.length, 2, 'the resend executed');
  assert.equal(draftRow(first.id).attempt, 2);
});

test('discard needs the current rev, refuses a sending draft and emits nothing to the provider', async () => {
  const taskId = mkTask('discard');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  assert.equal((await req('POST', `/task-drafts/${first.id}/discard`, USER, {}, { rev: 2 })).status, 409);
  db.prepare("UPDATE task_drafts SET status='sending' WHERE id=?").run(first.id);
  assert.equal((await req('POST', `/task-drafts/${first.id}/discard`, USER, {}, { rev: 1 })).status, 409);
  const res = await req('POST', `/task-drafts/${first.id}/discard`, USER, { 'sec-fetch-site': 'cross-site' }, { rev: 1 });
  assert.equal(res.status, 403);
  db.prepare("UPDATE task_drafts SET status='draft' WHERE id=?").run(first.id);
  const ok = await req('POST', `/task-drafts/${first.id}/discard`, USER, {}, { rev: 1 });
  assert.equal(ok.status, 200);
  assert.equal(draftRow(first.id).status, 'discarded');
  assert.equal(executes.length, 0);
});

test('two concurrent discards of the same rev: one wins, the loser gets 409', async () => {
  const taskId = mkTask('discard race');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  const [a, b] = await Promise.all([
    req('POST', `/task-drafts/${first.id}/discard`, USER, {}, { rev: 1 }),
    req('POST', `/task-drafts/${first.id}/discard`, USER, {}, { rev: 1 }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal(draftRow(first.id).status, 'discarded');
});

test('startup recovery flips a sending draft to unknown', async () => {
  const taskId = mkTask('recovery');
  const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
  db.prepare("UPDATE task_drafts SET status='sending' WHERE id=?").run(first.id);
  recoverTaskDrafts();
  assert.equal(draftRow(first.id).status, 'unknown');
  db.prepare("UPDATE task_drafts SET status='sent' WHERE id=?").run(first.id);
  recoverTaskDrafts();
  assert.equal(draftRow(first.id).status, 'sent', 'a settled draft is left alone');
});

// ---------- the send is the only place GMAIL_SEND_EMAIL appears ----------

test('GMAIL_SEND_EMAIL appears in no file under server/src except task-drafts.ts, and no reply call is made', () => {
  const srcDir = join(process.cwd(), 'src');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.ts')) files.push(p);
    }
  };
  walk(srcDir);
  const offenders: string[] = [];
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    if (text.includes('GMAIL_SEND_EMAIL') && !f.endsWith(join('src', 'task-drafts.ts'))) offenders.push(f);
    if (text.includes('GMAIL_REPLY_TO_THREAD')) offenders.push(`${f}: reply tool`);
  }
  assert.deepEqual(offenders, []);
  const sendExecutes = executes.filter((e) => JSON.stringify(e.args).includes('GMAIL_SEND_EMAIL'));
  assert.ok(sendExecutes.every((e) => e.name === 'COMPOSIO_MULTI_EXECUTE_TOOL'));
});

// ---------- ALLOW_EMAIL_SEND ----------

test('with ALLOW_EMAIL_SEND unset the route still sends while a real agent turn calling GMAIL_SEND_EMAIL is still blocked', async () => {
  const saved = process.env.ALLOW_EMAIL_SEND;
  delete process.env.ALLOW_EMAIL_SEND;
  try {
    const taskId = mkTask('env off');
    const first = JSON.parse(String((await propose(taskId, { to: ['a@b.test'], subject: 's', body: 'b' })).output));
    const res = await req('POST', `/task-drafts/${first.id}/send`, USER, {}, { rev: 1, accountId: 'acct_work', attempt: 0 });
    assert.equal(res.status, 200);
    assert.equal(draftRow(first.id).status, 'sent', 'the owner route ignores the agent switch');

    const bot = threadBotOf(taskId);
    let step = 0;
    setModelCallForTests(async () => {
      const out = step++ === 0
        ? [{ type: 'function_call', call_id: 'c1', name: 'GMAIL_SEND_EMAIL', arguments: JSON.stringify({ recipient_email: 'a@b.test' }) }]
        : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }];
      return { output: out };
    });
    await enqueue(bot, { type: 'user', text: 'send it' }).catch(() => undefined);
    const deadline = Date.now() + 5000;
    while ((isBotBusy(bot) || db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(bot)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    const row = listRows(bot).filter((r) => r.kind === 'tool-call').at(-1) as any;
    assert.equal(row?.body?.status, 'denied', 'the agent send is still blocked');
  } finally {
    if (saved !== undefined) process.env.ALLOW_EMAIL_SEND = saved;
    setModelCallForTests(null);
  }
});

test('recoverTaskDrafts runs at startup regardless of GROKBOT_NO_SCHEDULER', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8');
  const noSched = src.indexOf("GROKBOT_NO_SCHEDULER");
  assert.ok(noSched !== -1, 'index.ts still has the scheduler guard');
  const call = src.indexOf('recoverTaskDrafts();');
  assert.ok(call !== -1, 'index.ts calls recoverTaskDrafts()');
  const lineStart = src.lastIndexOf('\n', call) + 1;
  const line = src.slice(lineStart, src.indexOf('\n', call));
  assert.equal(line, 'recoverTaskDrafts();', 'the call is top level, not indented inside the guard');
});
