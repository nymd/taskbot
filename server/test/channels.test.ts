import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { api } from '../src/routes.js';
import { roomsApi } from '../src/routes-rooms.js';
import { channelsApi, channelScopeOf, initChannels, CHANNEL_GREETING } from '../src/channels.js';
import { listRows, loadHistory } from '../src/store.js';
import { initSubagents } from '../src/agent/subagents.js';
import { setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { TOOLS, type ToolCtx } from '../src/agent/tools.js';
import { systemPrompt } from '../src/agent/prompt.js';
import { createRoom, initRooms } from '../src/agent/rooms.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';

initSubagents();
initRooms();
initChannels();
setComposioToolsForTests(async () => []);
setContextTokensForTests(null);

const app = new Hono()
  .route('/api/channels', channelsApi)
  .route('/api/rooms', roomsApi)
  .route('/api', api);

function seed(id: string, primary = false): string {
  const t = now();
  const userId = `u_${id}`;
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,instructions,effort,avatar_shape,avatar_color,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, 'B', primary ? 'KEEP THESE INSTRUCTIONS' : '', primary ? 'high' : 'medium', primary ? 'star' : 'blob', primary ? 'red' : 'blue', primary ? 1 : 0, t, t);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
  return `taskbot_session=tok_${userId}`;
}

const cookie = (id: string) => `taskbot_session=tok_u_${id}`;
const botRow = (id: string) => db.prepare('SELECT * FROM bots WHERE id=?').get(id) as any;
const channelRow = (id: string) => db.prepare('SELECT * FROM channels WHERE id=?').get(id) as any;

async function createChannel(session: string, name: string, extra: Record<string, any> = {}) {
  const res = await app.request('/api/channels', {
    method: 'POST',
    headers: { cookie: session, 'content-type': 'application/json' },
    body: JSON.stringify({ name, icon: 'topic', color: 'blue', purpose: 'Focus here', ...extra }),
  });
  assert.equal(res.status, 200);
  return (await res.json() as any).channel;
}

const sendToBot = TOOLS.find((t) => t.name === 'send_to_bot')!.impl;

function fakeCtx(userId: string, botId: string, sent: { from: string; to: string; text: string }[]): ToolCtx {
  return {
    userId,
    botId,
    depth: 0,
    origin: 'user',
    enqueueBotMessage: (from: string, to: string, text: string) => {
      sent.push({ from, to, text });
      return true;
    },
  };
}

afterEach(async () => {
  mock.restoreAll();
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  db.prepare('DELETE FROM channels').run();
  db.prepare('DELETE FROM task_drafts').run();
  db.prepare('DELETE FROM tasks').run();
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM routines').run();
  db.prepare('DELETE FROM memories').run();
  db.prepare('DELETE FROM shared_memories').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM screens').run();
  db.prepare('DELETE FROM rows').run();
  db.prepare('DELETE FROM llm_items').run();
  db.prepare('DELETE FROM bots').run();
  db.prepare('DELETE FROM users').run();
});

test('create makes the channel, its hidden thread and the greeting row', async () => {
  seed('b_ch1', true);
  const ch = await createChannel(cookie('b_ch1'), 'Research Ops', { purpose: 'Vendor research and comparisons' });
  assert.equal(ch.name, 'Research Ops');
  assert.equal(ch.slug, 'research-ops');
  assert.equal(ch.icon, 'topic');
  assert.equal(ch.color, 'blue');
  assert.equal(ch.purpose, 'Vendor research and comparisons');
  assert.equal(ch.greetingPending, true);
  assert.equal(ch.unread, false);
  assert.equal(ch.thread.id, ch.thread.id);
  assert.ok(ch.thread);
  assert.equal(ch.thread.live.botId, ch.thread.id);

  const t = botRow(ch.thread.id);
  assert.equal(t.label, 'Channel');
  assert.equal(t.hidden, 1);
  assert.equal(t.parent_bot_id, null);
  assert.equal(t.name, 'Research Ops');
  assert.equal(t.description, 'Vendor research and comparisons');
  assert.equal(t.user_id, 'u_b_ch1');
  assert.equal(t.is_primary, 0);
  // The thread copies the primary's look, effort and instructions.
  assert.equal(t.avatar_shape, 'star');
  assert.equal(t.avatar_color, 'red');
  assert.equal(t.effort, 'high');
  assert.equal(t.instructions, 'KEEP THESE INSTRUCTIONS');

  // The greeting is the first assistant row and the first model-history item.
  const rows = listRows(ch.thread.id).filter((r) => r.kind === 'message');
  assert.equal(rows.length, 1);
  assert.equal((rows[0].body as any).role, 'assistant');
  assert.equal((rows[0].body as any).text, CHANNEL_GREETING);
  const history = loadHistory(ch.thread.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].role, 'assistant');
  assert.equal(history[0].content[0].text, CHANNEL_GREETING);

  // The channel appears in the list with the live thread.
  const list = await app.request('/api/channels', { headers: { cookie: cookie('b_ch1') } });
  assert.equal(list.status, 200);
  const { channels } = await list.json() as any;
  assert.equal(channels.length, 1);
  assert.equal(channels[0].id, ch.id);
  assert.equal(channels[0].thread.id, ch.thread.id);
});

test('a channel whose thread row is gone is left out of the list; unread is a boolean', async () => {
  const session = seed('b_chD', true);
  seed('b_chD2');
  const ch = await createChannel(cookie('b_chD'), 'Ghost thread');
  const ch2 = await createChannel(cookie('b_chD'), 'Healthy');
  const t = now();
  db.prepare('UPDATE bots SET unread=2 WHERE id=?').run(ch2.thread.id);
  db.prepare('DELETE FROM bots WHERE id=?').run(ch.thread.id);

  const list = await app.request('/api/channels', { headers: { cookie: session } });
  assert.equal(list.status, 200);
  const { channels } = await list.json() as any;
  assert.deepEqual(channels.map((c: any) => c.id), [ch2.id]);
  assert.equal(channels[0].unread, true);
  assert.equal(typeof channels[0].unread, 'boolean');
  assert.ok(channels[0].thread.live);
  assert.equal(channels[0].thread.live.botId, ch2.thread.id);
});

test('purpose is optional; slug collisions get a numeric suffix', async () => {
  seed('b_ch2', true);
  const a = await createChannel(cookie('b_ch2'), 'Research');
  assert.equal(a.slug, 'research');
  const b = await createChannel(cookie('b_ch2'), 'Research!');
  assert.equal(b.slug, 'research-2');
  const c = await createChannel(cookie('b_ch2'), 'Research?');
  assert.equal(c.slug, 'research-3');
  const d = await createChannel(cookie('b_ch2'), '!!!', { purpose: undefined });
  assert.equal(d.slug, 'channel');
  assert.equal(d.purpose, '');
  const e = await createChannel(cookie('b_ch2'), 'Research Again');
  assert.equal(e.slug, 'research-again');
});

test('routes are owner-scoped: another user and anonymous get 404/401', async () => {
  const session = seed('b_ch3', true);
  seed('b_ch3x');
  const ch = await createChannel(session, 'Private');
  const foreign = await app.request(`/api/channels/${ch.id}`, { method: 'PATCH', headers: { cookie: cookie('b_ch3x'), 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Taken over' }) });
  assert.equal(foreign.status, 404);
  const foreignDelete = await app.request(`/api/channels/${ch.id}`, { method: 'DELETE', headers: { cookie: cookie('b_ch3x') } });
  assert.equal(foreignDelete.status, 404);
  const anonymous = await app.request('/api/channels', { headers: {} });
  assert.equal(anonymous.status, 401);
  const list = await app.request('/api/channels', { headers: { cookie: cookie('b_ch3x') } });
  assert.deepEqual(((await list.json() as any).channels).map((c: any) => c.id), []);
});

test('greeting choice clears greetingPending; a bad choice is 400', async () => {
  const session = seed('b_ch4', true);
  const ch = await createChannel(session, 'Greet');
  const bad = await app.request(`/api/channels/${ch.id}/greeting`, {
    method: 'POST',
    headers: { cookie: session, 'content-type': 'application/json' },
    body: JSON.stringify({ choice: 'maybe' }),
  });
  assert.equal(bad.status, 400);
  for (const choice of ['yes', 'no', 'later']) {
    const res = await app.request(`/api/channels/${ch.id}/greeting`, {
      method: 'POST',
      headers: { cookie: session, 'content-type': 'application/json' },
      body: JSON.stringify({ choice }),
    });
    assert.equal(res.status, 200);
    const { channel } = await res.json() as any;
    assert.equal(channel.greetingPending, false);
    assert.equal(channelRow(ch.id).greeting_pending, 0);
  }
});

test('create validates name, icon, color, purpose and requires a primary Bot', async () => {
  seed('b_ch5', true);
  seed('b_ch5np');
  const post = (session: string, body: any) =>
    app.request('/api/channels', { method: 'POST', headers: { cookie: session, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post(cookie('b_ch5'), { name: '   ', icon: 'x', color: 'blue' })).status, 400);
  assert.equal((await post(cookie('b_ch5'), { name: 'No icon', color: 'blue' })).status, 400);
  assert.equal((await post(cookie('b_ch5'), { name: 'Bad icon', icon: 'Bad Icon!', color: 'blue' })).status, 400);
  assert.equal((await post(cookie('b_ch5'), { name: 'No color', icon: 'topic' })).status, 400);
  assert.equal((await post(cookie('b_ch5'), { name: 'Long purpose', icon: 'topic', color: 'blue', purpose: 'p'.repeat(2001) })).status, 400);
  assert.equal((await post(cookie('b_ch5np'), { name: 'Orphan', icon: 'topic', color: 'blue' })).status, 409);
});

test('patch renames the channel and its thread; the slug never changes', async () => {
  const session = seed('b_ch6', true);
  const ch = await createChannel(session, 'Old name');
  const res = await app.request(`/api/channels/${ch.id}`, {
    method: 'PATCH',
    headers: { cookie: session, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'New name', icon: 'star', color: 'red', purpose: 'New purpose' }),
  });
  assert.equal(res.status, 200);
  const { channel } = await res.json() as any;
  assert.equal(channel.name, 'New name');
  assert.equal(channel.slug, 'old-name');
  assert.equal(channel.icon, 'star');
  assert.equal(channel.color, 'red');
  assert.equal(channel.purpose, 'New purpose');
  const t = botRow(ch.thread.id);
  assert.equal(t.name, 'New name');
  assert.equal(t.description, 'New purpose');
});

test('delete removes the channel and its thread subtree, re-homes tasks, closes inbox items', async () => {
  const session = seed('b_ch7', true);
  const ch = await createChannel(session, 'Delete me');
  const threadId = ch.thread.id;
  const t = now();
  db.prepare('INSERT INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_ch7_child', 'u_b_ch7', 'Helper', threadId, t, t);
  db.prepare('INSERT INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_ch7_grand', 'u_b_ch7', 'Grand', 'b_ch7_child', t, t);
  db.prepare('INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('t_ch7a', threadId, 'Owned by the thread', 'todo', t, t);
  db.prepare('INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('t_ch7b', 'b_ch7_child', 'Owned by the helper', 'todo', t, t);
  db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,created_at) VALUES (?,?,?,?,?,?)').run('r_ch7', 'b_ch7_child', 'Daily', 'do it', '0 9 * * *', t);
  db.prepare("INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)").run('ap_ch7', 'b_ch7_child', 1, 'c7', 'shell', 'pending', t);
  db.prepare("INSERT INTO inbox_items(id,user_id,bot_id,kind,priority,title,body,recommendation,source,dedupe_key,due_at,status,snoozed_until,push_pending,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run('ib_ch7', 'u_b_ch7', threadId, 'finding', 'normal', 'A finding', '', '', 'test', '', null, 'open', null, 0, t, t);

  const res = await app.request(`/api/channels/${ch.id}`, { method: 'DELETE', headers: { cookie: session } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });

  assert.equal(channelRow(ch.id), undefined);
  assert.equal(botRow(threadId), undefined);
  assert.equal(botRow('b_ch7_child'), undefined);
  assert.equal(botRow('b_ch7_grand'), undefined);
  // Tasks owned by any Bot in the subtree are re-homed onto the primary Bot.
  assert.equal((db.prepare('SELECT bot_id FROM tasks WHERE id=?').get('t_ch7a') as any).bot_id, 'b_ch7');
  assert.equal((db.prepare('SELECT bot_id FROM tasks WHERE id=?').get('t_ch7b') as any).bot_id, 'b_ch7');
  assert.equal(db.prepare('SELECT 1 FROM approvals WHERE id=?').get('ap_ch7'), undefined);
  assert.equal((db.prepare('SELECT status FROM inbox_items WHERE id=?').get('ib_ch7') as any).status, 'done');
  assert.equal(db.prepare('SELECT 1 FROM routines WHERE id=?').get('r_ch7'), undefined);
  // The primary Bot is untouched.
  assert.ok(botRow('b_ch7'));
});

test('delete is refused with 409 while an email from the channel is still being sent', async () => {
  const session = seed('b_ch10', true);
  const ch = await createChannel(session, 'Sending hold');
  const threadId = ch.thread.id;
  const t = now();
  db.prepare('INSERT INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_ch10_h', 'u_b_ch10', 'Helper', threadId, t, t);
  // A task of the channel thread and a task of a helper below it both carry the channel link.
  db.prepare('INSERT INTO tasks(id,bot_id,title,state,channel_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run('t_ch10_a', threadId, 'Vendor email', 'todo', threadId, t, t);
  db.prepare('INSERT INTO tasks(id,bot_id,title,state,channel_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run('t_ch10_b', 'b_ch10_h', 'Follow-up email', 'todo', threadId, t, t);
  // A task in the main scope with a draft of its own: it must not hold the channel.
  db.prepare('INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('t_ch10_m', 'b_ch10', 'Main task', 'todo', t, t);
  const addDraft = (id: string, taskId: string, status: string) =>
    db.prepare('INSERT INTO task_drafts(id,task_id,user_id,to_json,cc_json,bcc_json,subject,body,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, taskId, 'u_b_ch10', '["vendor@example.test"]', '[]', '[]', 'Hi', 'Body', status, t, t);
  addDraft('d_ch10_a', 't_ch10_a', 'sending');
  addDraft('d_ch10_b', 't_ch10_b', 'sending');
  addDraft('d_ch10_m', 't_ch10_m', 'sending');

  const refused = await app.request(`/api/channels/${ch.id}`, { method: 'DELETE', headers: { cookie: session } });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: 'an email from this channel is still being sent; check it first' });
  assert.ok(channelRow(ch.id), 'the channel survives the refused delete');

  // An unresolved send outcome ('unknown') holds the delete just the same; a failed one does not.
  db.prepare("UPDATE task_drafts SET status='failed' WHERE id='d_ch10_b'").run();
  db.prepare("UPDATE task_drafts SET status='unknown' WHERE id='d_ch10_a'").run();
  const refused2 = await app.request(`/api/channels/${ch.id}`, { method: 'DELETE', headers: { cookie: session } });
  assert.equal(refused2.status, 409);

  // Once the send settles, the delete goes through even while the main-scope draft is still sending.
  db.prepare("UPDATE task_drafts SET status='sent' WHERE id='d_ch10_a'").run();
  const res = await app.request(`/api/channels/${ch.id}`, { method: 'DELETE', headers: { cookie: session } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(channelRow(ch.id), undefined);
});

test('channelScopeOf walks parent_bot_id to the channel thread and is null outside any channel', async () => {
  const session = seed('b_chScope', true);
  const ch = await createChannel(session, 'Scope');
  const threadId = ch.thread.id;
  const t = now();
  db.prepare('INSERT INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_chScope_child', 'u_b_chScope', 'Helper', threadId, t, t);
  db.prepare('INSERT INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_chScope_grand', 'u_b_chScope', 'Grand', 'b_chScope_child', t, t);

  assert.equal(channelScopeOf(threadId), threadId, 'the thread itself is its own scope');
  assert.equal(channelScopeOf('b_chScope_child'), threadId, 'a helper below the thread takes the thread scope');
  assert.equal(channelScopeOf('b_chScope_grand'), threadId, 'a grandchild below the thread takes the thread scope');
  assert.equal(channelScopeOf('b_chScope'), null, 'the primary Bot is in the main scope');
  assert.equal(channelScopeOf('missing_bot'), null, 'an unknown Bot is in the main scope');
  assert.equal(channelScopeOf(null), null);
  assert.equal(channelScopeOf(undefined), null);
});

test('the channel thread never enters the bot list', async () => {
  const session = seed('b_ch8', true);
  const ch = await createChannel(session, 'Sidebar check');
  const res = await app.request('/api/bots', { headers: { cookie: session } });
  assert.equal(res.status, 200);
  const { bots } = await res.json() as any;
  assert.ok(!bots.some((b: any) => b.id === ch.thread.id));
  assert.ok(bots.some((b: any) => b.id === 'b_ch8'));
});

test('the channel prompt carries the name and purpose, not the primary memories', async () => {
  seed('b_ch9', true);
  const ch = await createChannel(cookie('b_ch9'), 'Prompt check', { purpose: 'Weekly metrics review' });
  db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES (?,?,?,?)').run('m_ch9', 'b_ch9', 'PRIMARY_MEM_SECRET', now());
  const threadPrompt = await systemPrompt('u_b_ch9', ch.thread.id);
  assert.ok(threadPrompt.includes('You are a channel thread'), threadPrompt.slice(0, 400));
  assert.ok(threadPrompt.includes('Prompt check'), threadPrompt);
  assert.ok(threadPrompt.includes('Weekly metrics review'), threadPrompt);
  assert.ok(!threadPrompt.includes('PRIMARY_MEM_SECRET'), 'the primary memory leaked into the channel prompt');
  const primaryPrompt = await systemPrompt('u_b_ch9', 'b_ch9');
  assert.ok(primaryPrompt.includes('PRIMARY_MEM_SECRET'));
  assert.ok(!primaryPrompt.includes('You are a channel thread'));
});

test('a channel thread reads the primary current instructions, not the copy made at creation', async () => {
  const session = seed('b_ch11', true);
  const ch = await createChannel(cookie('b_ch11'), 'Fresh instructions');
  const threadId = ch.thread.id;
  // The thread copied the primary's instructions when it was made.
  assert.equal(botRow(threadId).instructions, 'KEEP THESE INSTRUCTIONS');
  db.prepare('UPDATE bots SET instructions=? WHERE id=?').run('NEW STANDING INSTRUCTIONS', 'b_ch11');

  const p = await systemPrompt('u_b_ch11', threadId);
  assert.ok(p.includes('NEW STANDING INSTRUCTIONS'), p);
  assert.ok(!p.includes('KEEP THESE INSTRUCTIONS'), 'the stale copy leaked into the channel prompt');
  // The copy in the row stays as it is: there is no migration.
  assert.equal(botRow(threadId).instructions, 'KEEP THESE INSTRUCTIONS');
  // The primary's own prompt carries its current instructions, as before.
  const pm = await systemPrompt('u_b_ch11', 'b_ch11');
  assert.ok(pm.includes('NEW STANDING INSTRUCTIONS'));

  // A Bot outside the channel keeps its own instructions.
  const t = now();
  db.prepare('INSERT INTO bots(id,user_id,name,instructions,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_ch11_other', 'u_b_ch11', 'Other', 'OTHER BOT INSTRUCTIONS', t, t);
  const po = await systemPrompt('u_b_ch11', 'b_ch11_other');
  assert.ok(po.includes('OTHER BOT INSTRUCTIONS'), po);
  assert.ok(!po.includes('NEW STANDING INSTRUCTIONS'), 'a Bot outside the channel reads the primary instructions');
});

test('a channel named like the primary: its helper reports to the thread; another bot messaging the name reaches the primary', async () => {
  const session = seed('b_chA', true);
  // The seeded primary Bot is named 'B'; give the channel the same name.
  const ch = await createChannel(session, 'B');
  const threadId = ch.thread.id;
  const t = now();
  db.prepare('INSERT INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_chA_child', 'u_b_chA', 'B · helper', threadId, t, t);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_chA_other', 'u_b_chA', 'Other', t, t);

  // The helper of the channel thread reports back to the thread, not to the same-named primary.
  const sent: { from: string; to: string; text: string }[] = [];
  const report = await sendToBot({ bot_name: 'B', message: 'done' }, fakeCtx('u_b_chA', 'b_chA_child', sent));
  assert.ok(!String(report.output).includes('No bot named'), String(report.output));
  assert.deepEqual(sent.map((s) => s.to), [threadId]);

  // Another Bot messaging the name reaches the primary: the channel thread is not a team member.
  sent.length = 0;
  const toName = await sendToBot({ bot_name: 'B', message: 'hi' }, fakeCtx('u_b_chA', 'b_chA_other', sent));
  assert.ok(!String(toName.output).includes('No bot named'), String(toName.output));
  assert.deepEqual(sent.map((s) => s.to), ['b_chA']);

  // The channel thread itself does not message between Bots.
  sent.length = 0;
  const fromThread = await sendToBot({ bot_name: 'Other', message: 'hi' }, fakeCtx('u_b_chA', threadId, sent));
  assert.ok(String(fromThread.output).includes('not an active Bot'), String(fromThread.output));
  assert.deepEqual(sent, []);
});

test('a subagent inside a channel can only message its own parent, never the main chat', async () => {
  const session = seed('b_chC', true);
  const ch = await createChannel(session, 'Contained');
  const threadId = ch.thread.id;
  const t = now();
  // A helper subagent spawned by the channel thread, and a grandchild one level deeper.
  db.prepare('INSERT INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_chC_helper', 'u_b_chC', 'Helper', threadId, t, t);
  db.prepare('INSERT INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_chC_grand', 'u_b_chC', 'Grand', 'b_chC_helper', t, t);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_chC_other', 'u_b_chC', 'Other', t, t);

  // The helper reports back to its parent (the channel thread): allowed.
  const sent: { from: string; to: string; text: string }[] = [];
  const report = await sendToBot({ bot_name: 'Contained', message: 'done' }, fakeCtx('u_b_chC', 'b_chC_helper', sent));
  assert.ok(!String(report.output).includes('not an active Bot'), String(report.output));
  assert.deepEqual(sent.map((s) => s.to), [threadId]);

  // The helper posting into the main chat: refused.
  sent.length = 0;
  const leak = await sendToBot({ bot_name: 'Other', message: 'channel secret' }, fakeCtx('u_b_chC', 'b_chC_helper', sent));
  assert.ok(String(leak.output).includes('not an active Bot'), String(leak.output));
  assert.deepEqual(sent, []);

  // A grandchild one level deeper is contained too: its own parent is fine, the main chat is not.
  sent.length = 0;
  const fromGrand = await sendToBot({ bot_name: 'Helper', message: 'done' }, fakeCtx('u_b_chC', 'b_chC_grand', sent));
  assert.ok(!String(fromGrand.output).includes('not an active Bot'), String(fromGrand.output));
  assert.deepEqual(sent.map((s) => s.to), ['b_chC_helper']);
  sent.length = 0;
  const grandLeak = await sendToBot({ bot_name: 'B', message: 'leak' }, fakeCtx('u_b_chC', 'b_chC_grand', sent));
  assert.ok(String(grandLeak.output).includes('not an active Bot'), String(grandLeak.output));
  assert.deepEqual(sent, []);
});

test('a channel thread cannot join a group chat', async () => {
  const session = seed('b_chB', true);
  const ch = await createChannel(session, 'Group check');
  const t = now();
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_chB_other', 'u_b_chB', 'Other', t, t);
  const roomId = createRoom('u_b_chB', 'Team', ['b_chB', 'b_chB_other']);
  const res = await app.request(`/api/rooms/${roomId}/members`, {
    method: 'PUT',
    headers: { cookie: session, 'content-type': 'application/json' },
    body: JSON.stringify({ botIds: ['b_chB', ch.thread.id, 'b_chB_other'] }),
  });
  assert.equal(res.status, 200);
  const { members } = await res.json() as any;
  assert.ok(members.includes('b_chB'));
  assert.ok(members.includes('b_chB_other'));
  assert.ok(!members.includes(ch.thread.id), 'the channel thread joined the group');
});

test('a visible bot labelled "Channel" can join a group; only hidden threads are excluded', async () => {
  const session = seed('b_chE', true);
  const t = now();
  db.prepare('INSERT INTO bots(id,user_id,name,label,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('b_chE_label', 'u_b_chE', 'Chatty', 'Channel', t, t);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_chE_other', 'u_b_chE', 'Other', t, t);
  const res = await app.request('/api/rooms', {
    method: 'POST',
    headers: { cookie: session, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Labels', botIds: ['b_chE', 'b_chE_label', 'b_chE_other'] }),
  });
  assert.equal(res.status, 200);
  const roomId = (await res.json() as any).id;
  const members = await app.request(`/api/rooms/${roomId}/members`, { headers: { cookie: session } });
  const { members: list } = await members.json() as any;
  assert.ok(list.some((m: any) => m.id === 'b_chE_label'), 'the visible bot labelled Channel was blocked from a group');
});