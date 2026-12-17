import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { channelRootOf, channelsApi, initChannels } from '../src/channels.js';
import { createSubagent, initSubagents } from '../src/agent/subagents.js';
import { startTask } from '../src/task-threads.js';
import { initRooms } from '../src/agent/rooms.js';
import { enqueue, isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { listRows } from '../src/store.js';
import { toolMap } from '../src/agent/tools.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { fireCheckin, setSelfEnqueueForTests } from '../src/proactive.js';
import { mainScopeItems } from '../src/scanner.js';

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
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(`${id}_other`, userId, 'Other', t, t);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
  return userId;
}

const cookie = (userId: string) => `taskbot_session=tok_${userId}`;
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

async function createChannel(userId: string, name: string) {
  const res = await app.request('/api/channels', {
    method: 'POST',
    headers: { cookie: cookie(userId), 'content-type': 'application/json' },
    body: JSON.stringify({ name, icon: 'topic', color: 'blue', purpose: '' }),
  });
  assert.equal(res.status, 200);
  return (await res.json() as any).channel;
}

const sendRows = (botId: string) =>
  listRows(botId).filter((r) => r.kind === 'tool-call').map((r) => r.body as any).filter((b) => b.name === 'send_to_bot');
const messagesFrom = (botId: string, fromId: string) =>
  listRows(botId).filter((r) => r.kind === 'message').map((r) => r.body as any).filter((b) => b.from?.id === fromId);

afterEach(async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await settled(b.id).catch(() => undefined);
  setModelCallForTests(null);
  setSelfEnqueueForTests(null);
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

test('the main chat cannot message a helper that lives in a channel', async () => {
  const userId = seed('b_leak1');
  const mainId = 'b_leak1';
  const ch = await createChannel(userId, 'Research Ops');
  const sub = createSubagent(ch.thread.id as string, 'Check the vendor reports.', 'Vendor scan');

  const counts = new Map<string, number>();
  const captured: { botId: string; input: any[] }[] = [];
  setModelCallForTests(async (c, _tools, _system, _signal, _nudge, prepared) => {
    if (prepared) captured.push({ botId: c.botId, input: prepared.input });
    if (c.botId !== mainId) return { output: [msg('done')] };
    const n = (counts.get(c.botId) ?? 0) + 1;
    counts.set(c.botId, n);
    if (n === 1) return { output: [call('send_to_bot', { bot_name: sub.name, message: 'what do the reports say?' }, `c_${c.botId}`)] };
    return { output: [msg('done')] };
  });

  await enqueue(mainId, { type: 'user', text: 'Ask the channel helper about the vendors.' });
  await settled(mainId);

  const send = sendRows(mainId);
  assert.equal(send.length, 1, 'the main Bot made one send_to_bot call');
  assert.equal(send[0].status, 'done', 'the call ran');
  assert.equal(send[0].summary, 'Not allowed', 'the call was refused');
  assert.ok(!String(send[0].output).startsWith('Sent to'), String(send[0].output));
  assert.deepEqual(messagesFrom(sub.id, mainId), [], 'the channel helper received nothing');
  assert.deepEqual(messagesFrom(mainId, sub.id), [], 'no reply came back into the main chat');
  assert.ok(
    captured.some((c) => c.botId === mainId && JSON.stringify(c.input).includes('not an active Bot you can message')),
    'the main chat model saw the refusal',
  );
});

test('the main chat cannot message the helper of a channel task thread', async () => {
  const userId = seed('b_leak5');
  const mainId = 'b_leak5';
  const ch = await createChannel(userId, 'Research Ops');
  const chThread = ch.thread.id as string;

  // A task made from inside the channel with the real tool, then started: its thread is the
  // channel's task thread, and a helper below it is the channel's helper.
  const createdCtx = { userId, botId: chThread, depth: 0, origin: 'user' as const, enqueueBotMessage: () => true } as any;
  const created = JSON.parse((await toolMap.get('create_task')!.impl({ title: 'Summarise the vendor reports', state: 'todo' }, createdCtx)).output) as any;
  assert.ok(created.task_id, JSON.stringify(created));
  setModelCallForTests(async () => ({ output: [msg('done')] }));
  const started = startTask(userId, created.task_id);
  assert.ok(started.ok);
  const threadId = started.task.threadBotId as string;
  await settled(threadId);
  const sub = createSubagent(threadId, 'Check the vendor reports.', 'Vendor scan');

  assert.equal(channelRootOf(threadId), chThread, 'the task thread is scoped to the channel');
  assert.equal(channelRootOf(sub.id), chThread, 'the helper is scoped to the channel');

  const counts = new Map<string, number>();
  const captured: { botId: string; input: any[] }[] = [];
  setModelCallForTests(async (c, _tools, _system, _signal, _nudge, prepared) => {
    if (prepared) captured.push({ botId: c.botId, input: prepared.input });
    if (c.botId !== mainId) return { output: [msg('done')] };
    const n = (counts.get(c.botId) ?? 0) + 1;
    counts.set(c.botId, n);
    if (n === 1) return { output: [call('send_to_bot', { bot_name: sub.name, message: 'what do the reports say?' }, `c_${c.botId}`)] };
    return { output: [msg('done')] };
  });

  await enqueue(mainId, { type: 'user', text: 'Ask the channel task helper about the vendors.' });
  await settled(mainId);

  const send = sendRows(mainId);
  assert.equal(send.length, 1, 'the main Bot made one send_to_bot call');
  assert.equal(send[0].status, 'done', 'the call ran');
  assert.equal(send[0].summary, 'Not allowed', 'the call was refused');
  assert.ok(!String(send[0].output).startsWith('Sent to'), String(send[0].output));
  assert.deepEqual(messagesFrom(sub.id, mainId), [], 'the helper received nothing');
  assert.deepEqual(messagesFrom(mainId, sub.id), [], 'no reply came back into the main chat');
  assert.ok(
    captured.some((c) => c.botId === mainId && JSON.stringify(c.input).includes('not an active Bot you can message')),
    'the main chat model saw the refusal',
  );
});
test('a routine that ran in a channel is not the main chat news', () => {
  const t = now();
  const userId = 'u_leak2';
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'leak2@example.test', 'L', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_leak2', userId, 'B', 1, t, t);
  db.prepare("INSERT OR REPLACE INTO bots(id,user_id,name,label,hidden,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run('b_leak2_ch', userId, 'Channel', 'Channel', 1, t, t);
  db.prepare('INSERT OR IGNORE INTO channels(id,user_id,name,slug,icon,color,purpose,thread_bot_id,greeting_pending,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run('chn_leak2', userId, 'Channel', 'ch-leak2', 'topic', 'blue', '', 'b_leak2_ch', 0, t, t);
  const addRoutine = (id: string, botId: string, name: string) =>
    db.prepare('INSERT OR REPLACE INTO routines(id,bot_id,name,prompt,schedule,timezone,last_run_at,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, botId, name, 'p', 'daily', 'UTC', t, t);
  addRoutine('rt_leak2_main', 'b_leak2', 'Main digest');
  addRoutine('rt_leak2_ch', 'b_leak2_ch', 'Channel digest');

  let text = '';
  setSelfEnqueueForTests((_botId, tx) => { text = tx; return true; });
  assert.equal(fireCheckin(userId, 0, true), 'sent');
  assert.ok(text.includes('Main digest'), text);
  assert.ok(!text.includes('Channel digest'), 'a channel routine run is left out of the main check-in');
});

test('the scan limit counts findings, not the approval cards that bury them', () => {
  const t = now();
  const userId = 'u_leak3';
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'leak3@example.test', 'L', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_leak3', userId, 'B', 1, t, t);
  const insertItem = (id: string, key: string, kind: string, at: number) =>
    db.prepare("INSERT OR REPLACE INTO inbox_items(id,user_id,bot_id,kind,priority,title,body,recommendation,source,dedupe_key,status,created_at,updated_at) VALUES (?,'u_leak3',?,?,'urgent',?,'','','',?,'open',?,?)")
      .run(id, 'b_leak3', kind, `Item ${id}`, key, at, at);
  // Thirty newer items a scan never lists, each dropped by one of the rules.
  const buried: [string, string][] = [
    ['decision', 'approval:a'], ['finding', 'approval:b'], ['finding', 'restart:c'],
    ['finding', 'stall:d'], ['finding', 'account:e'], ['finding', 'objective:f'],
  ];
  for (let i = 0; i < 30; i++) {
    const [kind, key] = buried[i % buried.length];
    insertItem(`inb_leak3_${i}`, `${key}${i}`, kind, t + 100 + i);
  }
  // Five older findings, the only things worth listing.
  for (let i = 0; i < 5; i++) insertItem(`inb_leak3_find_${i}`, `finding-${i}`, 'finding', t + i);

  assert.deepEqual(mainScopeItems(userId).map((i) => i.dedupeKey), ['finding-4', 'finding-3', 'finding-2', 'finding-1', 'finding-0']);
});

test('a channel cannot make a group, and the main chat still can', async () => {
  const userId = seed('b_leak4');
  const ch = await createChannel(userId, 'Research Ops');
  const ctx = { userId, depth: 0, origin: 'user' as const, enqueueBotMessage: () => true };
  const roomsOf = () => (db.prepare("SELECT id FROM bots WHERE user_id=? AND kind='room'").all(userId) as any[]).length;

  const fromChannel = await toolMap.get('create_group')!.impl({ name: 'Vendor group', bot_names: ['B', 'Other'] }, { ...ctx, botId: ch.thread.id } as any);
  assert.equal(fromChannel.output, "Groups can't be created from a channel.");
  assert.equal(fromChannel.summary, 'Not allowed');
  assert.equal(roomsOf(), 0, 'no group was made');

  const fromMain = await toolMap.get('create_group')!.impl({ name: 'Vendor group', bot_names: ['B', 'Other'] }, { ...ctx, botId: 'b_leak4' } as any);
  assert.equal(JSON.parse(fromMain.output).ok, true, String(fromMain.output));
  assert.equal(roomsOf(), 1, 'the main chat makes its group');
});
