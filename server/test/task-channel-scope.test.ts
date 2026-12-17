import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { channelsApi, channelScopeOf, initChannels, deleteChannel } from '../src/channels.js';
import { createTask, startTask } from '../src/task-threads.js';
import { initSubagents } from '../src/agent/subagents.js';
import { initRooms } from '../src/agent/rooms.js';
import { isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { toolMap, type ToolCtx } from '../src/agent/tools.js';
import { systemPrompt } from '../src/agent/prompt.js';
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
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
  return userId;
}

const cookie = (userId: string) => `taskbot_session=tok_${userId}`;
const msg = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

/** Script the model: the given outputs in order, the last one repeated. */
function script(...steps: any[][]) {
  let i = 0;
  setModelCallForTests(async () => ({ output: steps[Math.min(i++, steps.length - 1)] }));
}

const settled = async (botId: string) => {
  const deadline = Date.now() + 5000;
  while ((isBotBusy(botId) || db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId)) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(!isBotBusy(botId), `${botId} is still busy`);
  assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId), `${botId} still has a pending turn`);
};

async function createChannel(userId: string, name: string, purpose = '') {
  const res = await app.request('/api/channels', {
    method: 'POST',
    headers: { cookie: cookie(userId), 'content-type': 'application/json' },
    body: JSON.stringify({ name, icon: 'topic', color: 'blue', purpose }),
  });
  assert.equal(res.status, 200);
  return (await res.json() as any).channel;
}

const callAs = async (name: string, userId: string, botId: string, args: any = {}, origin: 'user' | 'self' = 'user') => {
  const ctx = { userId, botId, depth: 0, origin, enqueueBotMessage: () => true } as unknown as ToolCtx;
  return toolMap.get(name)!.impl(args, ctx);
};

const taskRow = (id: string) => db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as any;

/** Create a task from a channel thread with the real tool, start it, and wait for its first turn. */
async function startChannelTask(userId: string, channelThreadId: string, title: string) {
  const res = await callAs('create_task', userId, channelThreadId, { title, state: 'todo' });
  const { task_id: taskId } = JSON.parse(String(res.output)) as any;
  assert.ok(taskId, `create_task returned ${res.output}`);
  script([msg('done')]);
  const started = startTask(userId, taskId);
  assert.ok(started.ok, started.ok ? undefined : started.error);
  const threadId = started.task.threadBotId as string;
  assert.ok(threadId);
  await settled(threadId);
  return { taskId: taskId as string, threadId };
}

const addHelper = (userId: string, id: string, name: string, parentId: string) => {
  const t = now();
  db.prepare('INSERT INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, userId, name, parentId, t, t);
};

afterEach(async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await settled(b.id).catch(() => undefined);
  mock.restoreAll();
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  db.prepare('DELETE FROM commitments').run();
  db.prepare('DELETE FROM deliverable_versions').run();
  db.prepare('DELETE FROM deliverables').run();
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

test('a task started from a channel keeps the channel scope for its thread and helpers', async () => {
  const userId = seed('b_tcs1');
  const ch = await createChannel(userId, 'Research Ops', 'Vendor research and comparisons');
  const chThread = ch.thread.id as string;

  const { taskId, threadId } = await startChannelTask(userId, chThread, 'Summarise the vendor reports');

  // The task records the channel it was made in, and its thread and helpers take that channel's scope.
  assert.equal(taskRow(taskId).channel_bot_id, chThread, 'the task records the channel it was made in');
  assert.equal(channelScopeOf(threadId), chThread, 'the task thread is scoped to the channel');
  addHelper(userId, 'b_tcs1_child', 'H', threadId);
  assert.equal(channelScopeOf('b_tcs1_child'), chThread, 'a helper below the thread is scoped to the channel');

  // Documents: one in the main scope, one in the channel; the thread sees and writes only the channel's.
  const mainDoc = JSON.parse(String((await callAs('save_deliverable', userId, 'b_tcs1', { title: 'Main doc', text: 'x' })).output)) as any;
  const chDoc = JSON.parse(String((await callAs('save_deliverable', userId, chThread, { title: 'Channel doc', text: 'y' })).output)) as any;
  assert.ok(mainDoc.id && chDoc.id);
  const threadList = JSON.parse(String((await callAs('list_deliverables', userId, threadId)).output)) as any[];
  assert.deepEqual(threadList.map((d) => d.title), ['Channel doc'], 'the thread lists only the channel documents');
  const helperList = JSON.parse(String((await callAs('list_deliverables', userId, 'b_tcs1_child')).output)) as any[];
  assert.deepEqual(helperList.map((d) => d.title), ['Channel doc'], 'a helper below the thread sees the same scope');
  const saved = JSON.parse(String((await callAs('save_deliverable', userId, threadId, { title: 'Thread doc', text: 'z' })).output)) as any;
  assert.equal(
    (db.prepare('SELECT channel_bot_id FROM deliverables WHERE id=?').get(saved.id) as any).channel_bot_id,
    chThread,
    'what the thread saves carries the channel scope',
  );
  const mainList = JSON.parse(String((await callAs('list_deliverables', userId, 'b_tcs1')).output)) as any[];
  assert.deepEqual(mainList.map((d) => d.title), ['Main doc'], 'the main chat does not list the thread document');
  const chList = JSON.parse(String((await callAs('list_deliverables', userId, chThread)).output)) as any[];
  assert.ok(chList.some((d) => d.id === saved.id), 'the channel lists the thread document');

  // Commitments: the thread and its helper see only the channel's open commitments.
  await callAs('track_commitment', userId, chThread, { direction: 'by_user', summary: 'channel promise' });
  await callAs('track_commitment', userId, 'b_tcs1', { direction: 'by_user', summary: 'main promise' });
  db.prepare("UPDATE commitments SET status='open' WHERE user_id=?").run(userId);
  const threadCmts = JSON.parse(String((await callAs('list_commitments', userId, threadId)).output)) as any[];
  assert.deepEqual(threadCmts.map((c) => c.summary), ['channel promise'], 'the thread lists only the channel commitments');
  const helperCmts = JSON.parse(String((await callAs('list_commitments', userId, 'b_tcs1_child')).output)) as any[];
  assert.deepEqual(helperCmts.map((c) => c.summary), ['channel promise'], 'a helper below the thread sees the same scope');

  // A task made in the main chat is unchanged: no channel, main scope.
  const mainTask = createTask(userId, 'Main chat task');
  assert.ok(mainTask.ok);
  script([msg('done')]);
  const started2 = startTask(userId, mainTask.task.id);
  assert.ok(started2.ok);
  const mainThread = started2.task.threadBotId as string;
  await settled(mainThread);
  assert.equal(taskRow(mainTask.task.id).channel_bot_id, null, 'a main-chat task has no channel');
  assert.equal(channelScopeOf(mainThread), null, 'a main-chat task thread is in the main scope');
  const mainList2 = JSON.parse(String((await callAs('list_deliverables', userId, mainThread)).output)) as any[];
  assert.deepEqual(mainList2.map((d) => d.title), ['Main doc'], 'the main task thread stays in the main scope');
});

test('a channel task thread and its helpers carry the channel purpose line', async () => {
  const userId = seed('b_tcs2');
  const ch = await createChannel(userId, 'Research Ops', 'Vendor research and comparisons');
  const chThread = ch.thread.id as string;
  const { threadId } = await startChannelTask(userId, chThread, 'Summarise the vendor reports');
  addHelper(userId, 'b_tcs2_child', 'H', threadId);

  for (const botId of [chThread, threadId, 'b_tcs2_child']) {
    const p = await systemPrompt(userId, botId);
    assert.ok(p.includes('You are a channel thread'), `${botId} carries the channel line`);
    assert.ok(p.includes('"Research Ops"'), `${botId} names the channel`);
    assert.ok(p.includes('Vendor research and comparisons'), `${botId} carries the channel purpose`);
  }
});

test('a channel task thread reads the primary current instructions, not the copy made at creation', async () => {
  const userId = seed('b_tcs5');
  const ch = await createChannel(userId, 'Research Ops', 'Vendor research');
  const chThread = ch.thread.id as string;
  const { threadId } = await startChannelTask(userId, chThread, 'Summarise the vendor reports');
  addHelper(userId, 'b_tcs5_child', 'H', threadId);
  const instructionsOf = (botId: string) => (db.prepare('SELECT instructions FROM bots WHERE id=?').get(botId) as any).instructions;
  // The channel thread and the task thread copied the primary's instructions when they were made.
  assert.equal(instructionsOf(chThread), 'KEEP THESE INSTRUCTIONS');
  assert.equal(instructionsOf(threadId), 'KEEP THESE INSTRUCTIONS');
  db.prepare('UPDATE bots SET instructions=? WHERE id=?').run('NEW STANDING INSTRUCTIONS', 'b_tcs5');

  for (const botId of [chThread, threadId, 'b_tcs5_child']) {
    const p = await systemPrompt(userId, botId);
    assert.ok(p.includes('NEW STANDING INSTRUCTIONS'), `${botId} reads the primary's current instructions`);
    assert.ok(!p.includes('KEEP THESE INSTRUCTIONS'), `${botId} still shows the stale copy`);
  }
  // The copies in the rows stay as they are: there is no migration.
  assert.equal(instructionsOf(chThread), 'KEEP THESE INSTRUCTIONS');
  assert.equal(instructionsOf(threadId), 'KEEP THESE INSTRUCTIONS');
});

test('a channel thread, its task thread and its helpers are not told to delegate to the team', async () => {
  const userId = seed('b_tcs3');
  // A second visible Bot makes the main chat's team list non-empty, so its presence is asserted too.
  const t = now();
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_tcs3_other', userId, 'Other', t, t);
  const ch = await createChannel(userId, 'Research Ops', 'Vendor research');
  const chThread = ch.thread.id as string;
  const { threadId } = await startChannelTask(userId, chThread, 'Summarise the vendor reports');
  addHelper(userId, 'b_tcs3_child', 'H', threadId);

  for (const botId of [chThread, threadId, 'b_tcs3_child']) {
    const p = await systemPrompt(userId, botId);
    assert.ok(!p.includes('send_to_bot to delegate'), `${botId} is not told to delegate`);
    assert.ok(!p.includes('Other Bots on the team'), `${botId} has no team list`);
    assert.ok(!p.includes('only Bot on the team'), `${botId} has no team placeholder`);
  }

  // The main chat keeps both lines.
  const pm = await systemPrompt(userId, 'b_tcs3');
  assert.ok(pm.includes('send_to_bot to delegate'), 'the main Bot is told to delegate');
  assert.ok(pm.includes('Other Bots on the team'), 'the main Bot has the team list');
  assert.ok(pm.includes('- Other'), 'the team list names the other Bot');

  // A task thread in the main chat is unchanged: it still carries the team lines.
  const mainTask = createTask(userId, 'Main chat task');
  assert.ok(mainTask.ok);
  script([msg('done')]);
  const started = startTask(userId, mainTask.task.id);
  assert.ok(started.ok);
  const mainThread = started.task.threadBotId as string;
  await settled(mainThread);
  const pt = await systemPrompt(userId, mainThread);
  assert.ok(pt.includes('send_to_bot to delegate'), 'a main-chat task thread still carries the delegation line');
  assert.ok(pt.includes('Other Bots on the team'), 'a main-chat task thread still has the team list');
  assert.ok(!pt.includes('You are a channel thread'), 'a main-chat task thread has no channel line');
});

test('deleting a channel clears the channel link of its tasks', async () => {
  const userId = seed('b_tcs4');
  const ch = await createChannel(userId, 'Research Ops', 'Vendor research');
  const chThread = ch.thread.id as string;
  const { taskId, threadId } = await startChannelTask(userId, chThread, 'Summarise the vendor reports');
  assert.equal(taskRow(taskId).channel_bot_id, chThread);

  deleteChannel(userId, db.prepare('SELECT * FROM channels WHERE id=?').get(ch.id) as any);

  assert.equal(taskRow(taskId).channel_bot_id, null, 'the task link is cleared');
  assert.equal(taskRow(taskId).bot_id, 'b_tcs4', 'the task goes back to the primary Bot');
  assert.equal(channelScopeOf(threadId), null, 'the task thread falls back to the main scope');
});