import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { enqueue, expireStaleSelfApprovals, isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { listItems } from '../src/inbox.js';
import { getRow } from '../src/store.js';
import { toolMap } from '../src/agent/tools.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);
setContextTokensForTests(null);

const DAY = 24 * 60 * 60 * 1000;

let shellRuns = 0;
const savedProbe = toolMap.get('shell')!;
toolMap.set('shell', { ...savedProbe, impl: async () => { shellRuns++; return { output: '{"exit_code":0}', summary: 'exit 0' }; } });

let modelCalls = 0;

function seed(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const callItem = { type: 'function_call', call_id: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'touch x' }) };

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

/** Park a self approval on a fresh bot: a self turn asking for one probe call. */
async function parkSelfApproval(botId: string) {
  const before = new Set((db.prepare('SELECT id FROM approvals WHERE bot_id=?').all(botId) as any[]).map((r) => r.id));
  setModelCallForTests(async () => ({ output: modelCalls++ === 0 ? [callItem] : [done] }));
  await botQueue(botId);
  const turn = enqueue(botId, { type: 'system', text: 'go', origin: 'self' });
  await waitFor(() => (db.prepare('SELECT id FROM approvals WHERE bot_id=?').all(botId) as any[]).some((r) => !before.has(r.id)));
  await turn.catch(() => undefined);
  return (db.prepare('SELECT id FROM approvals WHERE bot_id=?').all(botId) as any[]).find((r) => !before.has(r.id))!.id as string;
}

/** Seed an approval and its matching pending_turns state directly, without a turn. */
function seedParked(botId: string, approvalId: string, status: string, origin: string, ageDays: number) {
  const t = now() - ageDays * DAY;
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)')
    .run(approvalId, botId, 1, 'c1', '', status, t, origin);
  const st = {
    calls: [{ call_id: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'touch x' }), rowSeq: 1 }],
    outputs: [],
    approvalId,
    depth: 0,
    origin,
  };
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run(botId, JSON.stringify(st));
}

const approvalOf = (id: string) => db.prepare('SELECT * FROM approvals WHERE id=?').get(id) as any;

afterEach(async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await botQueue(b.id);
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM inbox_items').run();
  shellRuns = 0;
  modelCalls = 0;
});

test('an 8-day-old unanswered self approval is closed: expired, resolved, nothing ran', async () => {
  seed('sa1');
  modelCalls = 0;
  const approvalId = await parkSelfApproval('sa1');
  assert.equal(approvalOf(approvalId).status, 'pending');
  const parkedCalls = modelCalls;
  shellRuns = 0;
  db.prepare('UPDATE approvals SET created_at=? WHERE id=?').run(now() - 8 * DAY, approvalId);

  const closed = await expireStaleSelfApprovals(now());

  assert.equal(closed, 1);
  assert.equal(approvalOf(approvalId).status, 'expired');
  assert.equal(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('sa1'), undefined, 'the pending turn is gone');
  assert.equal(shellRuns, 0, 'the tool never ran');
  assert.equal(modelCalls, parkedCalls, 'no model call happened');
  const card = getRow('sa1', approvalOf(approvalId).row_seq);
  assert.equal((card!.body as any).status, 'expired', 'the approval card is expired');
  const items = listItems('u_sa1', { status: 'done' }).filter((i) => i.dedupeKey === `approval:${approvalId}`);
  assert.equal(items.length, 1, 'the inbox item is resolved');
});

test('a 6-day-old self approval is untouched', async () => {
  seed('sa2');
  seedParked('sa2', 'ap_sa2', 'pending', 'self', 6);

  const closed = await expireStaleSelfApprovals(now());

  assert.equal(closed, 0);
  assert.equal(approvalOf('ap_sa2').status, 'pending');
  assert.ok(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('sa2'), 'the pending turn survives');
});

test('an 8-day-old user approval is untouched', async () => {
  seed('sa3');
  seedParked('sa3', 'ap_sa3', 'pending', 'user', 8);

  const closed = await expireStaleSelfApprovals(now());

  assert.equal(closed, 0);
  assert.equal(approvalOf('ap_sa3').status, 'pending');
  assert.ok(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('sa3'), 'the pending turn survives');
});

test('an 8-day-old self approval that is already allowed is untouched', async () => {
  seed('sa4');
  seedParked('sa4', 'ap_sa4', 'allowed', 'self', 8);

  const closed = await expireStaleSelfApprovals(now());

  assert.equal(closed, 0);
  assert.equal(approvalOf('ap_sa4').status, 'allowed');
  assert.ok(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('sa4'), 'the pending turn survives');
});