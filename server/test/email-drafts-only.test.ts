import { test, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { listRows } from '../src/store.js';
import { enqueue, isBotBusy, resolveApproval, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { EMAIL_COMPOSIO_RUNNER_OUTPUT, EMAIL_DRAFT_ONLY_OUTPUT, emailBlock, emailBlockKind, emailKeyBlocked, emailSendBlocked } from '../src/email-policy.js';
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
  'GMAIL_CREATE_FILTER', 'GOOGLESUPER_CREATE_FILTER', 'GMAIL_UPDATE_FILTER', 'GOOGLESUPER_UPDATE_FILTER',
  'OUTLOOK_CREATE_EMAIL_RULE', 'OUTLOOK_UPDATE_EMAIL_RULE', 'OUTLOOK_UPDATE_MAILBOX_SETTINGS',
];
const NOT_SENDS = [
  'GMAIL_CREATE_EMAIL_DRAFT', 'GMAIL_UPDATE_DRAFT', 'OUTLOOK_CREATE_DRAFT_REPLY', 'GMAIL_FETCH_EMAILS',
  'GMAIL_LIST_SEND_AS', 'SLACK_SEND_MESSAGE', 'GOOGLESUPER_CREATE_EMAIL_DRAFT', 'GMAIL_GET_EMAIL', 'GMAIL_SEARCH_EMAILS',
  'OUTLOOK_CREATE_FILTER', 'SLACK_CREATE_FILTER',
];

// Per-kit blocked send slugs.
const NEW_KIT_SENDS = [
  'POSTMARK_SEND_EMAIL', 'POSTMARK_SEND_EMAIL_BATCH', 'POSTMARK_REPLY_TO_MESSAGE', 'POSTMARK_FORWARD_MESSAGE',
  'MAILCHIMP_SEND_EMAIL', 'MAILCHIMP_TRANSACTIONAL_SEND_EMAIL', 'MAILCHIMP_SEND_CAMPAIGN', 'MAILCHIMP_REPLY_TO_MESSAGE',
  'MANDRILL_SEND_EMAIL', 'MANDRILL_REPLY_TO_MESSAGE', 'MANDRILL_FORWARD_MESSAGE',
  'FRONT_SEND_MESSAGE', 'FRONT_REPLY_TO_MESSAGE', 'FRONT_FORWARD_MESSAGE',
  'FRONT_CREATE_MESSAGE', 'FRONT_CREATE_MESSAGE_REPLY',
];
// Per-kit read-only and draft slugs that stay allowed.
const NEW_KIT_READS = [
  'POSTMARK_LIST_MESSAGES', 'POSTMARK_GET_MESSAGE', 'POSTMARK_SEARCH_MESSAGES', 'POSTMARK_CREATE_DRAFT',
  'MAILCHIMP_LIST_TEMPLATES', 'MAILCHIMP_GET_TEMPLATE', 'MAILCHIMP_GET_CAMPAIGN_REPORT', 'MAILCHIMP_LIST_CAMPAIGNS',
  'MAILCHIMP_CREATE_DRAFT',
  'MANDRILL_LIST_MESSAGES', 'MANDRILL_GET_MESSAGE', 'MANDRILL_CREATE_DRAFT',
  'FRONT_LIST_CONVERSATIONS', 'FRONT_GET_CONVERSATION', 'FRONT_CREATE_DRAFT', 'FRONT_GET_MESSAGE', 'FRONT_SEARCH_CONVERSATIONS',
];

test('send, reply, forward and campaign-send slugs of Postmark, Mailchimp, Mandrill and Front are blocked', () => {
  for (const s of NEW_KIT_SENDS) assert.equal(emailSendBlocked(s, {}), true, `${s} should be blocked`);
  for (const s of NEW_KIT_READS) assert.equal(emailSendBlocked(s, {}), false, `${s} should not be blocked`);
});

test('multi-execute batches with new-kit sends are blocked; read/draft items are not', () => {
  assert.equal(
    emailBlockKind(M, { tools: [{ tool_slug: 'POSTMARK_SEND_EMAIL', arguments: {} }, { tool_slug: 'FRONT_LIST_CONVERSATIONS', arguments: {} }] }),
    'send',
  );
  assert.equal(emailBlockKind(M, { tools: [{ tool_slug: 'MAILCHIMP_SEND_CAMPAIGN', arguments: {} }] }), 'send');
  assert.equal(
    emailBlockKind(M, { tools: [{ tool_slug: 'POSTMARK_LIST_MESSAGES', arguments: {} }, { tool_slug: 'MANDRILL_CREATE_DRAFT', arguments: {} }] }),
    null,
  );
});

test('every send slug is blocked and every non-send slug is not, in any casing', () => {
  for (const s of SENDS) assert.equal(emailSendBlocked(s, {}), true, `${s} should be blocked`);
  for (const s of NOT_SENDS) assert.equal(emailSendBlocked(s, { recipient_email: 'a@b.test' }), false, `${s} should not be blocked`);
});

test('a mixed batch, an item under a later list key and a one-item batch are all blocked by their send', () => {
  assert.equal(emailBlockKind(M, { tools: [{ tool_slug: 'GMAIL_LIST_LABELS', arguments: {} }, { tool_slug: 'GMAIL_SEND_EMAIL', arguments: {} }] }), 'send');
  assert.equal(emailBlockKind(M, { actions: [{ tool_slug: 'GMAIL_FETCH_EMAILS', arguments: {} }, { tool_slug: 'gmail_send_email', arguments: {} }] }), 'send');
  assert.equal(emailBlockKind(M, { tool_calls: [{ tool_slug: 'OUTLOOK_SEND_DRAFT', arguments: {} }] }), 'send');
  assert.equal(emailBlockKind(M, { tools: [{ tool_slug: 'GMAIL_CREATE_EMAIL_DRAFT', arguments: {} }] }), null);
  assert.equal(emailBlockKind(M, { tools: [{ tool_slug: 'COMPOSIO_SEARCH_TOOLS', arguments: {} }] }), null, 'a discovery item blocks nothing');
});

test('a code-running COMPOSIO tool is blocked whatever its arguments say', () => {
  const wb = (code: string) => ({ tool_slug: 'COMPOSIO_REMOTE_WORKBENCH', arguments: { code } });
  assert.equal(emailBlockKind(M, { tools: [wb('await tools.GMAIL_SEND_EMAIL({to:"a@b.test"})')] }), 'runner');
  assert.equal(emailBlockKind(M, { tools: [wb('await tools.GMAIL_FETCH_EMAILS({})')] }), 'runner', 'a runner that only reads is still off');
  assert.equal(emailBlockKind('COMPOSIO_REMOTE_WORKBENCH', { code: 'await tools.GMAIL_SEND_EMAIL({})' }), 'runner');
  assert.equal(emailBlockKind('COMPOSIO_REMOTE_WORKBENCH', { code: 'await tools.GMAIL_GET_EMAIL({})' }), 'runner');
  assert.equal(emailBlockKind('COMPOSIO_PROXY_EXECUTE', { endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/m1/send', method: 'POST' }), 'runner');
  assert.equal(emailBlockKind('COMPOSIO_PROXY_EXECUTE', { endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/m1', method: 'GET' }), 'runner');
  assert.equal(emailBlockKind('COMPOSIO_REMOTE_BASH_TOOL', { command: 'echo hello' }), 'runner');
  assert.equal(emailBlockKind('COMPOSIO_SOME_FUTURE_RUNNER', { anything: 1 }), 'runner');
  assert.equal(emailBlockKind('COMPOSIO_SEARCH_TOOLS', {}), null);
  assert.equal(emailBlockKind('COMPOSIO_GET_TOOL_SCHEMAS', {}), null);
});

test('a plain tool batch whose arguments only mention a send-like name is not blocked', () => {
  // The old text scan read a variable named `send_email_later` as a send; the slug rule does not.
  assert.equal(emailBlockKind(M, { tools: [{ tool_slug: 'GMAIL_LIST_LABELS', arguments: { reminder: 'send_email_later' } }] }), null);
  assert.equal(emailSendBlocked('GMAIL_LIST_LABELS', { note: 'send_email_later' }), false);
});

test('a batch whose shape cannot be fully read is blocked as a runner, whatever it holds', () => {
  // The list sent as a JSON string, with and without unicode escapes: not an array, so not readable.
  assert.equal(emailBlockKind(M, { tools: '[{"tool_slug":"GMAIL_SEND_EMAIL","arguments":{}}]' }), 'runner');
  assert.equal(emailBlockKind(M, { tools: '[{"tool_slug":"GMAIL\\u0053END_EMAIL","arguments":{}}]' }), 'runner');
  assert.equal(emailBlockKind(M, { tools: '[{"tool_slug":"GMAIL_FETCH_EMAILS","arguments":{}}]' }), 'runner', 'a readable-looking string still fails closed');
  // A list key whose value is an object, not an array.
  assert.equal(emailBlockKind(M, { tools: { tool_slug: 'GMAIL_SEND_EMAIL', arguments: {} } }), 'runner');
  // An empty list, a slugless (non-object) element, and no list at all.
  assert.equal(emailBlockKind(M, { tools: [] }), 'runner');
  assert.equal(emailBlockKind(M, { tools: ['GMAIL_SEND_EMAIL'] }), 'runner');
  assert.equal(emailBlockKind(M, { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS', arguments: {} }, 'x'] }), 'runner');
  assert.equal(emailBlockKind(M, { tools: [{ tool_slug: '  ', arguments: {} }] }), 'runner', 'a blank slug reads as no slug');
  assert.equal(emailBlockKind(M, { tools: [{ tool_slug: 5, arguments: {} }] }), 'runner', 'a numeric slug is not a slug');
  assert.equal(emailBlockKind(M, { tools: [{ tool_slug: { slug: 'GMAIL_FETCH_EMAILS' }, arguments: {} }] }), 'runner', 'an object slug is not a slug');
  assert.equal(emailBlockKind(M, { recipient_email: 'a@b.test', body: 'GMAIL_SEND_EMAIL please' }), 'runner');
});

test('a nested multi-execute item is a runner: a batch inside a batch is blocked by its shape, not its content', () => {
  const inner = { tool_slug: M, arguments: { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: {} }] } };
  assert.equal(emailBlockKind(M, { tools: [inner] }), 'runner');
  assert.equal(emailSendBlocked(M, { tools: [inner] }), true);
});

test('emailBlock gives sends the draft instruction and code-running tools the runner text', () => {
  assert.deepEqual(emailBlock('GMAIL_SEND_EMAIL', {}), { output: EMAIL_DRAFT_ONLY_OUTPUT, summary: 'Draft instead' });
  assert.deepEqual(emailBlock('COMPOSIO_REMOTE_WORKBENCH', { code: 'x' }), { output: EMAIL_COMPOSIO_RUNNER_OUTPUT, summary: 'Not run' });
  assert.deepEqual(emailBlock(M, { tools: [] }), { output: EMAIL_COMPOSIO_RUNNER_OUTPUT, summary: 'Not run' });
  assert.equal(emailBlock('GMAIL_CREATE_EMAIL_DRAFT', {}), null);
  assert.equal(emailBlock('COMPOSIO_SEARCH_TOOLS', {}), null);
});

test('a policy key for a send or a code-running tool never gets a standing row; a batch key does', () => {
  assert.equal(emailKeyBlocked('GMAIL_SEND_EMAIL'), true);
  assert.equal(emailKeyBlocked('gmail_send_email'), true);
  assert.equal(emailKeyBlocked('COMPOSIO_REMOTE_WORKBENCH'), true);
  assert.equal(emailKeyBlocked('COMPOSIO_PROXY_EXECUTE'), true);
  assert.equal(emailKeyBlocked('GMAIL_CREATE_EMAIL_DRAFT'), false);
  assert.equal(emailKeyBlocked('COMPOSIO_MULTI_EXECUTE_TOOL'), false, 'a pure-draft batch may keep its row');
  assert.equal(emailKeyBlocked('COMPOSIO_SEARCH_TOOLS'), false);
});

test('ALLOW_EMAIL_SEND=1 turns the whole rule off, read at call time', () => {
  assert.equal(emailSendBlocked('GMAIL_SEND_EMAIL', {}), true);
  process.env.ALLOW_EMAIL_SEND = '1';
  try {
    assert.equal(emailSendBlocked('GMAIL_SEND_EMAIL', {}), false);
    assert.equal(emailSendBlocked(M, { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: {} }] }), false);
    assert.equal(emailSendBlocked('COMPOSIO_REMOTE_WORKBENCH', { code: 'GMAIL_SEND_EMAIL' }), false);
    assert.equal(emailKeyBlocked('GMAIL_SEND_EMAIL'), false, 'with the switch on, a send may keep its row');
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

test('policyFor blocks a code-running tool even behind an always_allow row and a matching rule', () => {
  seed('b_ep_runner_gate');
  const uid = 'u_b_ep_runner_gate';
  db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,'COMPOSIO_PROXY_EXECUTE','always_allow')").run(uid);
  db.prepare("INSERT INTO permission_rules(id,user_id,slug,account,recipient,mode,unattended,created_at) VALUES (?,?,'COMPOSIO_PROXY_EXECUTE','*','','always_allow',1,?)")
    .run('pr_ep_runner_gate', uid, now());
  for (const origin of ['user', 'routine', 'self'] as const) {
    assert.equal(policyFor(uid, 'COMPOSIO_PROXY_EXECUTE', { endpoint: '/send', method: 'POST' }, { origin }).decision, 'block');
    assert.equal(policyFor(uid, 'COMPOSIO_REMOTE_WORKBENCH', { code: 'x' }, { origin }).decision, 'block');
  }
  assert.notEqual(policyFor(uid, 'COMPOSIO_SEARCH_TOOLS', {}, { origin: 'user' }).decision, 'block', 'discovery stays reachable');
});

// ---------- runComposioTool is the second line of defence ----------

test('runComposioTool called with a send or a runner returns its instruction and executes nothing', async () => {
  const ctx: ToolCtx = { userId: 'u_x', botId: 'b_x', enqueueBotMessage: () => {}, depth: 0, origin: 'user' };
  const r = await runComposioTool(ctx, 'GMAIL_SEND_EMAIL', { recipient_email: 'a@b.test' });
  assert.equal(r.output, EMAIL_DRAFT_ONLY_OUTPUT);
  assert.equal(r.summary, 'Draft instead');
  const wb = await runComposioTool(ctx, 'COMPOSIO_REMOTE_WORKBENCH', { code: 'await tools.GMAIL_SEND_EMAIL({})' });
  assert.equal(wb.output, EMAIL_COMPOSIO_RUNNER_OUTPUT);
  assert.equal(wb.summary, 'Not run');
  assert.equal(executes.length, 0, 'Composio was never called');
  const ok = await runComposioTool(ctx, 'GMAIL_CREATE_EMAIL_DRAFT', { recipient_email: 'a@b.test' });
  assert.notEqual(ok.output, EMAIL_DRAFT_ONLY_OUTPUT);
  assert.equal(executes.length, 1, 'a draft does reach Composio');
});

// ---------- real turns ----------

/** A real turn whose single call is blocked: no approval, nothing executed, and the model is told why. */
async function blockedTurn(bot: string, name: string, args: any): Promise<string | undefined> {
  seed(bot);
  const seen = script([call(name, args, 'c1')], [done]);
  await botQueue(bot);
  await enqueue(bot, { type: 'user', text: 'do it' }).catch(() => undefined);
  await settled(bot);
  assert.equal(approvalsOf(bot).length, 0, 'no approval is created');
  assert.equal(approvalCards(bot).length, 0, 'no approval card is created');
  assert.equal(executes.length, 0, 'Composio was not called');
  assert.equal(toolCallRows(bot).at(-1).status, 'denied');
  return outputFor(seen, 'c1');
}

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

test('a real turn with workbench code that names a send at the start of a line runs nothing', async () => {
  const out = await blockedTurn('b_ep_wb_line', 'COMPOSIO_REMOTE_WORKBENCH', {
    code: 'GMAIL_SEND_EMAIL\nconst reminder = "send_email_later";\nawait tools.GMAIL_SEND_EMAIL({ to: "a@b.test" });\n',
  });
  assert.equal(out, EMAIL_COMPOSIO_RUNNER_OUTPUT, String(out));
  assert.equal(toolCallRows('b_ep_wb_line').at(-1).summary, 'Not run');
});

test('a real turn with remote bash running sendmail runs nothing', async () => {
  const out = await blockedTurn('b_ep_bash', 'COMPOSIO_REMOTE_BASH_TOOL', { command: 'cd /tmp\nsendmail -t < mail.eml' });
  assert.equal(out, EMAIL_COMPOSIO_RUNNER_OUTPUT, String(out));
});

test('a real turn with a proxy send endpoint runs nothing, with and without an always_allow row', async () => {
  const args = { endpoint: '/v1.0/me/messages/AAMkAGI2THVSAAA=/send', method: 'POST' };
  assert.equal(await blockedTurn('b_ep_proxy', 'COMPOSIO_PROXY_EXECUTE', args), EMAIL_COMPOSIO_RUNNER_OUTPUT);
  seed('b_ep_proxy_row');
  db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,'COMPOSIO_PROXY_EXECUTE','always_allow')").run('u_b_ep_proxy_row');
  const seen = script([call('COMPOSIO_PROXY_EXECUTE', args, 'c1')], [done]);
  await botQueue('b_ep_proxy_row');
  await enqueue('b_ep_proxy_row', { type: 'user', text: 'do it' }).catch(() => undefined);
  await settled('b_ep_proxy_row');
  assert.equal(executes.length, 0, 'the always_allow row does not lift the block');
  assert.equal(approvalsOf('b_ep_proxy_row').length, 0);
  assert.equal(outputFor(seen, 'c1'), EMAIL_COMPOSIO_RUNNER_OUTPUT);
});

test('a real turn with a batch nested in a batch runs nothing', async () => {
  const out = await blockedTurn('b_ep_nested', M, {
    tools: [{ tool_slug: M, arguments: { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { recipient_email: 'a@b.test' } }] } }],
  });
  assert.equal(out, EMAIL_COMPOSIO_RUNNER_OUTPUT, String(out));
});

test('a real turn whose batch list is a JSON string runs nothing', async () => {
  const out = await blockedTurn('b_ep_json', M, { tools: '[{"tool_slug":"GMAIL_SEND_EMAIL","arguments":{}}]' });
  assert.equal(out, EMAIL_COMPOSIO_RUNNER_OUTPUT, String(out));
});

test('a real turn with a filter that can auto-forward runs nothing', async () => {
  const out = await blockedTurn('b_ep_filter', 'GMAIL_CREATE_FILTER', { criteria: { from: 'a@b.test' } });
  assert.equal(out, EMAIL_DRAFT_ONLY_OUTPUT, String(out));
});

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

test('Always allow on a draft batch keeps a standing row for the draft tool', async () => {
  seed('b_ep_draft_always');
  const before = new Set(approvalsOf('b_ep_draft_always').map((r) => r.id));
  const fresh = () => approvalsOf('b_ep_draft_always').find((r) => !before.has(r.id));
  script([call(M, { tools: [{ tool_slug: 'GMAIL_CREATE_EMAIL_DRAFT', arguments: { recipient_email: 'a@b.test' } }] }, 'c1')], [done]);
  await botQueue('b_ep_draft_always');
  const turn = enqueue('b_ep_draft_always', { type: 'user', text: 'do it' });
  await waitFor(() => !!fresh());
  await turn.catch(() => undefined);
  resolveApproval('u_b_ep_draft_always', fresh()!.id, 'always');
  await settled('b_ep_draft_always');
  const rows = policiesOf('u_b_ep_draft_always');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tool, 'GMAIL_CREATE_EMAIL_DRAFT', 'a draft is not a send: its row stays');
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

test('the email bullet follows ALLOW_EMAIL_SEND: present with the switch off, gone with it set to 1', async () => {
  seed('b_ep_prompt_switch');
  delete process.env.ALLOW_EMAIL_SEND;
  const off = await systemPrompt('u_b_ep_prompt_switch', 'b_ep_prompt_switch');
  assert.ok(off.includes('Never send email on the user\'s behalf'), 'the bullet is there with the switch off');
  process.env.ALLOW_EMAIL_SEND = '1';
  try {
    const on = await systemPrompt('u_b_ep_prompt_switch', 'b_ep_prompt_switch');
    assert.ok(!on.includes('Never send email'), 'the bullet is gone with the switch on');
    assert.ok(!on.includes('GMAIL_CREATE_EMAIL_DRAFT'), 'the draft example goes with the rule');
    assert.ok(on.includes('- Use ask_user for real decisions only.'), 'the bullet after it stays');
    assert.ok(on.includes("Some actions need the user's approval"), 'the bullet before it stays');
  } finally {
    delete process.env.ALLOW_EMAIL_SEND;
  }
  const offAgain = await systemPrompt('u_b_ep_prompt_switch', 'b_ep_prompt_switch');
  assert.ok(offAgain.includes('Never send email on the user\'s behalf'), 'the bullet is back with the switch off');
});