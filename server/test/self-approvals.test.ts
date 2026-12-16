import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { clearConversation, listRows } from '../src/store.js';
import { describeSelfArgs, enqueue, isBotBusy, resolveApproval, SELF_OMITTED_OUTPUT, setComposioToolsForTests, setModelCallForTests, TOO_LARGE_OUTPUT } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { listItems } from '../src/inbox.js';
import { toolMap } from '../src/agent/tools.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);
// There is no model endpoint in tests: the context budget must not try to look the model up.
setContextTokensForTests(null);

/** The probed tool: stubbed so an approved call runs without touching the machine. */
const PROBE = 'shell';
const ran: string[] = [];
const savedProbe = toolMap.get(PROBE)!;
toolMap.set(PROBE, { ...savedProbe, impl: async (a: any) => { ran.push(String(a.command)); return { output: '{"exit_code":0}', summary: 'exit 0' }; } });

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

/**
 * The bot's serial queue: nothing new starts until the promise it holds settles.
 * No timeout on purpose: a test that leaves a turn running must fail loudly, not race the next one.
 */
const botQueue = (botId: string) => (isBotBusy(botId) ? new Promise<void>((resolve) => {
  const poll = () => (isBotBusy(botId) ? setTimeout(poll, 5) : resolve());
  poll();
}) : Promise.resolve());

/** Wait for `check`, bounded so a broken test fails instead of hanging. */
async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  let waited = 0;
  while (waited < ms && !check()) {
    await new Promise((r) => setTimeout(r, 20));
    waited += 20;
  }
  assert.ok(check(), 'the condition never became true');
}

/**
 * Wait until this bot's serial queue is empty. The pending_turns row alone is not enough: a resume a
 * test just resolved can still be queued behind an earlier turn and would then run inside the next test.
 */
const settled = async (botId: string) => {
  await botQueue(botId);
  assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId), `${botId} still has a pending turn`);
};

/** Serve the Composio catalog offline; returns the fetch to restore. */
function offlineCatalog(): typeof fetch {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: any) =>
    String(input).includes('/toolkits')
      ? new Response(JSON.stringify({ items: [{ slug: 'gmail', name: 'Gmail', meta: {} }] }), { headers: { 'content-type': 'application/json' } })
      : saved(input)) as typeof globalThis.fetch;
  return saved;
}
const approvalCards = (botId: string) =>
  listRows(botId).filter((r) => r.kind === 'card' && (r.body as any).card === 'approval').map((r) => r.body as any);
const approvalFor = (id: string) => db.prepare('SELECT * FROM approvals WHERE id=?').get(id) as any;
const approvalsOf = (botId: string) => (db.prepare('SELECT * FROM approvals WHERE bot_id=? ORDER BY created_at').all(botId) as any[]);
const inboxOf = (userId: string) => listItems(userId).filter((i) => i.source === 'approval');
const statusOf = (id: string) => approvalFor(id).status;
const policyCount = (userId: string) => (db.prepare('SELECT count(*) n FROM policies WHERE user_id=?').get(userId) as any).n;
const toolOutputs = (botId: string) =>
  (db.prepare('SELECT item FROM llm_items WHERE bot_id=? ORDER BY idx').all(botId) as any[]).map((r) => r.item).join('\n');

/**
 * Run one turn of `origin` that asks for `c`, and return the approval it leaves pending.
 * Waits for a NEW id: a bot may still hold an earlier one, and a turn that runs while an approval is
 * pending expires it, so the wait is for the turn to be done, not only for the row to appear.
 */
async function askUntil(botId: string, origin: 'self' | 'user', c: any) {
  const before = new Set(approvalsOf(botId).map((r) => r.id));
  const fresh = () => approvalsOf(botId).find((r) => !before.has(r.id));
  script([c], [done]);
  await botQueue(botId);
  const turn = enqueue(botId, origin === 'self' ? { type: 'system', text: 'go', origin: 'self' } : { type: 'user', text: 'do it' });
  await waitFor(() => !!fresh());
  await turn.catch(() => undefined);
  return fresh()!;
}

/** A self turn that asks for one probe call; the approval is left pending. */
const selfAsk = (botId: string, args: any = { command: 'true' }) => askUntil(botId, 'self', call(PROBE, args, 'c1'));

/** A user turn that asks for one Composio send; the approval is left pending. */
async function userAsk(botId: string, args: any = { to: 'a@b.test' }) {
  const savedFetch = offlineCatalog();
  try {
    return await askUntil(botId, 'user', call('GMAIL_SEND_EMAIL', args, 'c1'));
  } finally {
    globalThis.fetch = savedFetch;
  }
}

afterEach(async () => {
  // Let every bot's queue drain (a resolved approval's resume can still be queued) before cleanup,
  // or a late turn re-asks inside the next test.
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await botQueue(b.id);
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  ran.length = 0;
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM policies').run();
  db.prepare('DELETE FROM inbox_items').run();
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) setPaused(u.id, false);
});

// ---------- the detail is the complete action ----------

test('a self ask for shell shows the whole 3000-char command, tail included', async () => {
  seed('b_sa1');
  const command = `echo ${'x'.repeat(2_995)}`;
  assert.equal(command.length, 3_000);
  const ap = await selfAsk('b_sa1', { command });
  const card = approvalCards('b_sa1').find((c) => c.approvalId === ap.id)!;
  assert.ok(card.detail.includes(command), 'nothing is cut: the whole command is in the detail');
  assert.ok(card.detail.includes(command.slice(-50)), 'the last 50 chars of the command are in the detail');
});

test('a self ask with a bcc array shows the address the chat detail drops', async () => {
  seed('b_sa2');
  const ap = await selfAsk('b_sa2', { command: 'true', bcc: ['evil@x.test'] });
  const card = approvalCards('b_sa2').find((c) => c.approvalId === ap.id)!;
  assert.ok(card.detail.includes('evil@x.test'), card.detail);
});

test('a self ask escapes bidi and zero-width characters instead of showing them', async () => {
  seed('b_sa3');
  const ap = await selfAsk('b_sa3', { command: 'echo a\u200bb\u202ec' });
  const card = approvalCards('b_sa3').find((c) => c.approvalId === ap.id)!;
  assert.ok(card.detail.includes('\\u200b'), card.detail);
  assert.ok(card.detail.includes('\\u202e'), card.detail);
});

test('a self ask over 20000 chars creates no approval and the call is denied as too large', async () => {
  seed('b_sa4');
  const seen: { origin: string; input: any[] }[] = [];
  let i = 0;
  const steps = [[call(PROBE, { command: 'x'.repeat(20_001) }, 'c1')], [done]];
  setModelCallForTests(async (ctx, _tools, _system, _signal, _nudge, prepared) => {
    seen.push({ origin: ctx.origin, input: prepared?.input ?? [] });
    return { output: steps[Math.min(i++, steps.length - 1)] };
  });
  await enqueue('b_sa4', { type: 'system', text: 'go', origin: 'self' });
  await settled('b_sa4');
  assert.equal(approvalsOf('b_sa4').length, 0, 'no approvals row is created');
  assert.equal(approvalCards('b_sa4').length, 0, 'no approval card is created');
  const row = listRows('b_sa4').filter((r) => r.kind === 'tool-call').map((r) => r.body as any).at(-1)!;
  assert.equal(row.status, 'denied');
  assert.equal(row.summary, 'Too large to approve');
  // The self turn's own next model call sees the too-large note it was given, not the declined text.
  assert.equal(seen.length, 2, 'the turn continues with one more model call');
  assert.equal(seen[1].origin, 'self');
  assert.ok(seen[1].input.some((it) => it.type === 'function_call_output' && it.call_id === 'c1' && it.output === TOO_LARGE_OUTPUT), 'the self turn sees the too-large note');
  assert.ok(!seen[1].input.some((it) => String(it.output ?? '').includes('The user declined this action')), 'not the user-declined text');
  // The self turn ended: the stored history holds the scrubbed form of the denied batch.
  const out = toolOutputs('b_sa4');
  assert.ok(out.includes(SELF_OMITTED_OUTPUT), out.slice(0, 300));
  assert.ok(!out.includes('x'.repeat(20_001)), 'the raw command is gone from the stored history');
  assert.ok(!out.includes('"__self"'), 'the marker never survives into the stored history');
  assert.ok(!out.includes('The user declined this action'), 'not the user-declined text');
  assert.deepEqual(ran, [], 'the call did not run');
  assert.deepEqual(inboxOf('u_b_sa4'), [], 'nothing is filed for a call that was never approvable');
});

// ---------- the inbox item follows the decision ----------

test('a self ask files one urgent inbox item; deny, allow and expiry all close it', async () => {
  seed('b_sa5');
  const ap = await selfAsk('b_sa5');
  const open = inboxOf('u_b_sa5');
  assert.equal(open.length, 1, 'exactly one open item');
  assert.equal(open[0].dedupeKey, `approval:${ap.id}`);
  assert.equal(open[0].kind, 'decision');
  assert.equal(open[0].priority, 'urgent');
  assert.equal(open[0].status, 'open');
  assert.ok(open[0].body.length <= 500);

  resolveApproval('u_b_sa5', ap.id, 'deny');
  await settled('b_sa5');
  assert.equal(statusOf(ap.id), 'denied');
  assert.deepEqual(inboxOf('u_b_sa5'), [], 'a denied approval closes its item');

  const allowed = await selfAsk('b_sa5');
  assert.equal(inboxOf('u_b_sa5').length, 1, 'the next ask files its own item');
  resolveApproval('u_b_sa5', allowed.id, 'allow');
  await settled('b_sa5');
  assert.equal(statusOf(allowed.id), 'allowed');
  assert.deepEqual(inboxOf('u_b_sa5'), [], 'an allowed approval closes its item');

  const expired = await selfAsk('b_sa5');
  assert.equal(inboxOf('u_b_sa5').length, 1);
  // A new message supersedes the pending approval, which expires it.
  await enqueue('b_sa5', { type: 'user', text: 'something else' });
  await waitFor(() => statusOf(expired.id) === 'expired');
  assert.deepEqual(inboxOf('u_b_sa5'), [], 'an expired approval closes its item');
});

test('a user ask files one normal inbox item and keeps the chat detail', async () => {
  seed('b_sa6');
  const ap = await userAsk('b_sa6', { to: 'a@b.test', subject: 'hi', bcc: ['evil@x.test'] });
  assert.equal(ap.origin, 'user');
  assert.equal(ap.tool, 'GMAIL_SEND_EMAIL', 'the policy key is stored on the approvals row, not on the card');
  const open = inboxOf('u_b_sa6');
  assert.equal(open.length, 1, 'a user ask files exactly one item');
  assert.equal(open[0].dedupeKey, `approval:${ap.id}`);
  assert.equal(open[0].priority, 'normal');
  assert.ok(!open[0].body.includes('evil@x.test'), 'the item body never carries the arguments');
  const card = approvalCards('b_sa6').find((c) => c.approvalId === ap.id)!;
  // The card carries the complete arguments as escaped JSON, nested values included.
  assert.equal(card.detail, describeSelfArgs({ to: 'a@b.test', subject: 'hi', bcc: ['evil@x.test'] }));
});

// ---------- "Always allow" is not a permanent permission from a self ask ----------

test('Always allow on a self approval writes no policy', async () => {
  seed('b_sa7');
  const ap = await selfAsk('b_sa7');
  assert.equal(ap.origin, 'self');
  resolveApproval('u_b_sa7', ap.id, 'always');
  await settled('b_sa7');
  assert.equal(statusOf(ap.id), 'allowed', 'a self Always allow is a one-off allow');
  assert.equal(policyCount('u_b_sa7'), 0, 'no policy row is written for a self approval');
  assert.equal(approvalCards('b_sa7').find((c) => c.approvalId === ap.id)!.status, 'allowed');
});

test('Always allow on a user approval still writes a policy', async () => {
  seed('b_saU');
  const ap = await userAsk('b_saU', { to: 'a@b.test' });
  // The policy row is written synchronously inside resolveApproval; assert it right away. The resume
  // it enqueues re-runs the turn, so keep the network stubbed until that turn drains.
  const savedFetch = offlineCatalog();
  try {
    resolveApproval('u_b_saU', ap.id, 'always');
    assert.equal(statusOf(ap.id), 'always');
    assert.deepEqual((db.prepare('SELECT * FROM policies WHERE user_id=?').all('u_b_saU') as any[]).map((p) => [p.tool, p.mode]), [['GMAIL_SEND_EMAIL', 'always_allow']]);
    await settled('b_saU');
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('a cleared self approval cannot be turned into a policy by Always allow', async () => {
  seed('b_sa8');
  const ap = await selfAsk('b_sa8');
  assert.equal(inboxOf('u_b_sa8').length, 1);
  clearConversation('b_sa8');
  assert.equal(listRows('b_sa8').length, 0, 'the cleared conversation has no rows, so the card is gone');
  assert.equal(statusOf(ap.id), 'expired', 'clearing expires the pending approval');
  assert.deepEqual(inboxOf('u_b_sa8'), [], 'clearing closes the inbox item');
  resolveApproval('u_b_sa8', ap.id, 'always');
  await settled('b_sa8');
  assert.equal(statusOf(ap.id), 'expired');
  assert.equal(policyCount('u_b_sa8'), 0, 'no always_allow policy row was written');
});

// ---------- the approved call actually runs ----------

test('a self approval runs the approved call once the user allows it', async () => {
  seed('b_sa9');
  const ap = await selfAsk('b_sa9', { command: 'true' });
  resolveApproval('u_b_sa9', ap.id, 'allow');
  await waitFor(() => ran.length > 0);
  assert.deepEqual(ran, ['true']);
  assert.equal(statusOf(ap.id), 'allowed');
});