import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { enqueue, isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { listItems } from '../src/inbox.js';
import { toolMap } from '../src/agent/tools.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);
setContextTokensForTests(null);

const PROBE = 'shell';
const savedProbe = toolMap.get(PROBE)!;
toolMap.set(PROBE, { ...savedProbe, impl: async () => ({ output: '{"exit_code":0}', summary: 'exit 0' }) });

function seed(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });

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
const expiredItems = (userId: string) => listItems(userId).filter((i) => i.source === 'approval-expired');

const SECRET = 'mk-scratch-dir-42';

/** Park a self approval on a fresh bot: a self turn asking for one probe call. */
async function parkSelfApproval(botId: string) {
  const before = new Set((db.prepare('SELECT id FROM approvals WHERE bot_id=?').all(botId) as any[]).map((r) => r.id));
  script([call(PROBE, { command: SECRET }, 'c1')], [done]);
  await botQueue(botId);
  const turn = enqueue(botId, { type: 'system', text: 'go', origin: 'self' });
  await waitFor(() => (db.prepare('SELECT id FROM approvals WHERE bot_id=?').all(botId) as any[]).some((r) => !before.has(r.id)));
  await turn.catch(() => undefined);
  return (db.prepare('SELECT id FROM approvals WHERE bot_id=?').all(botId) as any[]).find((r) => !before.has(r.id))!.id as string;
}

afterEach(async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await botQueue(b.id);
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
});

test('a routine turn closing a parked self approval files an inbox item for the user', async () => {
  seed('re1');
  const approvalId = await parkSelfApproval('re1');
  assert.equal(approvalOf(approvalId).status, 'pending');

  script([done]);
  const turn = enqueue('re1', { type: 'routine', routineId: 'r_re1', name: 'Daily', prompt: 'check in' });
  await turn.catch(() => undefined);
  await settled('re1');

  assert.equal(approvalOf(approvalId).status, 'expired');
  const items = expiredItems('u_re1');
  assert.equal(items.length, 1);
  assert.equal(items[0].status, 'open');
  assert.equal(items[0].priority, 'normal');
  assert.equal(items[0].dedupeKey, `approval-expired:${approvalId}`);
  assert.match(items[0].title, /expired before you answered/);
  assert.ok(!items[0].body.includes(SECRET), 'body leaks the call arguments');
});

test('a user message closing a parked self approval files nothing', async () => {
  seed('re2');
  const approvalId = await parkSelfApproval('re2');

  script([done]);
  const turn = enqueue('re2', { type: 'user', text: 'do it' });
  await turn.catch(() => undefined);
  await settled('re2');

  assert.equal(approvalOf(approvalId).status, 'expired');
  assert.equal(expiredItems('u_re2').length, 0);
});