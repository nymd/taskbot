import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { listRows } from '../src/store.js';
import { enqueue, isBotBusy, resolveApproval, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { DELEGATE_CODING_TASK, policyFor, toolMap } from '../src/agent/tools.js';
import { isLedgeredCall } from '../src/reliability.js';
import { initSubagents } from '../src/agent/subagents.js';
import type { Origin } from '../src/agent/origin.js';

initSubagents();
setComposioToolsForTests(async () => []);
// There is no model endpoint in tests: the context budget must not try to look the model up.
setContextTokensForTests(null);

/** The probed tool: its impl is replaced by a counter before every test and restored afterwards. */
const DELEGATE = DELEGATE_CODING_TASK;
let delegateRuns = 0;
const savedDelegate = toolMap.get(DELEGATE)!;
const countingImpl = async () => { delegateRuns++; return { output: 'delegated', summary: 'delegated' }; };
beforeEach(() => {
  delegateRuns = 0;
  toolMap.set(DELEGATE, { ...savedDelegate, impl: countingImpl });
});

function seed(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });
const delegateCall = (args: any, id: string) => call(DELEGATE, args, id);

/** Script the model: the given outputs in order, the last one repeated (so a resumed turn never loops). */
function script(...steps: any[][]) {
  let i = 0;
  setModelCallForTests(async () => ({ output: steps[Math.min(i++, steps.length - 1)] }));
}

function triggerFor(botId: string, origin: Origin): any {
  if (origin === 'self') return { type: 'system', text: 'go', origin: 'self' };
  if (origin === 'routine') return { type: 'routine', routineId: `r_${botId}`, name: 'Daily', prompt: 'do it' };
  return { type: 'user', text: 'do it' };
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

/** Wait until this bot's serial queue is empty and no turn is parked. */
const settled = async (botId: string) => {
  await botQueue(botId);
  assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId), `${botId} still has a pending turn`);
};

const approvalCards = (botId: string) =>
  listRows(botId).filter((r) => r.kind === 'card' && (r.body as any).card === 'approval').map((r) => r.body as any);
const approvalsOf = (botId: string) => (db.prepare('SELECT * FROM approvals WHERE bot_id=? ORDER BY created_at').all(botId) as any[]);
const statusOf = (id: string) => (db.prepare('SELECT status FROM approvals WHERE id=?').get(id) as any).status;
const policyCount = (userId: string) => (db.prepare('SELECT count(*) n FROM policies WHERE user_id=?').get(userId) as any).n;
const toolCallRows = (botId: string) => listRows(botId).filter((r) => r.kind === 'tool-call').map((r) => r.body as any);

/** Serve the Composio catalog offline; returns the fetch to restore. */
function offlineCatalog(): typeof fetch {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: any) =>
    String(input).includes('/toolkits')
      ? new Response(JSON.stringify({ items: [{ slug: 'gmail', name: 'Gmail', meta: {} }] }), { headers: { 'content-type': 'application/json' } })
      : saved(input)) as typeof globalThis.fetch;
  return saved;
}

/** Run one turn of `origin` that asks for `c`, and return the approval it leaves pending. */
async function askUntil(botId: string, origin: Origin, c: any) {
  const before = new Set(approvalsOf(botId).map((r) => r.id));
  const fresh = () => approvalsOf(botId).find((r) => !before.has(r.id));
  script([c], [done]);
  await botQueue(botId);
  const turn = enqueue(botId, triggerFor(botId, origin));
  await waitFor(() => !!fresh());
  await turn.catch(() => undefined);
  return fresh()!;
}

afterEach(async () => {
  // Let every bot's queue drain (a resolved approval's resume can still be queued) before cleanup,
  // or a late turn re-asks inside the next test.
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await botQueue(b.id);
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  toolMap.set(DELEGATE, savedDelegate);
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM policies').run();
  db.prepare('DELETE FROM permission_rules').run();
  db.prepare('DELETE FROM inbox_items').run();
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) setPaused(u.id, false);
});

// ---------- every origin asks; only an explicit allow runs ----------

for (const origin of ['user', 'routine', 'self'] as const) {
  test(`delegate_coding_task asks in ${origin} origin: nothing runs while pending or after deny, one run after allow`, async () => {
    const bot = `b_dg_o_${origin}`;
    seed(bot);
    const ap = await askUntil(bot, origin, delegateCall({ executor: 'codex', brief: 'fix it' }, 'c1'));
    assert.equal(ap.status, 'pending');
    assert.equal(delegateRuns, 0, 'nothing ran while the approval is pending');
    assert.equal(toolCallRows(bot).at(-1).status, 'awaiting-approval');

    resolveApproval(`u_${bot}`, ap.id, 'deny');
    await settled(bot);
    assert.equal(statusOf(ap.id), 'denied');
    assert.equal(delegateRuns, 0, 'a denied delegation never runs');

    const ap2 = await askUntil(bot, origin, delegateCall({ executor: 'codex', brief: 'fix it' }, 'c2'));
    resolveApproval(`u_${bot}`, ap2.id, 'allow');
    await waitFor(() => delegateRuns > 0);
    await settled(bot);
    assert.equal(delegateRuns, 1, 'an allowed delegation runs exactly once');
    assert.equal(statusOf(ap2.id), 'allowed');
  });
}

// ---------- no standing permission lifts the ask ----------

test('an always_allow policy row and an always_allow rule still leave the call asking', async () => {
  seed('b_dg_rules');
  db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,'delegate_coding_task','always_allow')").run('u_b_dg_rules');
  db.prepare("INSERT INTO permission_rules(id,user_id,slug,account,recipient,mode,unattended,created_at) VALUES ('pr_dg1','u_b_dg_rules','DELEGATE_CODING_TASK','*','*','always_allow',1,?)").run(now());
  const ap = await askUntil('b_dg_rules', 'user', delegateCall({ executor: 'claude-code', brief: 'x' }, 'c1'));
  assert.equal(ap.status, 'pending');
  assert.equal(delegateRuns, 0);
});

// ---------- a hard block stays a block ----------

for (const origin of ['user', 'routine', 'self'] as const) {
  test(`a blocked policy row blocks the delegate call in ${origin} origin`, async () => {
    const bot = `b_dg_blk_${origin}`;
    seed(bot);
    db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,'delegate_coding_task','blocked')").run(`u_${bot}`);
    script([delegateCall({ executor: 'codex', brief: 'x' }, 'c1')], [done]);
    await botQueue(bot);
    await enqueue(bot, triggerFor(bot, origin)).catch(() => undefined);
    await settled(bot);
    assert.equal(approvalsOf(bot).length, 0, 'no approval card for a blocked delegation');
    assert.equal(delegateRuns, 0);
    assert.equal(toolCallRows(bot).at(-1).status, 'denied');
  });
}

test('a hidden bot in self origin blocks the delegate call', async () => {
  seed('b_dg_hidden');
  db.prepare('UPDATE bots SET hidden=1 WHERE id=?').run('b_dg_hidden');
  script([delegateCall({ executor: 'codex', brief: 'x' }, 'c1')], [done]);
  await botQueue('b_dg_hidden');
  await enqueue('b_dg_hidden', triggerFor('b_dg_hidden', 'self')).catch(() => undefined);
  await settled('b_dg_hidden');
  assert.equal(approvalsOf('b_dg_hidden').length, 0);
  assert.equal(delegateRuns, 0);
  assert.equal(toolCallRows('b_dg_hidden').at(-1).status, 'denied');
});

test('a blocked row inserted after the card was posted makes Allow run nothing', async () => {
  seed('b_dg_late');
  const ap = await askUntil('b_dg_late', 'user', delegateCall({ executor: 'codex', brief: 'x' }, 'c1'));
  db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,'delegate_coding_task','blocked')").run('u_b_dg_late');
  resolveApproval('u_b_dg_late', ap.id, 'allow');
  await settled('b_dg_late');
  assert.equal(delegateRuns, 0, 'the block added while the card was pending wins');
  assert.equal(statusOf(ap.id), 'allowed');
  assert.equal(toolCallRows('b_dg_late').at(-1).status, 'denied');
});

// ---------- "Always allow" is a one-off allow ----------

test('resolving with always leaves the approval and card allowed and writes no policy', async () => {
  seed('b_dg_always');
  const ap = await askUntil('b_dg_always', 'user', delegateCall({ executor: 'codex', brief: 'x' }, 'c1'));
  resolveApproval('u_b_dg_always', ap.id, 'always');
  await settled('b_dg_always');
  assert.equal(statusOf(ap.id), 'allowed', 'Always allow on a delegation is a one-off allow');
  assert.equal(approvalCards('b_dg_always').find((c) => c.approvalId === ap.id)!.status, 'allowed', 'the card never says Always allowed');
  assert.equal(policyCount('u_b_dg_always'), 0, 'no policy row is written');
  assert.equal(delegateRuns, 1, 'the allowed call ran once');
});

test('always on a batch head that is not the delegation keeps that card policy row', async () => {
  seed('b_dg_head');
  const savedFetch = offlineCatalog();
  try {
    // Both calls carry the same call_id: only the head of the batch decides what Always does to this card.
    script(
      [call('GMAIL_SEND_EMAIL', { to: 'a@example.test', subject: 'hi' }, 'c1'), delegateCall({ executor: 'codex', brief: 'x' }, 'c1')],
      [done],
    );
    const turn = enqueue('b_dg_head', { type: 'user', text: 'do it' });
    await waitFor(() => approvalsOf('b_dg_head').length === 1);
    await turn.catch(() => undefined);
    const ap = approvalsOf('b_dg_head')[0];
    assert.equal(ap.tool, 'GMAIL_SEND_EMAIL');
    resolveApproval('u_b_dg_head', ap.id, 'always');
    assert.equal(statusOf(ap.id), 'always');
    assert.deepEqual(
      (db.prepare('SELECT tool, mode FROM policies WHERE user_id=?').all('u_b_dg_head') as any[]).map((p) => [p.tool, p.mode]),
      [['GMAIL_SEND_EMAIL', 'always_allow']],
      'the Gmail card keeps its standing permission',
    );
    await waitFor(() => approvalsOf('b_dg_head').length === 2);
    const ap2 = approvalsOf('b_dg_head')[1];
    assert.equal(ap2.status, 'pending', 'the delegation still waits for its own approval');
    assert.equal(delegateRuns, 0);
    resolveApproval('u_b_dg_head', ap2.id, 'deny');
    await settled('b_dg_head');
    assert.equal(delegateRuns, 0, 'the denied delegation never runs');
  } finally {
    globalThis.fetch = savedFetch;
  }
});

// ---------- an expired approval runs nothing ----------

test('an approval expired while its pending row remains runs nothing on resume', async () => {
  seed('b_dg_exp');
  const ap = await askUntil('b_dg_exp', 'user', delegateCall({ executor: 'codex', brief: 'x' }, 'c1'));
  db.prepare("UPDATE approvals SET status='expired' WHERE id=?").run(ap.id);
  await enqueue('b_dg_exp', { type: 'resume' });
  await settled('b_dg_exp');
  assert.equal(delegateRuns, 0, 'only an allowed approval runs the delegation');
  assert.equal(toolCallRows('b_dg_exp').at(-1).status, 'denied');
});

// ---------- a batch asks per call ----------

test('a batch of two delegate calls: allowing the first leaves the second asking', async () => {
  seed('b_dg_batch');
  script(
    [delegateCall({ executor: 'codex', brief: 'one' }, 'c1'), delegateCall({ executor: 'codex', brief: 'two' }, 'c2')],
    [done],
  );
  const turn = enqueue('b_dg_batch', { type: 'user', text: 'do it' });
  await waitFor(() => approvalsOf('b_dg_batch').length === 1);
  await turn.catch(() => undefined);
  const ap1 = approvalsOf('b_dg_batch')[0];
  assert.equal(ap1.call_id, 'c1');
  resolveApproval('u_b_dg_batch', ap1.id, 'allow');
  await waitFor(() => delegateRuns > 0);
  await waitFor(() => approvalsOf('b_dg_batch').length === 2);
  const ap2 = approvalsOf('b_dg_batch')[1];
  assert.equal(ap2.call_id, 'c2');
  assert.equal(ap2.status, 'pending', 'the second delegation waits for its own approval');
  assert.equal(delegateRuns, 1);
  resolveApproval('u_b_dg_batch', ap2.id, 'deny');
  await settled('b_dg_batch');
  assert.equal(delegateRuns, 1, 'the denied second call never ran');
});

// ---------- the detail is the complete brief, on every origin that shows it ----------

for (const origin of ['user', 'routine'] as const) {
  test(`a ${origin} origin ask shows the whole 3000-char brief, tail included and bidi escaped`, async () => {
    const bot = `b_dg_detail_${origin}`;
    seed(bot);
    const head = 'start \u202e mid\n';
    const brief = head + 'x'.repeat(3000 - head.length - 'the tail matters'.length) + 'the tail matters';
    assert.equal(brief.length, 3_000);
    // The brief is the 7th key: the old user/routine describeArgs dropped everything past the sixth key.
    const args = { executor: 'codex', project: 'p', a: '1', b: '2', c: '3', d: '4', brief };
    const ap = await askUntil(bot, origin, delegateCall(args, 'c1'));
    const card = approvalCards(bot).find((c) => c.approvalId === ap.id)!;
    assert.ok(card.detail.includes('start \\u202e mid'), 'the bidi override is escaped, not shown');
    assert.ok(!card.detail.includes('\u202e'), 'no raw bidi override in the detail');
    assert.ok(card.detail.includes('x'.repeat(2_900)), 'the long middle of the brief is in full');
    assert.ok(card.detail.includes('the tail matters'), 'the last line of the brief is in the detail');
    assert.equal(delegateRuns, 0);
  });
}

test('a user origin ask escapes every invisible character of the brief', async () => {
  seed('b_dg_invis');
  const hidden = ['\u{E0041}', '\u2060', '\uFEFF', '\u061C', '\u00AD'];
  const ap = await askUntil('b_dg_invis', 'user', delegateCall({ executor: 'codex', brief: `fix ${hidden.join('-')} the login bug` }, 'c1'));
  const card = approvalCards('b_dg_invis').find((c) => c.approvalId === ap.id)!;
  for (const h of hidden) {
    const hex = h.codePointAt(0)!.toString(16).padStart(4, '0');
    assert.ok(!card.detail.includes(h), `the raw U+${hex} reached the card`);
    assert.ok(card.detail.includes(`\\u${hex}`), `U+${hex} is escaped in the detail`);
  }
  assert.ok(card.detail.includes('the login bug'), 'the visible words of the brief are still in the detail');
  assert.equal(delegateRuns, 0);
});

for (const origin of ['user', 'routine'] as const) {
  test(`a ${origin} origin ask with a 25,000-char brief creates no approval and never runs`, async () => {
    const bot = `b_dg_big_${origin}`;
    seed(bot);
    script([delegateCall({ executor: 'codex', brief: 'x'.repeat(25_000) }, 'c1')], [done]);
    await botQueue(bot);
    await enqueue(bot, triggerFor(bot, origin)).catch(() => undefined);
    await settled(bot);
    assert.equal(approvalsOf(bot).length, 0, 'no approvals row is created');
    assert.equal(approvalCards(bot).length, 0, 'no approval card is created');
    const row = toolCallRows(bot).at(-1);
    assert.equal(row.status, 'denied');
    assert.equal(row.summary, 'Too large to approve');
    assert.equal(delegateRuns, 0, 'the impl never runs');
  });
}

// ---------- titles, ledger and neighbours ----------

test('the policy title names a known executor and falls back otherwise; shell is untouched', () => {
  seed('b_dg_misc');
  const opts = { origin: 'user' as const, botId: 'b_dg_misc' };
  assert.equal(policyFor('u_b_dg_misc', DELEGATE, { executor: 'codex' }, opts).title, 'Run codex on your computer');
  assert.equal(policyFor('u_b_dg_misc', DELEGATE, { executor: 'claude-code' }, opts).title, 'Run claude-code on your computer');
  assert.equal(policyFor('u_b_dg_misc', DELEGATE, { executor: 'vim' }, opts).title, 'Run a coding agent on your computer');
  assert.equal(policyFor('u_b_dg_misc', DELEGATE, {}, opts).title, 'Run a coding agent on your computer');
  assert.equal(policyFor('u_b_dg_misc', DELEGATE, { executor: 'codex' }, opts).decision, 'ask');

  assert.equal(isLedgeredCall(DELEGATE, {}), true, 'a delegation is ledgered by name');
  assert.equal(isLedgeredCall('shell', {}), true);

  const shellPol = policyFor('u_b_dg_misc', 'shell', { command: 'true' }, opts);
  assert.equal(shellPol.decision, 'allow', 'shell in user origin is still allowed without asking');
});