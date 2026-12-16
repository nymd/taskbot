import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { listRows, loadHistory } from '../src/store.js';
import { enqueue, isBotBusy, resolveApproval, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { toolMap } from '../src/agent/tools.js';
import { initSubagents } from '../src/agent/subagents.js';
import type { Origin } from '../src/agent/origin.js';

initSubagents();
setComposioToolsForTests(async () => []);
// There is no model endpoint in tests: the context budget must not try to look the model up.
setContextTokensForTests(null);

/** The probed tool: its impl is replaced by a recorder before every test and restored afterwards. */
let shellRuns: string[] = [];
const savedShell = toolMap.get('shell')!;
beforeEach(() => {
  shellRuns = [];
  toolMap.set('shell', {
    ...savedShell,
    impl: async (a: any) => {
      shellRuns.push(String(a?.command ?? ''));
      return { output: 'ok', summary: 'ok' };
    },
  });
});

function seed(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });
const shellCall = (command: string, id: string) => call('shell', { command }, id);

/** Script the model: the given outputs in order, the last one repeated (so a resumed turn never loops). */
function script(...steps: any[][]) {
  let i = 0;
  setModelCallForTests(async () => ({ output: steps[Math.min(i++, steps.length - 1)] }));
}

function triggerFor(botId: string, origin: Origin): any {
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

const approvalsOf = (botId: string) => (db.prepare('SELECT * FROM approvals WHERE bot_id=? ORDER BY created_at').all(botId) as any[]);
const toolCallRows = (botId: string) => listRows(botId).filter((r) => r.kind === 'tool-call').map((r) => r.body as any);

afterEach(async () => {
  // Let every bot's queue drain (a resolved approval's resume can still be queued) before cleanup,
  // or a late turn re-asks inside the next test.
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await botQueue(b.id);
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  toolMap.set('shell', savedShell);
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM policies').run();
  db.prepare('DELETE FROM permission_rules').run();
  db.prepare('DELETE FROM inbox_items').run();
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) setPaused(u.id, false);
});

const CLAUDE = 'nohup claude -p x &';

// ---------- a batch that mixes an allowed and an asking shell call stops the head ----------

for (const origin of ['routine', 'user'] as const) {
  test(`${origin} origin: [shell ls, shell "nohup claude -p x &"] runs only ls and leaves one pending approval`, async () => {
    const bot = `b_ph_${origin}`;
    seed(bot);
    script([shellCall('ls', 'c1'), shellCall(CLAUDE, 'c2')], [done]);
    const turn = enqueue(bot, triggerFor(bot, origin));
    await waitFor(() => approvalsOf(bot).length === 1);
    await turn.catch(() => undefined);
    assert.deepEqual(shellRuns, ['ls'], 'only the allowed leading call ran');
    const ap = approvalsOf(bot)[0];
    assert.equal(ap.status, 'pending');
    assert.equal(ap.call_id, 'c2', 'the approval is for the coding-agent command');
    assert.equal(toolCallRows(bot).at(-1).status, 'awaiting-approval');

    resolveApproval(`u_${bot}`, ap.id, 'deny');
    await settled(bot);
    assert.deepEqual(shellRuns, ['ls'], 'the denied coding-agent command never runs');
  });
}

test('routine origin: a parallel head that stops at an ask resumes after Allow with one output per call', async () => {
  const bot = 'b_ph_routine_allow';
  seed(bot);
  script([shellCall('ls', 'c1'), shellCall('pwd', 'c2'), shellCall(CLAUDE, 'c3')], [done]);
  const turn = enqueue(bot, triggerFor(bot, 'routine'));
  await waitFor(() => approvalsOf(bot).length === 1);
  await turn.catch(() => undefined);
  assert.deepEqual(shellRuns.slice().sort(), ['ls', 'pwd'], 'the parallel head ran while the head stopped at the ask');
  const ap = approvalsOf(bot)[0];
  assert.equal(ap.status, 'pending');
  assert.equal(ap.call_id, 'c3', 'the approval is for the coding-agent command');
  assert.equal(ap.origin, 'routine');
  assert.equal(toolCallRows(bot).at(-1).status, 'awaiting-approval');

  resolveApproval(`u_${bot}`, ap.id, 'allow');
  await settled(bot);
  assert.deepEqual(shellRuns.slice().sort(), [CLAUDE, 'ls', 'pwd'].sort(), 'the asked call ran exactly once after the resume');
  const outputs = loadHistory(bot).filter((it: any) => it.type === 'function_call_output');
  const perCall = new Map<string, number>();
  for (const o of outputs as any[]) perCall.set(o.call_id, (perCall.get(o.call_id) ?? 0) + 1);
  assert.equal(outputs.length, 3, 'the whole batch produced outputs');
  for (const id of ['c1', 'c2', 'c3']) assert.equal(perCall.get(id), 1, `call ${id} has exactly one output`);
});

test('user origin: the asking call FIRST stops the whole head; nothing runs until the approval is answered', async () => {
  seed('b_ph_first');
  script([shellCall(CLAUDE, 'c1'), shellCall('ls', 'c2')], [done]);
  const turn = enqueue('b_ph_first', triggerFor('b_ph_first', 'user'));
  await waitFor(() => approvalsOf('b_ph_first').length === 1);
  await turn.catch(() => undefined);
  assert.deepEqual(shellRuns, [], 'neither call runs while the approval is pending');
  const ap = approvalsOf('b_ph_first')[0];
  assert.equal(ap.status, 'pending');
  assert.equal(ap.call_id, 'c1');

  resolveApproval('u_b_ph_first', ap.id, 'allow');
  await waitFor(() => shellRuns.length === 2);
  await settled('b_ph_first');
  assert.deepEqual(shellRuns, [CLAUDE, 'ls'], 'the allowed call runs, then the following allowed call');
});

// ---------- an all-allowed batch still runs in parallel ----------

test('user origin: [shell ls, shell pwd] both run with no approval', async () => {
  seed('b_ph_allowed');
  script([shellCall('ls', 'c1'), shellCall('pwd', 'c2')], [done]);
  await botQueue('b_ph_allowed');
  await enqueue('b_ph_allowed', triggerFor('b_ph_allowed', 'user')).catch(() => undefined);
  await settled('b_ph_allowed');
  assert.deepEqual(shellRuns.sort(), ['ls', 'pwd']);
  assert.equal(approvalsOf('b_ph_allowed').length, 0, 'no approval for an all-allowed batch');
});

// ---------- a blocked policy row blocks both ----------

test('user origin: a blocked policy row for shell blocks every shell call, none runs', async () => {
  seed('b_ph_blocked');
  db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,'shell','blocked')").run('u_b_ph_blocked');
  script([shellCall(CLAUDE, 'c1'), shellCall('codex exec fix', 'c2')], [done]);
  await botQueue('b_ph_blocked');
  await enqueue('b_ph_blocked', triggerFor('b_ph_blocked', 'user')).catch(() => undefined);
  await settled('b_ph_blocked');
  assert.deepEqual(shellRuns, [], 'neither blocked shell call runs');
  assert.equal(approvalsOf('b_ph_blocked').length, 0, 'a blocked call never asks');
  for (const row of toolCallRows('b_ph_blocked')) assert.equal(row.status, 'denied');
});