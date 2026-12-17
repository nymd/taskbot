import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { listRows } from '../src/store.js';
import { enqueue, isBotBusy, MAX_APPROVAL_DETAIL, resolveApproval, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { listItems } from '../src/inbox.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);
// There is no model endpoint in tests: the context budget must not try to look the model up.
setContextTokensForTests(null);

function seed(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });

/** Script the model: the given outputs in order, the last one repeated (so a resumed turn never loops). */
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

const approvalCards = (botId: string) =>
  listRows(botId).filter((r) => r.kind === 'card' && (r.body as any).card === 'approval').map((r) => r.body as any);
const approvalsOf = (botId: string) => (db.prepare('SELECT * FROM approvals WHERE bot_id=? ORDER BY created_at').all(botId) as any[]);
const approvalItems = (userId: string) => listItems(userId).filter((i) => i.source === 'approval');

/** Serve the Composio catalog offline; returns the fetch to restore. */
function offlineCatalog(): typeof fetch {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: any) =>
    String(input).includes('/toolkits')
      ? new Response(JSON.stringify({ items: [{ slug: 'gmail', name: 'Gmail', meta: {} }] }), { headers: { 'content-type': 'application/json' } })
      : saved(input)) as typeof globalThis.fetch;
  return saved;
}

function triggerFor(botId: string, origin: 'user' | 'routine'): any {
  return origin === 'routine'
    ? { type: 'routine', routineId: `r_${botId}`, name: 'Daily', prompt: 'do it' }
    : { type: 'user', text: 'do it' };
}

/**
 * Run one turn of `origin` that asks for one GMAIL_SEND_EMAIL call, and return the approval it leaves
 * pending. The tool is only a known slug, so the Composio catalog is served offline.
 */
async function askUntil(botId: string, origin: 'user' | 'routine', args: any) {
  return askTool(botId, origin, 'GMAIL_SEND_EMAIL', args);
}

/** Run one turn of `origin` that asks for one `name` call, and return the approval it leaves pending. */
async function askTool(botId: string, origin: 'user' | 'routine', name: string, args: any) {
  const before = new Set(approvalsOf(botId).map((r) => r.id));
  const fresh = () => approvalsOf(botId).find((r) => !before.has(r.id));
  script([call(name, args, 'c1')], [done]);
  const savedFetch = offlineCatalog();
  try {
    await botQueue(botId);
    const turn = enqueue(botId, triggerFor(botId, origin));
    await waitFor(() => !!fresh());
    await turn.catch(() => undefined);
    return fresh()!;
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
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) setPaused(u.id, false);
});

for (const origin of ['user', 'routine'] as const) {
  test(`a ${origin} ask shows the nested bcc array and the 3000-char body in full in the card`, async () => {
    seed(`b_ac_${origin}`);
    const body = `x${'y'.repeat(2_980)}the end of the body`;
    assert.equal(body.length, 3_000);
    const args = { to: 'a@b.test', subject: 'hi', bcc: ['hidden@x.test', 'second@y.test'], body };
    const ap = await askUntil(`b_ac_${origin}`, origin, args);
    const card = approvalCards(`b_ac_${origin}`).find((c) => c.approvalId === ap.id)!;
    assert.ok(card.detail.includes('"bcc"'), card.detail);
    assert.ok(card.detail.includes('hidden@x.test'), 'the first bcc address is in the detail');
    assert.ok(card.detail.includes('second@y.test'), 'the second bcc address is in the detail');
    assert.ok(card.detail.includes(body), 'the whole 3000-char body is in the detail');
    assert.ok(card.detail.includes(body.slice(-50)), 'the end of the body is in the detail');
    assert.equal(card.truncated, undefined, 'a request that fits is not marked truncated');
    // The inbox item still never carries the arguments.
    const item = approvalItems(`u_b_ac_${origin}`)[0];
    assert.ok(!item.body.includes('hidden@x.test'), 'the item body carries no bcc address');
  });
}

test('an over-limit user ask stays pending with a truncated card showing the first MAX_APPROVAL_DETAIL characters', async () => {
  seed('b_ac_big');
  const command = 'x'.repeat(20_001);
  const ap = await askUntil('b_ac_big', 'user', { command });
  const card = approvalCards('b_ac_big').find((c) => c.approvalId === ap.id)!;
  assert.equal(card.truncated, true, 'the card is marked truncated');
  assert.equal(card.detail.length, MAX_APPROVAL_DETAIL, 'the detail is cut at the limit');
  assert.ok(card.detail.startsWith(`{\n  "command": "`), 'the detail is the start of the full text');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(ap.id)!.status, 'pending', 'the approval stays pending');
  const item = approvalItems('u_b_ac_big')[0];
  assert.ok(item.body.includes('too large to show here'), 'the item body tells the user to open the chat');
});

test('an approval covering two tools carries every key an "always" grant would store on its card', async () => {
  seed('b_ac_batch');
  const ap = await askTool('b_ac_batch', 'user', 'COMPOSIO_MULTI_EXECUTE_TOOL', {
    tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }, { tool_slug: 'SLACK_SEND_MESSAGE' }],
  });
  const card = approvalCards('b_ac_batch').find((c) => c.approvalId === ap.id)!;
  assert.equal(card.keys?.length, 2, `the card names both keys: ${JSON.stringify(card.keys)}`);
  assert.deepEqual(card.keys, ['GMAIL_SEND_EMAIL', 'SLACK_SEND_MESSAGE']);
});

test('a single-tool approval carries no keys list on its card', async () => {
  seed('b_ac_single');
  const ap = await askUntil('b_ac_single', 'user', { to: 'a@b.test', subject: 'hi', body: 'x' });
  const card = approvalCards('b_ac_single').find((c) => c.approvalId === ap.id)!;
  assert.equal(card.keys, undefined, 'one tool needs no key list: the card already names the tool');
});

for (const origin of ['user', 'routine'] as const) {
  test(`an over-limit ${origin} ask answered with "always" writes no policy row`, async () => {
    seed(`b_ac_always_${origin}`);
    const command = 'x'.repeat(20_001);
    const ap = await askUntil(`b_ac_always_${origin}`, origin, { command });
    const card = approvalCards(`b_ac_always_${origin}`).find((c) => c.approvalId === ap.id)!;
    assert.equal(card.truncated, true, 'the card is truncated, so Always allow is hidden in the UI');
    resolveApproval(`u_b_ac_always_${origin}`, ap.id, 'always');
    assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(ap.id)!.status, 'allowed', '"always" is downgraded to a one-off allow');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM policies').get()!.n, 0, 'no standing policy row is written for a request the user could not read');
  });
}