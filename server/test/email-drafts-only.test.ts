import { test, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { listRows } from '../src/store.js';
import { enqueue, isBotBusy, resolveApproval, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { EMAIL_DRAFT_ONLY_OUTPUT, emailSendBlocked } from '../src/email-policy.js';
import { policyFor, runComposioTool, type ToolCtx } from '../src/agent/tools.js';
import { setComposioExecuteForTests } from '../src/composio.js';
import { systemPrompt } from '../src/agent/prompt.js';
import { initSubagents } from '../src/agent/subagents.js';
import type { Origin } from '../src/agent/origin.js';

initSubagents();
setComposioToolsForTests(async () => []);
// There is no model endpoint in tests: the context budget must not try to look the model up.
setContextTokensForTests(null);

// The email rule is the default: every other test file runs with ALLOW_EMAIL_SEND=1, so this file
// turns it off for itself and puts whatever it found back afterwards.
const SAVED_ALLOW = process.env.ALLOW_EMAIL_SEND;
delete process.env.ALLOW_EMAIL_SEND;
let savedFetch: typeof fetch | null = null;

const M = 'COMPOSIO_MULTI_EXECUTE_TOOL';
/** Every Composio execute this process made; the seam is on the real execute path, not the tool list. */
let executes: { name: string; args: any }[] = [];
setComposioExecuteForTests(async (_userId, name, args) => {
  executes.push({ name, args });
  return { data: { ok: true }, resultType: 'completed' };
});

function seed(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });

/** Script the model and record every input it is given: the last step repeats so a resumed turn ends. */
function script(...steps: any[][]) {
  let i = 0;
  const seen: any[] = [];
  setModelCallForTests(async (_ctx, _tools, _system, _signal, _nudge, prepared) => {
    seen.push(prepared?.input ?? []);
    return { output: steps[Math.min(i++, steps.length - 1)] };
  });
  return seen;
}

const botQueue = (botId: string) => (isBotBusy(botId) ? new Promise<void>((resolve) => {
  const poll = () => (isBotBusy(botId) ? setTimeout(poll, 5) : resolve());
  poll();
}) : Promise.resolve());

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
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

const approvalsOf = (botId: string) => (db.prepare('SELECT * FROM approvals WHERE bot_id=? ORDER BY created_at').all(botId) as any[]);
const approvalCards = (botId: string) =>
  listRows(botId).filter((r) => r.kind === 'card' && (r.body as any).card === 'approval').map((r) => r.body as any);
const toolCallRows = (botId: string) => listRows(botId).filter((r) => r.kind === 'tool-call').map((r) => r.body as any);
const policiesOf = (userId: string) => (db.prepare('SELECT * FROM policies WHERE user_id=?').all(userId) as any[]);

function triggerFor(botId: string, origin: Origin): any {
  if (origin === 'self') return { type: 'system', text: 'go', origin: 'self' };
  if (origin === 'routine') return { type: 'routine', routineId: `r_${botId}`, name: 'Daily', prompt: 'do it' };
  return { type: 'user', text: 'do it' };
}

/** The output this call was given in the model input of a later step. */
const outputFor = (seen: any[][], callId: string): string | undefined => {
  for (const input of seen) for (const it of input) if (it?.type === 'function_call_output' && it.call_id === callId) return String(it.output);
  return undefined;
};

/** Serve the Composio catalog offline so an approval card can be built; returns the fetch to restore. */
function offlineCatalog(): typeof fetch {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: any) =>
    String(input).includes('/toolkits')
      ? new Response(JSON.stringify({ items: [{ slug: 'gmail', name: 'Gmail', meta: {} }] }), { headers: { 'content-type': 'application/json' } })
      : saved(input)) as typeof globalThis.fetch;
  return saved;
}

beforeEach(() => {
  // The rule is on for every test of this file, whatever the ambient environment says.
  delete process.env.ALLOW_EMAIL_SEND;
  savedFetch = offlineCatalog();
});

afterEach(async () => {
  if (savedFetch) globalThis.fetch = savedFetch;
  savedFetch = null;
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await botQueue(b.id);
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  executes = [];
  if (SAVED_ALLOW === undefined) delete process.env.ALLOW_EMAIL_SEND;
  else process.env.ALLOW_EMAIL_SEND = SAVED_ALLOW;
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM policies').run();
  db.prepare('DELETE FROM permission_rules').run();
  db.prepare('DELETE FROM inbox_items').run();
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) setPaused(u.id, false);
});

// ---------- the slug rule ----------

const SENDS = [
  'GMAIL_SEND_EMAIL', 'gmail_send_email', 'Gmail_Send_Email',
  'GMAIL_SEND_DRAFT', 'OUTLOOK_SEND_DRAFT', 'SENDGRID_SEND_EMAIL', 'MAILGUN_SEND_MESSAGE', 'RESEND_SEND_EMAIL',
  'GMAIL_REPLY_TO_THREAD', 'GMAIL_FORWARD_MESSAGE', 'OUTLOOK_REPLY_TO_THREAD',
  'GOOGLESUPER_SEND_EMAIL', 'GOOGLESUPER_REPLY_TO_THREAD', 'GOOGLESUPER_FORWARD_MESSAGE', 'GOOGLESUPER_SEND_DRAFT',
  'GMAIL_UPDATE_VACATION_SETTINGS', 'GOOGLESUPER_UPDATE_VACATION_SETTINGS', 'GMAIL_UPDATE_AUTO_FORWARDING', 'GOOGLESUPER_UPDATE_AUTO_FORWARDING',
];
const NOT_SENDS = [
  'GMAIL_CREATE_EMAIL_DRAFT', 'GMAIL_UPDATE_DRAFT', 'OUTLOOK_CREATE_DRAFT_REPLY', 'GMAIL_FETCH_EMAILS',
  'GMAIL_LIST_SEND_AS', 'SLACK_SEND_MESSAGE', 'GOOGLESUPER_CREATE_EMAIL_DRAFT', 'GMAIL_GET_EMAIL', 'GMAIL_SEARCH_EMAILS',
];

test('every send slug is blocked and every non-send slug is not, in any casing', () => {
  for (const s of SENDS) assert.equal(emailSendBlocked(s, {}), true, `${s} should be blocked`);
  for (const s of NOT_SENDS) assert.equal(emailSendBlocked(s, { recipient_email: 'a@b.test' }), false, `${s} should not be blocked`);
});

test('a mixed batch, an item under a later list key and a one-item batch are all blocked by their send', () => {
  assert.equal(emailSendBlocked(M, { tools: [{ tool_slug: 'GMAIL_LIST_LABELS', arguments: {} }, { tool_slug: 'GMAIL_SEND_EMAIL', arguments: {} }] }), true);
  assert.equal(emailSendBlocked(M, { actions: [{ tool_slug: 'GMAIL_FETCH_EMAILS', arguments: {} }, { tool_slug: 'gmail_send_email', arguments: {} }] }), true);
  assert.equal(emailSendBlocked(M, { tool_calls: [{ tool_slug: 'OUTLOOK_SEND_DRAFT', arguments: {} }] }), true);
  assert.equal(emailSendBlocked(M, { tools: [{ tool_slug: 'GMAIL_CREATE_EMAIL_DRAFT', arguments: {} }] }), false);
  assert.equal(emailSendBlocked(M, { tools: [] }), false, 'a batch with nothing in it sends nothing');
});

test('a runner inside a batch is scanned, and a runner that only reads is not', () => {
  const wb = (code: string) => ({ tool_slug: 'COMPOSIO_REMOTE_WORKBENCH', arguments: { code } });
  assert.equal(emailSendBlocked(M, { tools: [wb('await tools.GMAIL_SEND_EMAIL({to:"a@b.test"})')] }), true);
  assert.equal(emailSendBlocked(M, { tools: [wb('await tools.GMAIL_FETCH_EMAILS({})')] }), false);
  assert.equal(emailSendBlocked('COMPOSIO_REMOTE_WORKBENCH', { code: 'await tools.GMAIL_SEND_EMAIL({})' }), true);
  assert.equal(emailSendBlocked('COMPOSIO_REMOTE_WORKBENCH', { code: 'await tools.GMAIL_GET_EMAIL({})' }), false);
  assert.equal(emailSendBlocked('COMPOSIO_PROXY_EXECUTE', { endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/m1/send', method: 'POST' }), true);
  assert.equal(emailSendBlocked('COMPOSIO_PROXY_EXECUTE', { endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/m1', method: 'GET' }), false);
  assert.equal(emailSendBlocked('COMPOSIO_REMOTE_BASH_TOOL', { command: 'python3 -c "import smtplib"' }), true);
  assert.equal(emailSendBlocked('COMPOSIO_REMOTE_BASH_TOOL', { command: 'echo hello' }), false);
});

test('a batch whose shape is not understood is scanned over its raw arguments', () => {
  // The list sent as a JSON string: no parseable items, so the text itself decides.
  assert.equal(emailSendBlocked(M, { tools: '[{"tool_slug":"GMAIL_SEND_EMAIL","arguments":{}}]' }), true);
  assert.equal(emailSendBlocked(M, { tools: '[{"tool_slug":"GMAIL_FETCH_EMAILS","arguments":{}}]' }), false);
  // A slugless (non-object) element fails closed over the whole call.
  assert.equal(emailSendBlocked(M, { tools: ['GMAIL_SEND_EMAIL'] }), true);
  assert.equal(emailSendBlocked(M, { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS', arguments: {} }, 'GMAIL_SEND_EMAIL'] }), true);
  // Failing closed runs the scan: a shape error over text with no send in it is still not a send.
  assert.equal(emailSendBlocked(M, { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS', arguments: {} }, 'x'] }), false);
  // No list at all.
  assert.equal(emailSendBlocked(M, { recipient_email: 'a@b.test', body: 'GMAIL_SEND_EMAIL please' }), true);
});

test('ALLOW_EMAIL_SEND=1 turns the whole rule off, read at call time', () => {
  assert.equal(emailSendBlocked('GMAIL_SEND_EMAIL', {}), true);
  process.env.ALLOW_EMAIL_SEND = '1';
  try {
    assert.equal(emailSendBlocked('GMAIL_SEND_EMAIL', {}), false);
    assert.equal(emailSendBlocked(M, { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: {} }] }), false);
    assert.equal(emailSendBlocked('COMPOSIO_REMOTE_WORKBENCH', { code: 'GMAIL_SEND_EMAIL' }), false);
    assert.equal(policyFor('u_none', 'GMAIL_SEND_EMAIL', {}).decision, 'ask');
  } finally {
    delete process.env.ALLOW_EMAIL_SEND;
  }
  assert.equal(emailSendBlocked('GMAIL_SEND_EMAIL', {}), true);
});

// ---------- the gate ----------

for (const origin of ['user', 'routine', 'self'] as const) {
  test(`policyFor blocks a send in ${origin} origin behind an always_allow row and a matching always_allow rule`, () => {
    seed(`b_ep_${origin}`);
    const uid = `u_b_ep_${origin}`;
    db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,'GMAIL_SEND_EMAIL','always_allow')").run(uid);
    db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,'gmail_send_email','always_allow')").run(uid);
    db.prepare("INSERT INTO permission_rules(id,user_id,slug,account,recipient,mode,unattended,created_at) VALUES (?,?,'GMAIL_SEND_EMAIL','*','a@b.test','always_allow',1,?)")
      .run(`pr_ep_${origin}`, uid, now());
    const args = { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { recipient_email: 'a@b.test' } }] };
    assert.equal(policyFor(uid, 'GMAIL_SEND_EMAIL', { recipient_email: 'a@b.test' }, { origin }).decision, 'block');
    assert.equal(policyFor(uid, M, args, { origin }).decision, 'block');
    assert.equal(policyFor(uid, M, { tools: [{ tool_slug: 'GMAIL_CREATE_EMAIL_DRAFT', arguments: { recipient_email: 'a@b.test' } }] }, { origin }).decision, 'ask', 'a draft still asks');
  });
}

// ---------- runComposioTool is the second line of defence ----------

test('runComposioTool called with a send returns the draft instruction and executes nothing', async () => {
  const ctx: ToolCtx = { userId: 'u_x', botId: 'b_x', enqueueBotMessage: () => {}, depth: 0, origin: 'user' };
  const r = await runComposioTool(ctx, 'GMAIL_SEND_EMAIL', { recipient_email: 'a@b.test' });
  assert.equal(r.output, EMAIL_DRAFT_ONLY_OUTPUT);
  assert.equal(r.summary, 'Draft instead');
  assert.equal(executes.length, 0, 'Composio was never called');
  const ok = await runComposioTool(ctx, 'GMAIL_CREATE_EMAIL_DRAFT', { recipient_email: 'a@b.test' });
  assert.notEqual(ok.output, EMAIL_DRAFT_ONLY_OUTPUT);
  assert.equal(executes.length, 1, 'a draft does reach Composio');
});

// ---------- real turns ----------

for (const origin of ['user', 'routine', 'self'] as const) {
  test(`a real ${origin} turn with a send creates no approval, runs nothing and is told to draft`, async () => {
    const bot = `b_ep_turn_${origin}`;
    seed(bot);
    const seen = script([call('GMAIL_SEND_EMAIL', { recipient_email: 'a@b.test', subject: 'hi' }, 'c1')], [done]);
    await botQueue(bot);
    await enqueue(bot, triggerFor(bot, origin)).catch(() => undefined);
    await settled(bot);
    assert.equal(approvalsOf(bot).length, 0, 'no approval is created for a send');
    assert.equal(approvalCards(bot).length, 0, 'no approval card is created');
    assert.equal(executes.length, 0, 'Composio was not called');
    assert.equal(toolCallRows(bot).at(-1).status, 'denied');
    assert.equal(toolCallRows(bot).at(-1).summary, 'Draft instead');
    assert.equal(outputFor(seen, 'c1'), EMAIL_DRAFT_ONLY_OUTPUT, String(outputFor(seen, 'c1')));
    assert.equal(seen.length, 2, 'the turn continues with the model');
  });
}

test('a blocked send does not stop the other calls of its batch', async () => {
  seed('b_ep_batch');
  const seen = script(
    [
      call('GMAIL_SEND_EMAIL', { recipient_email: 'a@b.test' }, 'c1'),
      call('GMAIL_LIST_LABELS', {}, 'c2'),
    ],
    [done],
  );
  await botQueue('b_ep_batch');
  await enqueue('b_ep_batch', { type: 'user', text: 'do it' }).catch(() => undefined);
  await settled('b_ep_batch');
  assert.equal(outputFor(seen, 'c1'), EMAIL_DRAFT_ONLY_OUTPUT);
  assert.equal(outputFor(seen, 'c2'), JSON.stringify({ ok: true }), 'the allowed call still ran');
  assert.equal(executes.some((e) => e.name === 'GMAIL_LIST_LABELS'), true);
  assert.equal(executes.some((e) => e.name === 'GMAIL_SEND_EMAIL'), false, 'the send never ran');
});

/** A send approval created while the rule was off, then answered with the rule back on. */
async function pendingSend(bot: string, id: string) {
  process.env.ALLOW_EMAIL_SEND = '1';
  const before = new Set(approvalsOf(bot).map((r) => r.id));
  const fresh = () => approvalsOf(bot).find((r) => !before.has(r.id));
  script([call('GMAIL_SEND_EMAIL', { recipient_email: 'a@b.test' }, id)], [done]);
  await botQueue(bot);
  const turn = enqueue(bot, { type: 'user', text: 'do it' });
  await waitFor(() => !!fresh());
  await turn.catch(() => undefined);
  delete process.env.ALLOW_EMAIL_SEND;
  return fresh()!;
}

for (const answer of ['allow', 'always'] as const) {
  test(`a send approved after the rule came back runs nothing, with an ${answer} answer`, async () => {
    const bot = `b_ep_resume_${answer}`;
    seed(bot);
    const ap = await pendingSend(bot, 'c1');
    assert.equal(ap.status, 'pending');
    assert.equal(executes.length, 0);
    resolveApproval(`u_${bot}`, ap.id, answer);
    await settled(bot);
    assert.equal(executes.length, 0, 'the approved send never ran');
    assert.equal(toolCallRows(bot).at(-1).status, 'denied');
    assert.equal(toolCallRows(bot).at(-1).summary, 'Draft instead');
    const seen = (db.prepare('SELECT item FROM llm_items WHERE bot_id=? ORDER BY idx').all(bot) as any[]).map((r) => r.item);
    assert.ok(seen.some((s) => String(s).includes(EMAIL_DRAFT_ONLY_OUTPUT)), 'the output the model gets is the draft instruction');
    if (answer === 'always') {
      assert.equal(policiesOf(`u_${bot}`).length, 0, 'Always allow on a send writes no policy row');
      assert.equal(approvalCards(bot).find((c) => c.approvalId === ap.id)!.status, 'allowed');
    }
  });
}

test('Always allow on a send batch writes no policy row and the batch still continues', async () => {
  seed('b_ep_always');
  process.env.ALLOW_EMAIL_SEND = '1';
  script([call('GMAIL_SEND_EMAIL', { recipient_email: 'a@b.test' }, 'c1'), call('GMAIL_LIST_LABELS', {}, 'c2')], [done]);
  await botQueue('b_ep_always');
  const turn = enqueue('b_ep_always', { type: 'user', text: 'do it' });
  await waitFor(() => approvalsOf('b_ep_always').length === 1);
  await turn.catch(() => undefined);
  delete process.env.ALLOW_EMAIL_SEND;
  const ap = approvalsOf('b_ep_always')[0];
  resolveApproval('u_b_ep_always', ap.id, 'always');
  await settled('b_ep_always');
  assert.equal(policiesOf('u_b_ep_always').length, 0, 'no policy row for a send');
  assert.equal(executes.some((e) => e.name === 'GMAIL_LIST_LABELS'), true, 'the rest of the batch ran');
  assert.equal(executes.some((e) => e.name === 'GMAIL_SEND_EMAIL'), false);
});

// ---------- draft creation is untouched ----------

test('a draft-creation call still reaches its normal approval and runs once allowed', async () => {
  seed('b_ep_draft');
  const before = new Set(approvalsOf('b_ep_draft').map((r) => r.id));
  const fresh = () => approvalsOf('b_ep_draft').find((r) => !before.has(r.id));
  script([call(M, { tools: [{ tool_slug: 'GMAIL_CREATE_EMAIL_DRAFT', arguments: { recipient_email: 'a@b.test', subject: 'hi' } }] }, 'c1')], [done]);
  await botQueue('b_ep_draft');
  const turn = enqueue('b_ep_draft', { type: 'user', text: 'do it' });
  await waitFor(() => !!fresh());
  await turn.catch(() => undefined);
  const ap = fresh()!;
  assert.ok(ap, 'the draft asks for approval');
  assert.equal(ap.status, 'pending');
  resolveApproval('u_b_ep_draft', ap.id, 'allow');
  await settled('b_ep_draft');
  assert.equal(executes.length, 1);
  assert.equal(executes[0].name, M);
});

// ---------- the prompt ----------

test('the system prompt tells the Bot never to send email, by any route', async () => {
  seed('b_ep_prompt');
  const p = await systemPrompt('u_b_ep_prompt', 'b_ep_prompt');
  assert.ok(p.includes('Never send email on the user\'s behalf'), p.slice(0, 400));
  assert.ok(/in the finding when you are told not to change anything/.test(p), 'scan turns keep drafting in the finding');
  assert.ok(/clicking Send in a browser/.test(p), 'the browser route is named');
  assert.ok(/coding agent/.test(p), 'coding agents are named');
});