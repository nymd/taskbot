import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { getLive } from '../src/store.js';
import { enqueue, enqueueBotMessage, enqueueSelfTurn, isBotBusy, resolveApproval, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { enqueueSelf, setPaused, isPaused, setSelfEnqueue } from '../src/agent/origin.js';
import { listRows } from '../src/store.js';
import { fireCheckin, setSelfEnqueueForTests } from '../src/proactive.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

function seed(id: string, hidden = 0) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,hidden) VALUES (?,?,?,?,?,?)')
    .run(id, `u_${id}`, 'B', t, t, hidden);
}

afterEach(async () => {
  // Wait for any in-flight turns to complete
  const botIds = (db.prepare('SELECT id FROM bots').all() as any[]).map((r) => r.id);
  await waitForIdle(botIds);
  setModelCallForTests(null);
  setComposioToolsForTests(null);
  setComposioToolsForTests(async () => []);
  // Reset paused state for all users and clear any pending approvals/turns
  const users = db.prepare('SELECT id FROM users').all() as any[];
  for (const u of users) setPaused(u.id, false);
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
});
setComposioToolsForTests(async () => []);

const msg = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });

/** Poll until `cond` is true, every 15 ms, with a 15 s upper bound. */
async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out after 15 s waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** Wait until the bot's serial queue is drained (no turn running or queued for it). */
async function waitForIdle(botIds: string[]): Promise<void> {
  await waitFor(() => !botIds.some(isBotBusy), `bots idle: ${botIds.join(', ')}`);
}

/** Run a scripted turn: the model replies with `steps` outputs in order. */
function script(steps: any[][]) {
  let i = 0;
  setModelCallForTests(async () => {
    const out = steps[Math.min(i, steps.length - 1)];
    i++;
    return { output: out };
  });
}

test('a self batch of two asking calls: approve the first, the second still asks with origin self', async () => {
  seed('b_loop1');
  // Two non-parallel-safe calls in one batch: the first asks; approving it runs it, and the
  // resume asks again for the second, with origin self read from PendingState.
  script([[call('remember', { text: 'a' }, 'c1'), call('save_file', { filename: 'f', content: 'x' }, 'c2')], [msg('done')]]);
  await enqueue('b_loop1', { type: 'system', text: 'go', origin: 'self' });
  const cards = listRows('b_loop1').filter((r) => r.kind === 'card');
  assert.equal(cards.length, 1);
  const body: any = cards[0].body;
  assert.equal(body.card, 'approval');
  assert.equal(body.status, 'pending');
  assert.ok(body.title.includes('remember'), body.title);
  assert.equal(body.origin, 'self');
  const ap = db.prepare('SELECT * FROM approvals').get() as any;
  assert.equal(ap.tool, '', 'self approvals store empty policy keys');

  resolveApproval('u_b_loop1', ap.id, 'allow');
  await waitFor(() => listRows('b_loop1').filter((r) => r.kind === 'card').some((r) => (r.body as any).approvalId !== body.approvalId), 'the resumed turn asks again');

  const cards2 = listRows('b_loop1').filter((r) => r.kind === 'card' && (r.body as any).approvalId !== body.approvalId);
  assert.equal(cards2.length, 1);
  const st = JSON.parse((db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get('b_loop1') as any).state);
  assert.equal(st.origin, 'self');
  assert.equal(st.calls.length, 1);
});

test('the batch [GMAIL_FETCH_EMAILS, GMAIL_SEND_EMAIL] with Always allow on SEND asks, and the card names send', async () => {
  seed('b_loop2');
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run('u_b_loop2', 'GMAIL_SEND_EMAIL', 'always_allow');
  script([[call('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }, { tool_slug: 'GMAIL_SEND_EMAIL' }] }, 'c1')], [msg('done')]]);
  await enqueue('b_loop2', { type: 'system', text: 'go', origin: 'self' });
  const cards = listRows('b_loop2').filter((r) => r.kind === 'card');
  assert.equal(cards.length, 1);
  const body: any = cards[0].body;
  assert.equal(body.card, 'approval');
  assert.ok(body.title.includes('GMAIL_SEND_EMAIL'), body.title);
  assert.ok(!body.title.includes('GMAIL_FETCH_EMAILS'), body.title);
  const ap = db.prepare('SELECT * FROM approvals').get() as any;
  assert.equal(ap.tool, '');
  db.prepare('DELETE FROM policies WHERE user_id=?').run('u_b_loop2');
});

test('fast path: a self batch of two shell calls executes neither and creates an approval', async () => {
  seed('b_loop3');
  script([[call('shell', { command: 'touch /tmp/no1' }, 'c1'), call('shell', { command: 'touch /tmp/no2' }, 'c2')], [msg('done')]]);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run('b_loop3', 'u_b_loop3', 'default', now());
  await enqueue('b_loop3', { type: 'system', text: 'go', origin: 'self' });
  const cards = listRows('b_loop3').filter((r) => r.kind === 'card');
  assert.equal(cards.length, 1, 'the parallel fast path did not run both shell calls');
  const body: any = cards[0].body;
  assert.equal(body.status, 'pending');
  assert.ok(body.title.includes('shell'), body.title);
  const rows = listRows('b_loop3').filter((r) => r.kind === 'tool-call');
  assert.equal(rows.length, 2);
  assert.equal((rows[0].body as any).status, 'awaiting-approval');
  assert.equal((rows[1].body as any).status, 'running');
  assert.equal(getLive('b_loop3').isRunning, false);
});

test('a droppable self trigger on a bot with a pending approval leaves the approval pending and live state unchanged', async () => {
  seed('b_loop4');
  script([[call('shell', { command: 'x' }, 'c1')], [msg('done')]]);
  await enqueue('b_loop4', { type: 'system', text: 'go', origin: 'self' });
  const before = getLive('b_loop4');
  assert.equal(before.isRunning, false);
  assert.equal(before.awaiting?.reason !== undefined, true);
  const ap = db.prepare('SELECT * FROM approvals').get() as any;
  assert.equal(ap.status, 'pending');
  await enqueue('b_loop4', { type: 'system', text: 'droppable', origin: 'self' });
  const after = getLive('b_loop4');
  assert.deepEqual(after, before, 'live state untouched');
  const apAfter = db.prepare('SELECT status FROM approvals WHERE id=?').get(ap.id) as any;
  assert.equal(apAfter.status, 'pending', 'approval still pending');
  assert.equal(listRows('b_loop4').filter((r) => r.kind === 'notice').length, 0);
});

test('enqueueSelfTurn: false while an approval is pending or the user is paused; true otherwise', async () => {
  seed('b_loop5');
  script([[call('shell', { command: 'x' }, 'c1')], [msg('done')]]);
  assert.equal(enqueueSelfTurn('b_loop5', 'go'), true);
  await waitFor(() => db.prepare('SELECT 1 FROM approvals WHERE bot_id=?').get('b_loop5'), 'the turn to ask');
  assert.equal(enqueueSelfTurn('b_loop5', 'again'), false, 'a pending approval blocks a self turn');
  setPaused('u_b_loop5', true);
  assert.equal(isPaused('u_b_loop5'), true);
  assert.equal(enqueueSelfTurn('no_such_bot', 'x'), false);
  setPaused('u_b_loop5', false);
});

test('a queued self trigger makes no model call while paused; unpause restores', async () => {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_pause', 'pause@example.test', 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,hidden) VALUES (?,?,?,?,?,?)').run('b_pause', 'u_pause', 'B', t, t, 0);
  let calls = 0;
  setModelCallForTests(async () => {
    calls++;
    return { output: [msg('hi')] };
  });
  setPaused('u_pause', true);
  await enqueue('b_pause', { type: 'system', text: 'go', origin: 'self' });
  assert.equal(calls, 0, 'paused self trigger makes no model call');
  setPaused('u_pause', false);
  await enqueue('b_pause', { type: 'system', text: 'go', origin: 'self' });
  await waitFor(() => calls >= 1, 'the unpaused self turn to call the model');
  assert.ok(calls >= 1, 'unpaused self trigger makes at least one model call');
  await waitForIdle(['b_pause']);
});

test('bot-to-bot: a message sent from a self turn resolves to self on the receiving bot', async () => {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_b2b', 'b2b@example.test', 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,hidden) VALUES (?,?,?,?,?,?)').run('b_loop7a', 'u_b2b', 'BotA', t, t, 0);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,hidden) VALUES (?,?,?,?,?,?)').run('b_loop7b', 'u_b2b', 'BotB', t, t, 0);
  const seenBySender: string[] = [];
  const seenByReceiver: string[] = [];
  let aCalled = false;
  setModelCallForTests(async (ctx) => {
    if (ctx.botId === 'b_loop7a') {
      if (aCalled) return { output: [msg('done')] };
      aCalled = true;
      seenBySender.push(ctx.origin);
      return { output: [call('send_to_bot', { bot_name: 'BotB', message: 'hello' }, 'c1')] };
    }
    seenByReceiver.push(ctx.origin);
    return { output: [msg('ack')] };
  });
  await enqueue('b_loop7a', { type: 'system', text: 'go', origin: 'self' });
  await waitFor(() => seenByReceiver.length > 0, 'the receiving bot to run a turn');
  await waitForIdle(['b_loop7a', 'b_loop7b']);
  // Assert what the RECEIVING bot saw, not the sender (the sender satisfies `self` by itself).
  assert.deepEqual(seenByReceiver, ['self'], `the receiving bot must see origin self, got ${JSON.stringify(seenByReceiver)}`);
  const rows = listRows('b_loop7b').filter((r) => r.kind === 'message');
  assert.ok(rows.length > 0, 'expected at least one message on b_loop7b');
  assert.equal((rows[0].body as any).origin, 'self');
});

test('enqueueBotMessage appends the origin for non-user turns', () => {
  seed('b_loop8a');
  seed('b_loop8b');
  enqueueBotMessage('b_loop8a', 'b_loop8b', 'ping', 0, false, 'self');
  const row = listRows('b_loop8b').filter((r) => r.kind === 'message').pop();
  assert.equal((row?.body as any).origin, 'self');
});

test('fireCheckin goes through enqueueSelf', () => {
  seed('b_loop9');
  db.prepare('UPDATE bots SET is_primary=1 WHERE id=?').run('b_loop9');
  const seen: { botId: string; text: string }[] = [];
  setSelfEnqueueForTests((botId, text) => {
    seen.push({ botId, text });
    return true;
  });
  try {
    fireCheckin('u_b_loop9', 0, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].botId, 'b_loop9');
    assert.ok(seen[0].text.includes('check-in'));
  } finally {
    setSelfEnqueueForTests(null);
  }
});

test('enqueueSelf routes through the loop checks (paused user, missing bot)', async () => {
  seed('b_loop10');
  assert.equal(enqueueSelf('nope', 'x'), false);
  setPaused('u_b_loop10', true);
  assert.equal(enqueueSelf('b_loop10', 'x'), false, 'a paused user cannot queue self work');
  setPaused('u_b_loop10', false);
  assert.equal(typeof enqueueSelf, 'function');
});
