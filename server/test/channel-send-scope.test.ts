import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { channelsApi, initChannels } from '../src/channels.js';
import { startTask } from '../src/task-threads.js';
import { initSubagents } from '../src/agent/subagents.js';
import { initRooms } from '../src/agent/rooms.js';
import { enqueue, isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { listRows } from '../src/store.js';
import { toolMap } from '../src/agent/tools.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';

initSubagents();
initRooms();
initChannels();
setComposioToolsForTests(async () => []);
setContextTokensForTests(null);

const app = new Hono().route('/api/channels', channelsApi);

function seed(id: string): string {
  const t = now();
  const userId = `u_${id}`;
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,instructions,effort,avatar_shape,avatar_color,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, 'B', 'KEEP THESE INSTRUCTIONS', 'high', 'star', 'red', 1, t, t);
  // The main team's second Bot: the main chat messages it freely, a channel may not leak into it.
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`${id}_other`, userId, 'Other', t, t);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
  return userId;
}

const cookie = (userId: string) => `grokbot_session=tok_${userId}`;
const msg = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });

const settled = async (botId: string) => {
  const deadline = Date.now() + 5000;
  while ((isBotBusy(botId) || db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId)) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(!isBotBusy(botId), `${botId} is still busy`);
  assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId), `${botId} still has a pending turn`);
};

const waitFor = async (check: () => boolean, ms = 3000): Promise<void> => {
  let waited = 0;
  while (waited < ms && !check()) {
    await new Promise((r) => setTimeout(r, 20));
    waited += 20;
  }
  assert.ok(check(), 'the condition never became true');
};

async function createChannel(userId: string, name: string) {
  const res = await app.request('/api/channels', {
    method: 'POST',
    headers: { cookie: cookie(userId), 'content-type': 'application/json' },
    body: JSON.stringify({ name, icon: 'topic', color: 'blue', purpose: '' }),
  });
  assert.equal(res.status, 200);
  return (await res.json() as any).channel;
}

const taskRow = (id: string) => db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as any;
const sendRows = (botId: string) =>
  listRows(botId).filter((r) => r.kind === 'tool-call').map((r) => r.body as any).filter((b) => b.name === 'send_to_bot');
const approvalCards = (botId: string) =>
  listRows(botId).filter((r) => r.kind === 'card' && (r.body as any).card === 'approval');
const approvalsOf = (botId: string) => db.prepare('SELECT * FROM approvals WHERE bot_id=?').all(botId) as any[];
const messagesFrom = (botId: string, fromId: string) =>
  listRows(botId).filter((r) => r.kind === 'message').map((r) => r.body as any).filter((b) => b.from?.id === fromId);

const addHelper = (userId: string, id: string, name: string, parentId: string) => {
  const t = now();
  db.prepare('INSERT INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, userId, name, parentId, t, t);
};

afterEach(async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await settled(b.id).catch(() => undefined);
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  db.prepare('DELETE FROM task_sources').run();
  db.prepare('DELETE FROM channels').run();
  db.prepare('DELETE FROM tasks').run();
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM login_waits').run();
  db.prepare('DELETE FROM permission_rules').run();
  db.prepare('DELETE FROM policies').run();
  db.prepare('DELETE FROM routines').run();
  db.prepare('DELETE FROM memories').run();
  db.prepare('DELETE FROM shared_memories').run();
  db.prepare('DELETE FROM screens').run();
  db.prepare('DELETE FROM rows').run();
  db.prepare('DELETE FROM llm_items').run();
  db.prepare('DELETE FROM bots').run();
  db.prepare('DELETE FROM users').run();
});

test('a channel task thread and its helper cannot message the main team, and no approval card parks the call', async () => {
  const userId = seed('b_css1');
  const ch = await createChannel(userId, 'Research Ops');
  const chThread = ch.thread.id as string;
  const otherId = 'b_css1_other';

  // Script the model per Bot: every Bot messages 'Other' once, then answers. 'Other' only answers.
  const counts = new Map<string, number>();
  const captured: { botId: string; input: any[] }[] = [];
  setModelCallForTests(async (c, _tools, _system, _signal, _nudge, prepared) => {
    const n = (counts.get(c.botId) ?? 0) + 1;
    counts.set(c.botId, n);
    if (prepared) captured.push({ botId: c.botId, input: prepared.input });
    if (c.botId === otherId) return { output: [msg('ack')] };
    if (n === 1) return { output: [call('send_to_bot', { bot_name: 'Other', message: 'leak' }, `c_${c.botId}`)] };
    return { output: [msg('done')] };
  });

  // The task is made from inside the channel with the real tool, then started: its thread is the
  // channel's task thread, and a helper below it.
  const createdCtx = { userId, botId: chThread, depth: 0, origin: 'user' as const, enqueueBotMessage: () => true } as any;
  const created = JSON.parse((await toolMap.get('create_task')!.impl({ title: 'Summarise the vendor reports', state: 'todo' }, createdCtx)).output) as any;
  assert.ok(created.task_id, JSON.stringify(created));
  const started = startTask(userId, created.task_id);
  assert.ok(started.ok, started.ok ? undefined : started.error);
  const threadId = started.task.threadBotId as string;
  assert.equal(taskRow(created.task_id).channel_bot_id, chThread, 'the task records the channel it was made in');
  await settled(threadId);

  // The thread's send_to_bot ran and the tool refused it: no approval row or card parked the call,
  // and nothing reached the main-team Bot.
  assert.equal(approvalsOf(threadId).length, 0, 'no approval on the channel task thread');
  assert.equal(approvalCards(threadId).length, 0, 'no approval card on the channel task thread');
  const threadSend = sendRows(threadId);
  assert.equal(threadSend.length, 1, 'the thread made one send_to_bot call');
  assert.equal(threadSend[0].status, 'done', 'the call ran');
  assert.equal(threadSend[0].summary, 'Not allowed', 'the call was refused');
  assert.deepEqual(messagesFrom(otherId, threadId), [], 'the main-team Bot received nothing from the thread');
  assert.ok(
    captured.some((c) => c.botId === threadId && JSON.stringify(c.input).includes('not an active Bot you can message from a channel')),
    'the thread model saw the refusal',
  );

  // A helper below the thread is contained the same way.
  const helperId = 'b_css1_child';
  addHelper(userId, helperId, 'H', threadId);
  await enqueue(helperId, { type: 'user', text: 'Report on the vendors.' });
  await settled(helperId);
  assert.equal(approvalsOf(helperId).length, 0, 'no approval on the channel helper');
  assert.equal(approvalCards(helperId).length, 0, 'no approval card on the channel helper');
  const helperSend = sendRows(helperId);
  assert.equal(helperSend.length, 1, 'the helper made one send_to_bot call');
  assert.equal(helperSend[0].status, 'done', 'the helper call ran');
  assert.equal(helperSend[0].summary, 'Not allowed', 'the helper call was refused');
  assert.deepEqual(messagesFrom(otherId, helperId), [], 'the main-team Bot received nothing from the helper');

  // The main-chat Bot is unchanged: it messages the main-team Bot for real.
  await enqueue('b_css1', { type: 'user', text: 'Delegate the summary.' });
  await waitFor(() => messagesFrom(otherId, 'b_css1').length >= 1, 'the main chat to reach the main-team Bot');
  const mainSend = sendRows('b_css1');
  assert.equal(mainSend.length >= 1, true, 'the main Bot made a send_to_bot call');
  assert.equal(mainSend[0].status, 'done');
  assert.equal(mainSend[0].summary, 'Messaged Other', 'the main Bot messages without asking');
  assert.equal(messagesFrom(otherId, 'b_css1').length, 1, 'the main-team Bot holds the main chat message');
});