import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { api } from '../src/routes.js';
import { enqueue, isBotBusy, resolveApproval, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { setPaused } from '../src/agent/origin.js';
import { inboxApi } from '../src/inbox.js';
import { toolMap } from '../src/agent/tools.js';
import { createSubagent, deleteSubagent, initSubagents } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);
setContextTokensForTests(null);

const app = new Hono().route('/api/inbox', inboxApi).route('/api', api);

/** Serve the Composio catalog offline; returns the fetch to restore. */
function offlineCatalog(): typeof fetch {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: any) =>
    String(input).includes('/toolkits')
      ? new Response(JSON.stringify({ items: [] }), { headers: { 'content-type': 'application/json' } })
      : saved(input)) as typeof globalThis.fetch;
  return saved;
}

function login(userId: string): string {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  return `grokbot_session=tok_${userId}`;
}

function seed(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });

/** Script the model: the given outputs in order, the last one repeated. */
function script(...steps: any[][]) {
  let i = 0;
  setModelCallForTests(async () => ({ output: steps[Math.min(i++, steps.length - 1)] }));
}

const botQueue = (botId: string) => (isBotBusy(botId) ? new Promise<void>((resolve) => {
  const poll = () => (isBotBusy(botId) ? setTimeout(poll, 5) : resolve());
  poll();
}) : Promise.resolve());

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  let waited = 0;
  while (waited < ms && !check()) {
    await new Promise((r) => setTimeout(r, 20));
    waited += 20;
  }
  assert.ok(check(), 'the condition never became true');
}

const settled = async (botId: string) => {
  await botQueue(botId);
  assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId), `${botId} still has a pending turn`);
};

const approvalOf = (id: string) => db.prepare('SELECT * FROM approvals WHERE id=?').get(id) as any;
const openItems = (userId: string) =>
  (db.prepare("SELECT * FROM inbox_items WHERE user_id=? AND status='open' AND source='approval'").all(userId) as any[]);

const MARKER = 'mk-secret-arg-77';

/** Run one turn of `origin` that asks for one call, and return the pending approval. */
async function askUntil(botId: string, origin: 'user' | 'routine' | 'self', c: any) {
  const before = new Set((db.prepare('SELECT id FROM approvals WHERE bot_id=?').all(botId) as any[]).map((r) => r.id));
  const fresh = () => (db.prepare('SELECT * FROM approvals WHERE bot_id=?').all(botId) as any[]).find((r) => !before.has(r.id));
  script([c], [done]);
  await botQueue(botId);
  const turn = enqueue(
    botId,
    origin === 'user'
      ? { type: 'user', text: 'do it' }
      : origin === 'routine'
        ? { type: 'routine', routineId: `r_${botId}`, name: 'Daily', prompt: 'do it' }
        : { type: 'system', text: 'go', origin: 'self' },
  );
  await waitFor(() => !!fresh());
  await turn.catch(() => undefined);
  return fresh()!;
}

/** The same over an offline Composio catalog, since the tool is only a known slug. */
async function askUntilComposio(botId: string, origin: 'user' | 'routine' | 'self', c: any) {
  const savedFetch = offlineCatalog();
  try {
    return await askUntil(botId, origin, c);
  } finally {
    globalThis.fetch = savedFetch;
  }
}

afterEach(async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await botQueue(b.id);
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM policies').run();
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM auth_sessions').run();
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) setPaused(u.id, false);
});

test('a user-origin approval files one open normal item that never carries the arguments', async () => {
  seed('b_ao1');
  const ap = await askUntilComposio('b_ao1', 'user', call('GMAIL_SEND_EMAIL', { command: `echo ${MARKER}` }, 'c1'));
  assert.equal(ap.origin, 'user');
  const items = openItems('u_b_ao1');
  assert.equal(items.length, 1, 'exactly one open item');
  assert.equal(items[0].dedupe_key, `approval:${ap.id}`);
  assert.equal(items[0].kind, 'decision');
  assert.equal(items[0].priority, 'normal');
  assert.ok(!items[0].body.includes(MARKER), 'the body leaks the call arguments');
  assert.equal(items[0].body, 'Waiting for your answer. Open Review to see the full request.');
});

test('a routine-origin approval files an urgent item with the fixed body', async () => {
  seed('b_ao2');
  const ap = await askUntilComposio('b_ao2', 'routine', call('GMAIL_SEND_EMAIL', { command: `echo ${MARKER}` }, 'c1'));
  assert.equal(ap.origin, 'routine');
  const items = openItems('u_b_ao2');
  assert.equal(items.length, 1);
  assert.equal(items[0].dedupe_key, `approval:${ap.id}`);
  assert.equal(items[0].priority, 'urgent');
  assert.equal(items[0].body, 'Waiting for your answer. Open Review to see the full request.');
});

test('allow, deny and a superseding user message each close the item', async () => {
  seed('b_ao3');
  const allowed = await askUntilComposio('b_ao3', 'user', call('GMAIL_SEND_EMAIL', { command: 'true' }, 'c1'));
  assert.equal(openItems('u_b_ao3').length, 1);
  resolveApproval('u_b_ao3', allowed.id, 'allow');
  await settled('b_ao3');
  assert.equal(approvalOf(allowed.id).status, 'allowed');
  assert.equal(openItems('u_b_ao3').length, 0, 'an allowed approval closes its item');

  const denied = await askUntilComposio('b_ao3', 'user', call('GMAIL_SEND_EMAIL', { command: 'true' }, 'c1'));
  assert.equal(openItems('u_b_ao3').length, 1);
  resolveApproval('u_b_ao3', denied.id, 'deny');
  await settled('b_ao3');
  assert.equal(approvalOf(denied.id).status, 'denied');
  assert.equal(openItems('u_b_ao3').length, 0, 'a denied approval closes its item');

  const superseded = await askUntilComposio('b_ao3', 'user', call('GMAIL_SEND_EMAIL', { command: 'true' }, 'c1'));
  assert.equal(openItems('u_b_ao3').length, 1);
  script([done]);
  await enqueue('b_ao3', { type: 'user', text: 'something else' });
  await waitFor(() => approvalOf(superseded.id).status === 'expired');
  await settled('b_ao3');
  assert.equal(openItems('u_b_ao3').length, 0, 'a superseded approval closes its item');
});

test('dismissing a user-origin approval item denies its approval', async () => {
  const cookie = login('u_b_ao4');
  seed('b_ao4');
  const ap = await askUntilComposio('b_ao4', 'user', call('GMAIL_SEND_EMAIL', { command: 'true' }, 'c1'));
  const item = openItems('u_b_ao4')[0];
  const res = await inboxApi.request(`/${item.id}`, {
    method: 'PATCH',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'dismissed' }),
  });
  assert.equal(res.status, 200);
  await settled('b_ao4');
  assert.equal(approvalOf(ap.id).status, 'denied', 'dismissing the item denies the approval');
  assert.equal(openItems('u_b_ao4').length, 0);
});

test('args over 20000 characters file the too-large fixed body', async () => {
  seed('b_ao5');
  const ap = await askUntilComposio('b_ao5', 'user', call('GMAIL_SEND_EMAIL', { command: 'x'.repeat(20_001) }, 'c1'));
  const items = openItems('u_b_ao5');
  assert.equal(items.length, 1);
  assert.equal(items[0].body, 'Waiting for your answer. This request is too large to show here: open the chat to answer it.');
});

test('deleting a subagent with a pending user-origin approval leaves no open item', async () => {
  seed('b_ao6');
  const sub = createSubagent('b_ao6', 'a goal');
  const ap = await askUntilComposio(sub.id, 'user', call('GMAIL_SEND_EMAIL', { command: 'true' }, 'c1'));
  assert.equal(openItems('u_b_ao6').length, 1, 'the subagent approval filed an item');
  assert.equal(deleteSubagent('b_ao6', sub.id).ok, true);
  assert.equal(openItems('u_b_ao6').length, 0, 'deleting the bot closes its approval items');
});

test('a routine approval with a marker in the account argument keeps it out of the item title and body', async () => {
  seed('b_ao7');
  const ap = await askUntilComposio('b_ao7', 'routine', call('GMAIL_SEND_EMAIL', { account: `Jane Doe ${MARKER}` }, 'c1'));
  const items = openItems('u_b_ao7');
  assert.equal(items.length, 1);
  assert.equal(ap.origin, 'routine');
  assert.equal(items[0].title, 'B is waiting for your approval');
  assert.ok(!items[0].title.includes(MARKER), 'the title leaks the arguments');
  assert.ok(!items[0].body.includes(MARKER), 'the body leaks the arguments');
});

test('a routine multi-execute approval with a marker in the tool_slug keeps it out of the item title and body', async () => {
  seed('b_ao8');
  const ap = await askUntilComposio('b_ao8', 'routine', call('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: `GMAIL_SEND_${MARKER.toUpperCase()}` }] }, 'c1'));
  const items = openItems('u_b_ao8');
  assert.equal(items.length, 1);
  assert.equal(ap.origin, 'routine');
  assert.equal(items[0].title, 'B is waiting for your approval');
  assert.ok(!items[0].title.includes(MARKER.toUpperCase()), 'the title leaks the slug');
  assert.ok(!items[0].body.includes(MARKER.toUpperCase()), 'the body leaks the slug');
});

test('a self approval keeps its arguments on the card but not in the item title', async () => {
  seed('b_ao9');
  const ap = await askUntilComposio('b_ao9', 'self', call('GMAIL_SEND_EMAIL', { account: `Jane Doe ${MARKER}` }, 'c1'));
  const items = openItems('u_b_ao9');
  assert.equal(items.length, 1);
  assert.equal(ap.origin, 'self');
  assert.equal(items[0].title, 'B is waiting for your approval');
  assert.ok(!items[0].title.includes(MARKER), 'the title leaks the arguments');
});
