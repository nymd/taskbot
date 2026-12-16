import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { enqueue, enqueueBotMessage, enqueueSelfTurn, isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { setPerDay, usedToday } from '../src/self-budget.js';
import { listRows } from '../src/store.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

function seed(id: string, userId: string, name: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'BMD', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, name, t, t);
}

const msg = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });
const messageRows = (botId: string) => listRows(botId).filter((r) => r.kind === 'message');
const insertPending = (botId: string) =>
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)')
    .run(botId, JSON.stringify({ calls: [], outputs: [], approvalId: 'ap_x', depth: 0, origin: 'user' }));

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out after 15 s waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function waitForIdle(botIds: string[]): Promise<void> {
  await waitFor(() => !botIds.some(isBotBusy), `bots idle: ${botIds.join(', ')}`);
}

function script(steps: any[][]) {
  let i = 0;
  setModelCallForTests(async () => {
    const out = steps[Math.min(i, steps.length - 1)];
    i++;
    return { output: out };
  });
}

afterEach(() => {
  setModelCallForTests(null);
  setComposioToolsForTests(null);
  db.prepare('DELETE FROM self_turn_log').run();
  db.prepare('DELETE FROM self_budget_settings').run();
  db.prepare('DELETE FROM autonomy_settings').run();
  db.prepare('DELETE FROM pending_turns').run();
});

test('self message to a target with a pending approval: false, no message row, no cap slot spent', () => {
  seed('bmd_pa', 'u_bmd1', 'Sender');
  seed('bmd_pb', 'u_bmd1', 'Receiver');
  setPerDay('u_bmd1', 5);
  insertPending('bmd_pb');

  assert.equal(enqueueBotMessage('bmd_pa', 'bmd_pb', 'hello', 0, false, 'self'), false);
  assert.equal(messageRows('bmd_pb').length, 0);
  assert.equal(usedToday('u_bmd1'), 0, 'the refused message spent no cap slot');
});

test('self message to a paused user: false, no message row, no cap slot spent', () => {
  seed('bmd_qa', 'u_bmd2', 'Sender');
  seed('bmd_qb', 'u_bmd2', 'Receiver');
  setPerDay('u_bmd2', 5);
  setPaused('u_bmd2', true);

  assert.equal(enqueueBotMessage('bmd_qa', 'bmd_qb', 'hello', 0, false, 'self'), false);
  assert.equal(messageRows('bmd_qb').length, 0);
  assert.equal(usedToday('u_bmd2'), 0, 'the refused message spent no cap slot');
});

test('self message with the cap spent: false and no message row', () => {
  seed('bmd_ra', 'u_bmd3', 'Sender');
  seed('bmd_rb', 'u_bmd3', 'Receiver');
  setPerDay('u_bmd3', 0);

  assert.equal(enqueueBotMessage('bmd_ra', 'bmd_rb', 'hello', 0, false, 'self'), false);
  assert.equal(messageRows('bmd_rb').length, 0);
});

test('user message to a target with a pending approval still queues', async () => {
  seed('bmd_ua', 'u_bmd4', 'Sender');
  seed('bmd_ub', 'u_bmd4', 'Receiver');
  setComposioToolsForTests(async () => []);
  script([[msg('ok')]]);
  insertPending('bmd_ub');

  assert.equal(enqueueBotMessage('bmd_ua', 'bmd_ub', 'hello', 0), true);
  await waitForIdle(['bmd_ub']);
  assert.equal(messageRows('bmd_ub').length, 1);
});

/** A self turn on `a` that calls send_to_bot to `b`, then finishes. Returns the sender's model inputs. */
async function runSender(bSender: string, bTarget: string): Promise<any[]> {
  let sent = false;
  const inputs: any[] = [];
  setModelCallForTests(async (ctx, _tools, _system, _signal, _nudge, prepared) => {
    if (prepared) inputs.push(prepared);
    if (ctx.botId === bSender) {
      if (sent) return { output: [msg('done')] };
      sent = true;
      return { output: [call('send_to_bot', { bot_name: 'Receiver', message: 'hello' }, 'c1')] };
    }
    return { output: [msg('ack')] };
  });
  setComposioToolsForTests(async () => []);
  assert.equal(enqueueSelfTurn(bSender, 'go'), true);
  await waitForIdle([bSender, bTarget]);
  return inputs;
}

const sendToBotRow = (senderId: string) =>
  listRows(senderId).filter((r) => r.kind === 'tool-call' && (r.body as any).name === 'send_to_bot').at(-1) as any;

test('send_to_bot from a self turn to a target with a pending approval reports Not sent and spends no slot', async () => {
  seed('bmd_sa', 'u_bmd5', 'Sender');
  seed('bmd_sb', 'u_bmd5', 'Receiver');
  setPerDay('u_bmd5', 5);
  insertPending('bmd_sb');

  const inputs = await runSender('bmd_sa', 'bmd_sb');
  const row = sendToBotRow('bmd_sa');
  assert.equal((row.body as any).summary, 'Not sent');
  assert.ok(JSON.stringify(inputs.at(-1).input).includes('Not sent: Receiver cannot take a message right now'), 'the tool output reaches the sender');
  assert.equal(messageRows('bmd_sb').length, 0);
  assert.equal(usedToday('u_bmd5'), 1, 'only the sender self turn spent a slot');
});

// A self batch re-checks the pause before every tool call (loop.ts processCalls), so a paused user
// denies send_to_bot itself with "Not run" before it can report "Not sent"; the enqueue-time pause
// refusal is covered by the direct test above.

test('send_to_bot from a self turn with the cap spent reports Not sent', async () => {
  seed('bmd_va', 'u_bmd7', 'Sender');
  seed('bmd_vb', 'u_bmd7', 'Receiver');
  setPerDay('u_bmd7', 1);

  const inputs = await runSender('bmd_va', 'bmd_vb');
  const row = sendToBotRow('bmd_va');
  assert.equal((row.body as any).summary, 'Not sent');
  assert.ok(JSON.stringify(inputs.at(-1).input).includes('Not sent: Receiver cannot take a message right now'), 'the tool output reaches the sender');
  assert.equal(messageRows('bmd_vb').length, 0);
});