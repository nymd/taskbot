import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { enqueueSelfTurn, isBotBusy, resolveApproval, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused, setSelfEnqueue } from '../src/agent/origin.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { createObjective, objectivesTick } from '../src/objectives.js';
import { toolMap } from '../src/agent/tools.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);
// There is no model endpoint in tests: the context budget must not try to look the model up.
setContextTokensForTests(null);
setSelfEnqueue(enqueueSelfTurn);

/** The probed tool: stubbed so an approved call runs without touching the machine. */
const PROBE = 'shell';
const ran: string[] = [];
const savedProbe = toolMap.get(PROBE)!;
toolMap.set(PROBE, { ...savedProbe, impl: async (a: any) => { ran.push(String(a.command)); return { output: '{"exit_code":0}', summary: 'exit 0' }; } });

function seed(id: string) {
  const t = now();
  const userId = `u_${id}`;
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, 'B', t, t);
  return userId;
}

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const shellCall = { type: 'function_call', call_id: 'c1', name: PROBE, arguments: JSON.stringify({ command: 'true' }) };

/** Script the model: the given outputs in order, the last one repeated (so a resumed turn never loops). */
function script(...steps: any[][]) {
  let i = 0;
  setModelCallForTests(async () => ({ output: steps[Math.min(i++, steps.length - 1)] }));
}

/** Wait for `check`, bounded so a broken test fails instead of hanging. */
async function waitFor(check: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 15));
  assert.ok(check(), 'the condition never became true');
}

/** Wait until this bot's serial queue is empty and no turn is left queued behind an approval. */
async function settled(botId: string): Promise<void> {
  await waitFor(() => !isBotBusy(botId));
  await waitFor(() => !db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId));
}

const approvalsOf = (botId: string) => (db.prepare('SELECT * FROM approvals WHERE bot_id=? ORDER BY created_at').all(botId) as any[]);
const approvalItems = (userId: string) => (db.prepare("SELECT * FROM inbox_items WHERE user_id=? AND source='approval'").all(userId) as any[]);
const turnOrigin = (botId: string) => (db.prepare('SELECT turn_origin FROM bots WHERE id=?').get(botId) as any).turn_origin;

/**
 * Create a due objective and tick the scheduler until the bot's wake has reached the model loop and
 * left one approval pending. Returns the approval's id.
 */
async function wakeToApproval(botId: string, userId: string): Promise<string> {
  const r = createObjective(userId, botId, { title: 'Ship the report', steps: ['gather the numbers'] });
  assert.ok(r.objective, r.error);
  objectivesTick();
  await waitFor(() => approvalsOf(botId).length === 1);
  return approvalsOf(botId)[0].id;
}

afterEach(async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) {
    await waitFor(() => !isBotBusy(b.id));
  }
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  ran.length = 0;
  db.prepare('DELETE FROM objectives').run();
  db.prepare('DELETE FROM objective_wakes').run();
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM inbox_items').run();
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) setPaused(u.id, false);
});

after(() => {
  toolMap.set(PROBE, savedProbe);
});

test('a due objective wakes the bot, which asks for shell: one pending self approval and one open inbox item', async () => {
  script([shellCall], [done]);
  const botId = 'b_e2e1';
  const userId = seed(botId);
  const approvalId = await wakeToApproval(botId, userId);

  const ap = approvalsOf(botId)[0];
  assert.equal(ap.id, approvalId);
  assert.equal(ap.origin, 'self', 'the approval came from the bot, not from the user');
  assert.equal(ap.status, 'pending');

  const items = approvalItems(userId);
  assert.equal(items.length, 1, 'exactly one inbox item is filed for the approval');
  assert.equal(items[0].status, 'open');

  assert.deepEqual(ran, [], 'the call is waiting for a decision, so nothing ran yet');
});

test('allowing the approval runs the call once, closes the inbox item and leaves the bot on a self turn', async () => {
  script([shellCall], [done]);
  const botId = 'b_e2e2';
  const userId = seed(botId);
  const approvalId = await wakeToApproval(botId, userId);
  assert.deepEqual(ran, [], 'nothing ran before the decision');

  resolveApproval(userId, approvalId, 'allow');
  await settled(botId);

  assert.deepEqual(ran, ['true'], 'the approved call ran exactly once');
  assert.equal(approvalsOf(botId)[0].status, 'allowed');
  const closed = approvalItems(userId);
  assert.equal(closed.length, 1, 'the item is closed, not deleted');
  assert.equal(closed[0].status, 'done');
  assert.equal(turnOrigin(botId), 'self', 'the resumed turn is still the bot\'s own work');
});

test('denying the approval never runs the call and closes the inbox item', async () => {
  script([shellCall], [done]);
  const botId = 'b_e2e3';
  const userId = seed(botId);
  const approvalId = await wakeToApproval(botId, userId);

  resolveApproval(userId, approvalId, 'deny');
  await settled(botId);

  assert.deepEqual(ran, [], 'a denied call never runs');
  assert.equal(approvalsOf(botId)[0].status, 'denied');
  const closed = approvalItems(userId);
  assert.equal(closed.length, 1, 'the item is closed, not deleted');
  assert.equal(closed[0].status, 'done');
});