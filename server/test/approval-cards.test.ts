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

/**
 * Run one turn of `origin` that asks for one `name` call, and return the approval it leaves pending.
 */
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

/** Run one user turn that asks for one call made up of a batch: every item asks, so no parallel head runs. */
async function askBatch(botId: string, items: { tool_slug: string; account?: string }[]) {
  return askTool(botId, 'user', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: items });
}

/** What an "always" answer stores: the policy rows the approval's tool column writes, keyed by tool. */
function policyRowsWritten(userId: string): string[] {
  return (db.prepare('SELECT tool FROM policies WHERE user_id=?').all(userId) as any[]).map((p) => p.tool);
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

test('an approval covering two tools names no single tool: its card carries every key an "always" grant would store', async () => {
  seed('b_ac_batch');
  const ap = await askBatch('b_ac_batch', [{ tool_slug: 'GMAIL_SEND_EMAIL' }, { tool_slug: 'SLACK_SEND_MESSAGE' }]);
  const card = approvalCards('b_ac_batch').find((c) => c.approvalId === ap.id)!;
  assert.deepEqual(card.keys, ['GMAIL_SEND_EMAIL', 'SLACK_SEND_MESSAGE']);
  assert.equal(card.tool, '', 'a card covering two tools names neither: one tool of the batch would misdescribe the grant');
  assert.equal(card.alwaysLabel, undefined, 'a card that names no single tool carries no grant label');
  assert.equal(ap.tool, 'GMAIL_SEND_EMAIL,SLACK_SEND_MESSAGE', 'the approval row lists every key the grant would store, so the resolve-time decision sees them all');
});

test('a single-tool approval carries its one key and no keys list on its card', async () => {
  seed('b_ac_single');
  const ap = await askUntil('b_ac_single', 'user', { to: 'a@b.test', subject: 'hi', body: 'x' });
  const card = approvalCards('b_ac_single').find((c) => c.approvalId === ap.id)!;
  assert.equal(card.keys, undefined, 'one tool needs no key list: the card already names the tool');
  assert.equal(card.tool, 'GMAIL_SEND_EMAIL', 'the card names the single tool the grant would store');
  assert.equal(card.alwaysLabel, 'Gmail send email', 'the card carries the label "Always allow" offers, ready to render');
  assert.equal(ap.tool, 'GMAIL_SEND_EMAIL');
});

test('a card naming one tool and account stores exactly that key, so "Always allow" allows exactly the named call', async () => {
  seed('b_ac_named');
  // Both write items name the same tool and account: one policy key covers both, so the card can name it.
  const ap = await askBatch('b_ac_named', [
    { tool_slug: 'GMAIL_SEND_EMAIL', account: 'work' },
    { tool_slug: 'GMAIL_SEND_EMAIL', account: 'work' },
  ]);
  const card = approvalCards('b_ac_named').find((c) => c.approvalId === ap.id)!;
  assert.equal(card.tool, 'GMAIL_SEND_EMAIL@work', 'the card names the tool and the account');
  assert.equal(card.alwaysLabel, 'Gmail send email on the work account', 'the label names the tool and the account the grant stores');
  assert.equal(card.keys, undefined, 'one key needs no key list');
  assert.equal(ap.tool, 'GMAIL_SEND_EMAIL@work');
  resolveApproval(`u_b_ac_named`, ap.id, 'always');
  assert.deepEqual(policyRowsWritten('u_b_ac_named'), ['GMAIL_SEND_EMAIL@work'], 'the standing permission covers exactly what the card named');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(ap.id)!.status, 'always');
});

test('a batch whose items name different tools and accounts never names a single tool under "Always allow"', async () => {
  seed('b_ac_split');
  const ap = await askBatch('b_ac_split', [
    { tool_slug: 'GMAIL_SEND_EMAIL', account: 'work' },
    { tool_slug: 'GMAIL_SEND_EMAIL', account: 'personal' },
  ]);
  const card = approvalCards('b_ac_split').find((c) => c.approvalId === ap.id)!;
  assert.deepEqual(card.keys, ['GMAIL_SEND_EMAIL@work', 'GMAIL_SEND_EMAIL@personal'], 'both account rows are named');
  assert.equal(card.tool, '', 'one account would misdescribe the grant: the card names neither alone');
  assert.equal(ap.tool, 'GMAIL_SEND_EMAIL@work,GMAIL_SEND_EMAIL@personal', 'the approval row lists every key the grant would store');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(ap.id)!.status, 'pending', 'the multi-key card is still pending');
});

test('a batch of a read-only and a write item names the write item, the one the grant stores', async () => {
  seed('b_ac_mixed');
  const ap = await askBatch('b_ac_mixed', [{ tool_slug: 'GMAIL_FETCH_EMAILS' }, { tool_slug: 'GMAIL_SEND_EMAIL' }]);
  const card = approvalCards('b_ac_mixed').find((c) => c.approvalId === ap.id)!;
  assert.equal(card.keys, undefined, 'only the one write key is a grant key');
  assert.equal(card.tool, 'GMAIL_SEND_EMAIL');
  resolveApproval('u_b_ac_mixed', ap.id, 'always');
  assert.deepEqual(policyRowsWritten('u_b_ac_mixed'), ['GMAIL_SEND_EMAIL'], 'the read item needs no permission and is never stored');
  assert.ok(card.title.toLowerCase().includes('send'), `the card title names the write item: ${card.title}`);
  assert.ok(!card.title.toLowerCase().includes('fetch'), `the card title must not name the read item as if it were the grant: ${card.title}`);
});

test('a rule ask over a batch names no single tool, and a later "always" is a one-off allow that stores nothing', async () => {
  seed('b_ac_rule');
  // A needs_approval rule over one slug makes the card a rule ask whose base keys span both tools.
  const rid = `pr_ux22_${Math.random().toString(36).slice(2)}`;
  db.prepare('INSERT INTO permission_rules(id,user_id,slug,account,recipient,mode,unattended,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(rid, 'u_b_ac_rule', 'GMAIL_SEND_EMAIL', '*', '*', 'needs_approval', 0, now());
  const ap = await askBatch('b_ac_rule', [{ tool_slug: 'GMAIL_SEND_EMAIL', account: 'work' }, { tool_slug: 'SLACK_SEND_MESSAGE' }]);
  const card = approvalCards('b_ac_rule').find((c) => c.approvalId === ap.id)!;
  assert.deepEqual(card.keys, ['GMAIL_SEND_EMAIL@work', 'SLACK_SEND_MESSAGE'], 'the card carries every key the grant would store');
  assert.equal(card.tool, '', 'a multi-key card names no single tool');
  assert.equal(ap.tool, 'GMAIL_SEND_EMAIL@work,SLACK_SEND_MESSAGE', 'the approval row lists every key the grant would store');
  resolveApproval('u_b_ac_rule', ap.id, 'always');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(ap.id)!.status, 'allowed', 'a multi-key card names no single tool: its "always" is a one-off allow');
  assert.deepEqual(policyRowsWritten('u_b_ac_rule'), [], 'no standing row is written for a card that names no single tool');
  db.prepare('DELETE FROM permission_rules WHERE id=?').run(rid);
});

test('a multi-key card answered "always" becomes a one-off allow that writes no standing row', async () => {
  seed('b_ac_multikey');
  const ap = await askBatch('b_ac_multikey', [{ tool_slug: 'GMAIL_SEND_EMAIL' }, { tool_slug: 'SLACK_SEND_MESSAGE' }]);
  const card = approvalCards('b_ac_multikey').find((c) => c.approvalId === ap.id)!;
  assert.equal(card.tool, '', 'the card names no single tool, so the UI never offers it a grant');
  resolveApproval('u_b_ac_multikey', ap.id, 'always');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(ap.id)!.status, 'allowed', 'the "always" is downgraded: there is no single grant the card could describe');
  assert.deepEqual(policyRowsWritten('u_b_ac_multikey'), [], 'no standing row is written for a card that names no single tool');
});

test('a coding-agent shell ask names no tool: its "always" is a one-off allow that stores nothing', async () => {
  seed('b_ac_shell');
  const ap = await askTool('b_ac_shell', 'user', 'shell', { command: 'claude -p "fix the tests"' });
  const card = approvalCards('b_ac_shell').find((c) => c.approvalId === ap.id)!;
  assert.equal(card.tool, '', 'the gate asks again whatever a stored row says: the card names no tool a grant could store');
  assert.equal(card.keys, undefined, 'a card that names no tool carries no keys list');
  assert.equal(card.alwaysLabel, undefined, 'a card that names no tool carries no grant label');
  assert.equal(ap.tool, '', 'the approval row stores no key, so "always" can never write one');
  resolveApproval('u_b_ac_shell', ap.id, 'always');
  assert.deepEqual(policyRowsWritten('u_b_ac_shell'), [], 'no standing row is written: the gate would ask again whatever the row said');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(ap.id)!.status, 'allowed', 'the "always" is downgraded to a one-off allow');
});

test('a coding delegation ask names the one tool it asks about', async () => {
  seed('b_ac_delegate');
  const ap = await askTool('b_ac_delegate', 'user', 'delegate_coding_task', { executor: 'codex' });
  const card = approvalCards('b_ac_delegate').find((c) => c.approvalId === ap.id)!;
  assert.equal(card.tool, 'delegate_coding_task', 'the card names the delegation the gate asks about');
  assert.equal(card.keys, undefined, 'the delegation is one tool: no key list');
  assert.equal(ap.tool, 'delegate_coding_task', 'the approval row stores the key the grant would write');
});

test('a self ask names the tool it asks about while its row stays empty', async () => {
  seed('b_ac_self');
  const before = new Set(approvalsOf('b_ac_self').map((r) => r.id));
  script([call('remember', { text: 'a' }, 'c1')], [done]);
  await botQueue('b_ac_self');
  const turn = enqueue('b_ac_self', { type: 'system', text: 'go', origin: 'self' });
  await waitFor(() => approvalsOf('b_ac_self').some((r) => !before.has(r.id)));
  await turn.catch(() => undefined);
  const ap = approvalsOf('b_ac_self').find((r) => !before.has(r.id))!;
  const card = approvalCards('b_ac_self').find((c) => c.approvalId === ap.id)!;
  assert.equal(card.tool, 'remember', 'a self ask names the tool it asks about');
  assert.equal(ap.tool, '', 'a self approval never grants, so its row stays empty as it always was');
});

test('a rule ask over a read-only slug names no tool: its "always" is a one-off allow that stores nothing', async () => {
  seed('b_ac_rule_ro');
  // A needs_approval rule over a read-only slug: the base policy already allows it and the rule keeps
  // asking whatever a stored row says, so the card names no tool and the approval stores no key.
  const rid = `pr_ux22ro_${Math.random().toString(36).slice(2)}`;
  db.prepare('INSERT INTO permission_rules(id,user_id,slug,account,recipient,mode,unattended,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(rid, 'u_b_ac_rule_ro', 'GMAIL_FETCH_EMAILS', '*', '*', 'needs_approval', 0, now());
  const ap = await askTool('b_ac_rule_ro', 'user', 'GMAIL_FETCH_EMAILS', {});
  const card = approvalCards('b_ac_rule_ro').find((c) => c.approvalId === ap.id)!;
  assert.equal(card.tool, '', 'the rule asks again whatever a stored row says: the card names no tool a grant could store');
  assert.equal(card.keys, undefined, 'a card that names no tool carries no keys list');
  assert.equal(card.alwaysLabel, undefined, 'a card that names no tool carries no grant label');
  assert.equal(ap.tool, '', 'the approval row stores no key, so "always" can never write one');
  resolveApproval('u_b_ac_rule_ro', ap.id, 'always');
  assert.deepEqual(policyRowsWritten('u_b_ac_rule_ro'), [], 'no standing row is written: the rule would ask again whatever the row said');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(ap.id)!.status, 'allowed', 'the "always" is downgraded to a one-off allow');
  db.prepare('DELETE FROM permission_rules WHERE id=?').run(rid);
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