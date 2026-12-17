import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { listRows } from '../src/store.js';
import { initSubagents } from '../src/agent/subagents.js';
import { enqueue, isBotBusy, resolveApproval, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { toolMap, type ToolCtx } from '../src/agent/tools.js';
import { DELEGATION_TOOLS } from '../src/agent/tools-delegations.js';
import { LOGIN_WAIT_GATED_TOOLS, LOGIN_WAIT_REFUSAL, openLoginWait } from '../src/login-waits.js';

const CODING_AGENT_REFUSAL =
  'Not asked: a coding agent is running on the computer, and the user should not type a password while it runs. Tell the user they can wait for it to finish or cancel it, and ask again after that.';

initSubagents();
setComposioToolsForTests(async () => []);

function seed(id: string, userId = `u_${id}`): string {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, 'B', t, t);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
  return `taskbot_session=tok_${userId}`;
}

function insertDelegation(id: string, userId: string, status: string, result = ''): void {
  const t = now();
  db.prepare(
    `INSERT INTO delegations(id,user_id,bot_id,origin,executor,project,brief,status,result,started_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, userId, null, 'user', 'codex', '', 'brief', status, result, t, t, t);
}

const msg = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });

function script(steps: any[][]) {
  let i = 0;
  setModelCallForTests(async () => {
    const out = steps[Math.min(i, steps.length - 1)];
    i++;
    return { output: out };
  });
}

/** Wait until this bot's serial queue is empty and no batch is parked. */
const settled = async (botId: string) => {
  const deadline = Date.now() + 5000;
  while (isBotBusy(botId) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(!isBotBusy(botId), `${botId} is still busy`);
  assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId), `${botId} still has a pending turn`);
};

const settleAll = async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await settled(b.id).catch(() => undefined);
};

const toolCallRows = (botId: string) => listRows(botId).filter((r) => r.kind === 'tool-call').map((r) => r.body as any);
const approvalsOf = (botId: string) => (db.prepare('SELECT * FROM approvals WHERE bot_id=? ORDER BY created_at').all(botId) as any[]);
const historyOf = (botId: string) =>
  (db.prepare('SELECT item FROM llm_items WHERE bot_id=? ORDER BY generation, idx').all(botId) as any[]).map((r) => JSON.parse(r.item));

function ctxFor(userId: string, botId: string): ToolCtx {
  return { userId, botId, enqueueBotMessage: () => {}, depth: 0, origin: 'user' };
}

/** Call request_login directly and return its result. */
async function requestLogin(userId: string, botId: string) {
  const tool = toolMap.get('request_login')!;
  return tool.impl({ site: 'x.com', reason: 'r' }, ctxFor(userId, botId));
}

afterEach(async () => {
  await settleAll();
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  db.prepare('DELETE FROM login_waits').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM delegations').run();
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) setPaused(u.id, false);
});

test('a running delegation blocks request_login: no wait, no card, the refusal text, no endTurn', async () => {
  seed('b_ld_block');
  insertDelegation('dlg_ld_block', 'u_b_ld_block', 'running');
  const res = await requestLogin('u_b_ld_block', 'b_ld_block');
  assert.equal(res.output, CODING_AGENT_REFUSAL);
  assert.notEqual(res.endTurn, true, 'the turn does not end: nothing was asked');
  const waits = db.prepare('SELECT * FROM login_waits WHERE user_id=?').all('u_b_ld_block') as any[];
  assert.equal(waits.length, 0, 'no login_waits row was created');
  const cards = listRows('b_ld_block').filter((r) => r.kind === 'card');
  assert.equal(cards.length, 0, 'no card was posted');
});

test('review, failed and cancelled delegations do not block request_login', async () => {
  const cases: [string, string][] = [
    ['review', ''],
    ['failed', ''],
    ['failed', 'cancelled'],
  ];
  for (const [i, [status, result]] of cases.entries()) {
    const bot = `b_ld_open_${i}`;
    seed(bot);
    insertDelegation(`dlg_ld_open_${i}`, `u_${bot}`, status, result);
    const res = await requestLogin(`u_${bot}`, bot);
    assert.match(String(res.output), /Asked the user/, `${status} (result=${JSON.stringify(result)}) does not block`);
    assert.equal(res.endTurn, true);
  }
});

test("another user's running delegation does not block request_login", async () => {
  seed('b_ld_other', 'u_ld_other');
  seed('b_ld_mine', 'u_ld_mine');
  insertDelegation('dlg_ld_other', 'u_ld_other', 'running');
  const res = await requestLogin('u_ld_mine', 'b_ld_mine');
  assert.match(String(res.output), /Asked the user/);
  assert.equal(res.endTurn, true);
  assert.equal(openLoginWait('u_ld_mine'), true);
});

test('delegate_coding_task is in LOGIN_WAIT_GATED_TOOLS and is refused while a login wait is open', async () => {
  seed('b_ld_gate');
  insertDelegation('dlg_ld_gate', 'u_b_ld_gate', 'running');
  assert.ok(LOGIN_WAIT_GATED_TOOLS.has('delegate_coding_task'), 'the delegate tool is gated');
  // An open login wait refuses the gated delegate call through the loop: it never runs.
  const t = now();
  db.prepare('INSERT INTO login_waits(id,user_id,bot_id,site,reason,origin,status,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('lw_ld_gate', 'u_b_ld_gate', 'b_ld_gate', 'x.com', 'test', 'user', 'open', t);
  script([[call('delegate_coding_task', { executor: 'codex', brief: 'fix it' }, 'c1')], [msg('x')]]);
  const turn = enqueue('b_ld_gate', { type: 'user', text: 'go' });
  const deadline = Date.now() + 5000;
  while (approvalsOf('b_ld_gate').length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.equal(approvalsOf('b_ld_gate').length, 1, 'the delegation asks first');
  resolveApproval('u_b_ld_gate', approvalsOf('b_ld_gate')[0].id, 'allow');
  await turn.catch(() => undefined);
  await settled('b_ld_gate');
  const rows = toolCallRows('b_ld_gate');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'denied');
  assert.equal(rows[0].summary, LOGIN_WAIT_REFUSAL);
  const outputs = historyOf('b_ld_gate').flatMap((items: any[]) => items).filter((it: any) => it.type === 'function_call_output');
  assert.ok(outputs.some((o: any) => o.output === LOGIN_WAIT_REFUSAL), 'the refusal is in the history');
  assert.equal((db.prepare('SELECT count(*) AS n FROM delegations').get() as any).n, 1, 'the running delegation was not replaced by a new one');
  assert.equal(openLoginWait('u_b_ld_gate'), true, 'the wait is untouched');
});

test('the delegate tool description no longer promises a check', () => {
  const desc = DELEGATION_TOOLS[0].description;
  assert.ok(!desc.includes('check on it later'), 'the old promise is gone');
});