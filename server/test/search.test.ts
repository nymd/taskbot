import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { db, now } from '../src/db.js';
import { initChannels } from '../src/channels.js';
import { initRooms } from '../src/agent/rooms.js';

initChannels();
initRooms();

const app = createApp();

const T = 1_700_000_000_000;

let n = 0;
/** A user with a primary Bot and a session cookie. */
function seed(tag: string): { userId: string; botId: string; cookie: string } {
  n += 1;
  const userId = `u_s${n}_${tag}`;
  const botId = `b_s${n}_${tag}`;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, tag, T);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, now(), now() + 86_400_000);
  db.prepare('INSERT INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, tag, 1, T, T);
  return { userId, botId, cookie: `taskbot_session=tok_${userId}` };
}

/** A channel thread Bot under `userId`, with its channels row. */
function channel(userId: string, tag: string): string {
  const id = `bot_ch_${tag}_${userId}`;
  db.prepare(
    `INSERT INTO bots(id,user_id,name,label,hidden,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`,
  ).run(id, userId, tag, 'Channel', 1, null, T, T);
  db.prepare('INSERT INTO channels(id,user_id,name,slug,icon,color,thread_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(`chn_${tag}_${userId}`, userId, tag, `chn-${tag}-${userId}`, 'topic', 'blue', id, T, T);
  return id;
}

/** A hidden Bot under `parentId` (a task thread or a helper); `label` is 'Task' or anything else. */
function child(parentId: string, userId: string, tag: string, label = 'Helper'): string {
  const id = `bot_kid_${tag}_${parentId}`;
  db.prepare(
    `INSERT INTO bots(id,user_id,name,label,hidden,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`,
  ).run(id, userId, tag, label, 1, parentId, T, T);
  return id;
}

function message(botId: string, seq: number, text: string, at: number, role = 'user') {
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(botId, 1, seq, seq, 'message', JSON.stringify({ type: 'message', role, text }), at);
}

function task(userId: string, botId: string, id: string, over: Record<string, unknown> = {}) {
  const row = { id, bot_id: botId, title: `Task ${id}`, state: 'todo', note: '', created_at: T, updated_at: T + 1000, summary: '', description: '', channel_bot_id: null, thread_bot_id: null, ...over };
  db.prepare(
    `INSERT INTO tasks(id,bot_id,title,state,note,created_at,updated_at,summary,description,channel_bot_id,thread_bot_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(row.id, row.bot_id, row.title, row.state, row.note, row.created_at, row.updated_at, row.summary, row.description, row.channel_bot_id, row.thread_bot_id);
  return row;
}

/** A parentless hidden 'Task' Bot, like the thread a started task gets, linked via tasks.thread_bot_id. */
function taskThread(userId: string, tag: string, taskId: string): string {
  const id = `bot_tt_${tag}_${userId}`;
  db.prepare(
    `INSERT INTO bots(id,user_id,name,label,hidden,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`,
  ).run(id, userId, tag, 'Task', 1, null, T, T);
  db.prepare('UPDATE tasks SET thread_bot_id=? WHERE id=?').run(id, taskId);
  return id;
}

function get(cookie: string, path: string) {
  return app.request(path, { headers: { cookie } });
}

async function hits(cookie: string, params: Record<string, string>): Promise<any[]> {
  const qs = new URLSearchParams(params).toString();
  const res = await get(cookie, `/api/search?${qs}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { hits: any[] };
  return body.hits;
}

afterEach(() => {
  for (const t of ['file_parts', 'files', 'deliverable_versions', 'deliverables', 'task_constraints', 'task_steps', 'task_drafts', 'meetings', 'meeting_text', 'channels', 'rows', 'llm_items', 'bots', 'auth_sessions', 'users']) {
    try { db.prepare(`DELETE FROM ${t}`).run(); } catch { /* table not created yet */ }
  }
});

test('a message the user can see comes back with its target and time', async () => {
  const a = seed('a');
  message(a.botId, 1, 'deploy the staging cluster tonight', T + 5);
  const found = await hits(a.cookie, { q: 'staging', kinds: 'message' });
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].target, { botId: a.botId, generation: 1, seq: 1 });
  assert.equal(found[0].at, T + 5);
  assert.equal(found[0].channelId, null);
  assert.match(found[0].snippet, /staging/);
});

test('two users never see each other, also not by channelId', async () => {
  const a = seed('a');
  const b = seed('b');
  const bCh = channel(b.userId, 'bchan');
  message(a.botId, 1, 'zebra crossing near the office', T + 1);
  message(bCh, 1, 'zebra stripes in the plan', T + 2);
  task(a.userId, a.botId, 't_a', { description: 'zebra crossing survey' });
  task(b.userId, bCh, 't_b', { description: 'zebra crossing survey', channel_bot_id: bCh });
  task(b.userId, b.botId, 't_b2', { description: 'zebra crossing survey' });

  const aHits = await hits(a.cookie, { q: 'zebra' });
  assert.deepEqual(aHits.map((h) => h.kind).sort(), ['message', 'task']);
  assert.ok(aHits.every((h) => h.kind !== 'task' || h.target.taskId === 't_a'));
  const bHits = await hits(b.cookie, { q: 'zebra' });
  assert.deepEqual(bHits.map((h) => h.kind).sort(), ['task']);
  assert.deepEqual(bHits.map((h) => h.target.taskId), ['t_b2'], 'only the tasks in the main chat');

  // A's channel id is not A's: 404, never another user's rows.
  const res = await get(a.cookie, `/api/search?q=zebra&channelId=${bCh}`);
  assert.equal(res.status, 404);
  const own = await hits(b.cookie, { q: 'zebra', kinds: 'message', channelId: bCh });
  assert.equal(own.length, 1);
  assert.equal(own[0].channelId, bCh);
});

test('context reads the rows around a message and nothing else', async () => {
  const a = seed('a');
  const b = seed('b');
  for (let i = 1; i <= 40; i++) message(a.botId, i, `line ${i}`, T + i);
  message(b.botId, 1, 'secret line one', T + 1);
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(a.botId, 1, 41, 41, 'event', JSON.stringify({ type: 'event', event: 'computer', text: 'event noise' }), T + 21);
  const res = await get(a.cookie, `/api/search/context?botId=${a.botId}&generation=1&seq=20`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { rows: any[] };
  const seqs = body.rows.map((r) => r.seq);
  assert.ok(seqs.includes(20), 'the message itself');
  assert.ok(seqs.includes(10) && seqs.includes(30), 'ten rows before and after');
  assert.ok(!seqs.includes(9) && !seqs.includes(31), 'no more than ten each side');
  assert.ok(seqs.length <= 21);
  assert.ok(!body.rows.some((r) => r.role === 'event'), 'only message rows');
  const missing = await get(a.cookie, `/api/search/context?botId=${b.botId}&generation=1&seq=1`);
  assert.equal(missing.status, 404);
  const badGen = await get(a.cookie, `/api/search/context?botId=${a.botId}&generation=x&seq=1`);
  assert.equal(badGen.status, 400);
  const noBot = await get(a.cookie, `/api/search/context?generation=1&seq=1`);
  assert.equal(noBot.status, 404);
});

test('context keeps the newlines of message text', async () => {
  const a = seed('a');
  message(a.botId, 1, 'first line\n\nsecond line', T + 1);
  message(a.botId, 2, 'a third line', T + 2);
  const res = await get(a.cookie, `/api/search/context?botId=${a.botId}&generation=1&seq=1`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { rows: any[] };
  const first = body.rows.find((r) => r.seq === 1);
  assert.equal(first.text, 'first line\n\nsecond line', 'the context text is not flattened');
});

test('the scope is the channel, and all=1 opens every scope', async () => {
  const a = seed('a');
  const ch = channel(a.userId, 'main');
  const inCh = channel(a.userId, 'work');
  message(a.botId, 1, 'otter plan for the main chat', T + 1);
  message(ch, 1, 'otter plan in the main channel', T + 2);
  message(inCh, 1, 'otter plan inside work', T + 3);
  task(a.userId, a.botId, 't_main', { description: 'otter survey' });
  task(a.userId, a.botId, 't_work', { description: 'otter survey', channel_bot_id: inCh });
  task(a.userId, ch, 't_helper', { description: 'otter survey' });
  // The task in `ch` has no channel column but lives under a helper Bot of that channel.
  const helperBot = child(ch, a.userId, 'h1');
  db.prepare('UPDATE tasks SET bot_id=? WHERE id=?').run(helperBot, 't_helper');
  const main = await hits(a.cookie, { q: 'otter', kinds: 'message,task' });
  assert.deepEqual(main.filter((h) => h.kind === 'message').map((h) => h.target.botId), [a.botId], 'the main chat only');
  assert.deepEqual(main.filter((h) => h.kind === 'task').map((h) => h.target.taskId), ['t_main'], 't_helper belongs to the main channel scope');
  assert.ok(main.every((h) => h.channelId === null));

  const work = await hits(a.cookie, { q: 'otter', kinds: 'message,task', channelId: inCh });
  assert.deepEqual(work.map((h) => (h.kind === 'message' ? 'm' : h.target.taskId)), ['m', 't_work']);
  assert.ok(work.every((h) => h.channelId === inCh));

  const everything = await hits(a.cookie, { q: 'otter', kinds: 'message,task', all: '1' });
  assert.equal(everything.filter((h) => h.kind === 'message').length, 3);
  assert.equal(everything.filter((h) => h.kind === 'task').length, 3);
  assert.equal(everything.filter((h) => h.channelId === inCh).length, 2);
});

test('a task thread in a channel keeps the channel scope for its messages', async () => {
  const a = seed('a');
  const ch = channel(a.userId, 'tt');
  task(a.userId, a.botId, 't_tt', { channel_bot_id: ch });
  const thread = taskThread(a.userId, 'tt', 't_tt');
  message(thread, 1, 'waddle the plan inside the task thread', T + 1);
  message(a.botId, 1, 'waddle the plan in the main chat', T + 2);
  const inCh = await hits(a.cookie, { q: 'waddle', kinds: 'message', channelId: ch });
  assert.deepEqual(inCh.map((h) => h.target.botId), [thread], 'the task thread belongs to the channel');
  assert.equal(inCh[0].channelId, ch);
  assert.equal(inCh[0].target.taskId, 't_tt', 'a message in a task thread points at its task');
  const main = await hits(a.cookie, { q: 'waddle', kinds: 'message' });
  assert.deepEqual(main.map((h) => h.target.botId), [a.botId], 'the thread message is not in the main chat');
  const all = await hits(a.cookie, { q: 'waddle', kinds: 'message', all: '1' });
  assert.equal(all.length, 2);
});

test('a channel search finds the helpers and subagents of the channel', async () => {
  const a = seed('a');
  const ch = channel(a.userId, 'hh');
  const helper = child(ch, a.userId, 'h');
  const sub = child(helper, a.userId, 's');
  message(helper, 1, 'ferret report from a helper bot', T + 1);
  message(sub, 1, 'ferret note from a subagent bot', T + 2);
  message(a.botId, 1, 'ferret in the main chat', T + 3);
  const found = await hits(a.cookie, { q: 'ferret', kinds: 'message', channelId: ch });
  assert.deepEqual(found.map((h) => h.target.botId).sort(), [helper, sub].sort());
  assert.ok(found.every((h) => h.channelId === ch));
  const main = await hits(a.cookie, { q: 'ferret', kinds: 'message' });
  assert.deepEqual(main.map((h) => h.target.botId), [a.botId], 'helper messages stay out of the main chat');
});

test('a broken Bot chain shows only with all=1', async () => {
  const a = seed('a');
  const orphan = 'bot_orphan_1';
  db.prepare(`INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)`).run(orphan, a.userId, 'orphan', T, T);
  message(orphan, 1, 'lynx note from an orphan bot', T + 1);
  const broken = 'bot_broken_1';
  db.prepare(`INSERT INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)`).run(broken, a.userId, 'broken', 'bot_ghost', T, T);
  message(broken, 1, 'lynx note from a broken chain', T + 2);
  const main = await hits(a.cookie, { q: 'lynx', kinds: 'message' });
  assert.deepEqual(main.map((h) => h.target.botId), [orphan], 'an orphan is the main chat, a broken chain is not');
  assert.equal(main[0].channelId, null);
  const all = await hits(a.cookie, { q: 'lynx', kinds: 'message', all: '1' });
  assert.deepEqual(all.map((h) => h.target.botId).sort(), [broken, orphan].sort());
});

test('a task or draft under a broken Bot chain shows only with all=1', async () => {
  const a = seed('a');
  const broken = 'bot_broken_2';
  db.prepare(`INSERT INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)`).run(broken, a.userId, 'broken', 'bot_ghost', T, T);
  task(a.userId, broken, 't_broken', { description: 'wombat survey' });
  task(a.userId, a.botId, 't_main', { description: 'wombat survey' });
  const draft = (id: string, taskId: string) =>
    db.prepare(
      `INSERT INTO task_drafts(id,task_id,user_id,account,to_json,cc_json,bcc_json,subject,body,thread_id,rev,status,error,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,1,?,NULL,?,?)`,
    ).run(id, taskId, a.userId, null, '[]', '[]', '[]', `Wombat invite ${id}`, 'join the wombat walk', null, 'draft', T, T + 5);
  draft('d_broken', 't_broken');
  draft('d_main', 't_main');
  const main = await hits(a.cookie, { q: 'wombat', kinds: 'task,draft' });
  assert.deepEqual(main.filter((h) => h.kind === 'task').map((h) => h.target.taskId), ['t_main'], 'the broken-chain task stays out of the main chat');
  assert.deepEqual(main.filter((h) => h.kind === 'draft').map((h) => h.target.taskId), ['t_main'], 'nor does its draft');
  const all = await hits(a.cookie, { q: 'wombat', kinds: 'task,draft', all: '1' });
  assert.deepEqual(all.filter((h) => h.kind === 'task').map((h) => h.target.taskId).sort(), ['t_broken', 't_main']);
  assert.deepEqual(all.filter((h) => h.kind === 'draft').map((h) => h.target.taskId).sort(), ['t_broken', 't_main']);
  assert.equal(all.find((h) => h.kind === 'task' && h.target.taskId === 't_broken')?.channelId, null, 'a broken chain carries no channel');
});

test('drafts take the scope of their task, from its channel column or its task Bot', async () => {
  const a = seed('a');
  const ch = channel(a.userId, 'dd');
  task(a.userId, a.botId, 't_dmain');
  task(a.userId, a.botId, 't_dcol', { channel_bot_id: ch });
  task(a.userId, ch, 't_dchain');
  const draft = (id: string, taskId: string, subject: string) =>
    db.prepare(
      `INSERT INTO task_drafts(id,task_id,user_id,account,to_json,cc_json,bcc_json,subject,body,thread_id,rev,status,error,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,1,?,NULL,?,?)`,
    ).run(id, taskId, a.userId, null, '[]', '[]', '[]', subject, 'the waddle invite body', null, 'draft', T, T + 5);
  draft('d_main', 't_dmain', 'Waddle invite main');
  draft('d_col', 't_dcol', 'Waddle invite column');
  draft('d_chain', 't_dchain', 'Waddle invite chain');
  const main = await hits(a.cookie, { q: 'waddle invite', kinds: 'draft' });
  assert.deepEqual(main.map((h) => h.target.taskId), ['t_dmain']);
  assert.equal(main[0].channelId, null);
  const inCh = await hits(a.cookie, { q: 'waddle invite', kinds: 'draft', channelId: ch });
  assert.deepEqual(inCh.map((h) => h.target.taskId).sort(), ['t_dchain', 't_dcol'], 'a task in the channel keeps its drafts there');
  assert.ok(inCh.every((h) => h.channelId === ch));
  const all = await hits(a.cookie, { q: 'waddle invite', kinds: 'draft', all: '1' });
  assert.equal(all.length, 3);
  const own = Object.fromEntries(all.map((h) => [h.target.taskId, h.channelId]));
  assert.deepEqual(own, { t_dmain: null, t_dcol: ch, t_dchain: ch }, 'every hit carries its own scope, also under all=1');
});

test('meetings and settings stay out of a channel scope', async () => {
  const a = seed('a');
  const ch = channel(a.userId, 'mm');
  db.prepare(
    `INSERT INTO meetings(id,user_id,app,trigger,started_at,ended_at,title,status,attendees,speakers,segments,notes,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('m_kang', a.userId, 'zoom', 'auto', T + 10, T + 20, 'kangaroo', 'done', '[]', '{}', '[]', null, T, T);
  db.prepare('INSERT INTO meeting_text(meeting_id,user_id,kind,ord,speaker,at,text) VALUES (?,?,?,?,?,?,?)')
    .run('m_kang', a.userId, 'line', 0, 'me', 0, 'we agreed on the kangaroo plan and the briefings digest');
  db.prepare('UPDATE meetings SET indexed_at=? WHERE id=?').run(now(), 'm_kang');
  const inCh = await hits(a.cookie, { q: 'kangaroo briefings', channelId: ch });
  assert.ok(!inCh.some((h) => h.kind === 'meeting'), 'a meeting belongs to the main chat');
  assert.ok(!inCh.some((h) => h.kind === 'setting'), 'a setting belongs to the main chat');
  const main = await hits(a.cookie, { q: 'kangaroo briefings' });
  assert.ok(main.some((h) => h.kind === 'meeting'));
  assert.ok(main.some((h) => h.kind === 'setting'));
  const all = await hits(a.cookie, { q: 'kangaroo briefings', all: '1' });
  assert.ok(all.some((h) => h.kind === 'meeting'));
  assert.ok(all.some((h) => h.kind === 'setting'));
});

test('tasks match their title, description, steps and constraints', async () => {
  const a = seed('a');
  task(a.userId, a.botId, 't1', { description: 'a quokka sanctuary visit' });
  task(a.userId, a.botId, 't2');
  db.prepare('INSERT INTO task_steps(task_id,id,ord,title,status) VALUES (?,?,?,?,?)').run('t2', 's1', 0, 'book the quokka permit', 'todo');
  db.prepare('INSERT INTO task_constraints(id,task_id,text,created_at) VALUES (?,?,?,?)').run('k1', 't2', 'never fly above the clouds', T);
  const byTitle = await hits(a.cookie, { q: 'Task t1', kinds: 'task' });
  assert.deepEqual(byTitle.map((h) => h.target.taskId), ['t1']);
  assert.deepEqual((await hits(a.cookie, { q: 'quokka permit', kinds: 'task' })).map((h) => h.target.taskId), ['t2']);
  assert.deepEqual((await hits(a.cookie, { q: 'above the clouds', kinds: 'task' })).map((h) => h.target.taskId), ['t2']);
});

test('drafts match subject and body, discarded ones stay hidden', async () => {
  const a = seed('a');
  task(a.userId, a.botId, 't1');
  const draft = (id: string, subject: string, body: string, status: string) =>
    db.prepare(
      `INSERT INTO task_drafts(id,task_id,user_id,account,to_json,cc_json,bcc_json,subject,body,thread_id,rev,status,error,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,1,?,NULL,?,?)`,
    ).run(id, 't1', a.userId, null, '[]', '[]', '[]', subject, body, null, status, T, T + 5);
  draft('d1', 'Wombat invite', 'join the wombat walk', 'draft');
  draft('d2', 'nothing here', 'wombat notes', 'discarded');
  assert.deepEqual((await hits(a.cookie, { q: 'wombat invite', kinds: 'draft' })).map((h) => h.target.taskId), ['t1']);
  assert.equal((await hits(a.cookie, { q: 'wombat notes', kinds: 'draft' })).length, 0);
  assert.equal((await hits(a.cookie, { q: 'Wombat', kinds: 'draft' })).length, 1);
});

test('documents search the newest version only', async () => {
  const a = seed('a');
  const ch = channel(a.userId, 'docs');
  const doc = (id: string, channelBotId: string | null, version: number, title: string, text: string, at: number) => {
    db.prepare('INSERT INTO deliverable_versions(deliverable_id,version,title,text,origin,status,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, version, title, text, 'self', 'accepted', at);
  };
  db.prepare('INSERT INTO deliverables(id,user_id,bot_id,channel_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('doc1', a.userId, a.botId, null, T, T + 2);
  db.prepare('INSERT INTO deliverables(id,user_id,bot_id,channel_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('doc2', a.userId, a.botId, ch, T, T + 3);
  doc('doc1', null, 1, 'old plan', 'mentions the pangolin', T + 1);
  doc('doc1', null, 2, 'new plan', 'all about the pangolin now', T + 2);
  doc('doc2', ch, 1, 'channel doc', 'a pangolin in the channel', T + 3);
  const main = await hits(a.cookie, { q: 'pangolin', kinds: 'document' });
  assert.equal(main.length, 1, 'the old version is gone');
  assert.match(main[0].snippet, /pangolin now/);
  assert.equal(main[0].channelId, null);
  assert.deepEqual(main[0].target, { documentId: 'doc1' });
  assert.equal((await hits(a.cookie, { q: 'pangolin', kinds: 'document', channelId: ch })).length, 1);
  assert.equal((await hits(a.cookie, { q: 'pangolin', kinds: 'document', all: '1' })).length, 2);
});

test('files search their name and part text, unassigned ones stay hidden', async () => {
  const a = seed('a');
  const file = (id: string, name: string, assigned: boolean, partText?: string) => {
    db.prepare('INSERT INTO files(id,user_id,channel_bot_id,assigned_at,name,mime,size,sha256,kind,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, a.userId, null, assigned ? T + 1 : null, name, 'text/plain', 10, 'x', 'upload', 'ready', T + 1);
    if (partText) db.prepare('INSERT INTO file_parts(file_id,ord,label,kind,text,status,note) VALUES (?,?,?,?,?,?,?)').run(id, 0, 'page 1', 'text', partText, 'ok', '');
  };
  file('f1', 'armadillo report.txt', true, 'the armadillo curls up');
  file('f2', 'hidden notes.txt', false, 'armadillo');
  const byName = await hits(a.cookie, { q: 'armadillo report', kinds: 'file' });
  assert.equal(byName.length, 1);
  assert.deepEqual(byName[0].target, { fileId: 'f1', part: 0 });
  assert.equal(byName[0].at, T + 1);
  const byPart = await hits(a.cookie, { q: 'curls up', kinds: 'file' });
  assert.deepEqual(byPart.map((h) => h.target.fileId), ['f1']);
  assert.equal((await hits(a.cookie, { q: 'hidden notes', kinds: 'file' })).length, 0);
});

test('meetings come back once each, with their own start time', async () => {
  const a = seed('a');
  const b = seed('b');
  const meeting = (id: string, userId: string, title: string, at: number) => {
    db.prepare(
      `INSERT INTO meetings(id,user_id,app,trigger,started_at,ended_at,title,status,attendees,speakers,segments,notes,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, userId, 'zoom', 'auto', at, at + 60_000, title, 'done', '[]', '{}', '[]', null, T, T);
    db.prepare('INSERT INTO meeting_text(meeting_id,user_id,kind,ord,speaker,at,text) VALUES (?,?,?,?,?,?,?)')
      .run(id, userId, 'line', 0, 'me', 0, `we agreed on the ${title} plan`);
    db.prepare('UPDATE meetings SET indexed_at=? WHERE id=?').run(now(), id);
  };
  meeting('m1', a.userId, 'kangaroo', T + 10);
  meeting('m2', a.userId, 'kangaroo round two', T + 20);
  meeting('m3', b.userId, 'kangaroo', T + 30);
  const found = await hits(a.cookie, { q: 'kangaroo', kinds: 'meeting' });
  assert.equal(found.length, 2, 'one hit per meeting');
  // searchMeetings' own order, kept as it is: one hit per meeting, each with its own start time.
  assert.deepEqual(found.map((h) => h.at).sort((x, y) => y - x), [T + 20, T + 10], 'newest meeting first');
  assert.deepEqual(new Set(found.map((h) => h.target.meetingId)), new Set(['m1', 'm2']));
  assert.ok(found.every((h) => h.channelId === null));
  const none = await hits(b.cookie, { q: 'round two', kinds: 'meeting' });
  assert.equal(none.length, 0);
});

test('settings match on their title and keywords', async () => {
  const a = seed('a');
  const briefings = await hits(a.cookie, { q: 'briefings', kinds: 'setting' });
  assert.deepEqual(briefings.map((h) => h.target.section), ['briefings']);
  assert.equal(briefings[0].at, null);
  assert.equal(briefings[0].channelId, null);
  const apps = await hits(a.cookie, { q: 'connect apps', kinds: 'setting' });
  assert.deepEqual(apps.map((h) => h.target.section), ['apps']);
  const phone = await hits(a.cookie, { q: 'iphone pairing', kinds: 'setting' });
  assert.deepEqual(phone.map((h) => h.target.section), ['iphone']);
  const memory = await hits(a.cookie, { q: 'memories', kinds: 'setting' });
  assert.deepEqual(memory.map((h) => h.target.section), ['memory']);
  const none = await hits(a.cookie, { q: 'qqqqzzzz', kinds: 'setting' });
  assert.deepEqual(none, []);
});

test('settings match word starts, at least 3 characters, Unicode-aware', async () => {
  const a = seed('a');
  // "in" and "co" are substrings of many keywords but not words of their own.
  const short = await hits(a.cookie, { q: 'in co', kinds: 'setting' });
  assert.deepEqual(short, [], 'a two-character fragment matches nothing');
  // A query word of 3+ characters matches the start of any word: "perm" starts "permissions".
  const perm = await hits(a.cookie, { q: 'perm', kinds: 'setting' });
  assert.deepEqual(perm.map((h) => h.target.section), ['permissions']);
  const bot = await hits(a.cookie, { q: 'bot', kinds: 'setting' });
  assert.deepEqual(bot.map((h) => h.target.section), ['bot']);
  // A longer query still works word by word: one whole word is enough.
  const mixed = await hits(a.cookie, { q: 'in permissions', kinds: 'setting' });
  assert.deepEqual(mixed.map((h) => h.target.section), ['permissions']);
  // A mid-word fragment does not match: "rief" is a fragment of "briefings", not a word start.
  const inside = await hits(a.cookie, { q: 'rief', kinds: 'setting' });
  assert.deepEqual(inside, [], 'a mid-word fragment matches nothing');
  // A keyword followed by punctuation still matches (no trailing whitespace requirement).
  const punct = await hits(a.cookie, { q: 'rules, policy', kinds: 'setting' });
  assert.deepEqual(punct.map((h) => h.target.section), ['permissions']);
});

test('a meeting-search failure is logged without the query and other kinds still come back', async () => {
  const a = seed('a');
  task(a.userId, a.botId, 't_ok', { description: 'quokka plan' });
  const warn = mock.method(console, 'warn', () => {});
  try {
    // Drop the meeting index table: the meeting search then fails inside searchMeetings.
    db.prepare('DROP TABLE meeting_text_fts').run();
    const res = await get(a.cookie, `/api/search?q=${encodeURIComponent('quokka')}&kinds=task,meeting`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { hits: any[] };
    assert.deepEqual(body.hits.map((h) => h.kind), ['task'], 'the other kinds still come back');
    assert.ok(warn.mock.calls.length >= 1, 'the failure is logged');
    for (const call of warn.mock.calls) {
      const logged = call.arguments.map(String).join(' ');
      assert.ok(!logged.includes('quokka'), 'the log carries no query text');
    }
  } finally {
    mock.restoreAll();
    db.prepare(
      `CREATE VIRTUAL TABLE IF NOT EXISTS meeting_text_fts USING fts5(text, content='meeting_text', content_rowid='id', tokenize='porter unicode61')`,
    ).run();
    db.prepare(`INSERT INTO meeting_text_fts(rowid, text) SELECT id, text FROM meeting_text`).run();
  }
});

test('an unknown kind is a 400 and every kind at once is the default', async () => {
  const a = seed('a');
  message(a.botId, 1, 'capybara message', T + 1);
  task(a.userId, a.botId, 't1', { description: 'capybara task' });
  const bad = await get(a.cookie, '/api/search?q=capybara&kinds=bot');
  assert.equal(bad.status, 400);
  const all = await hits(a.cookie, { q: 'capybara' });
  assert.deepEqual(all.map((h) => h.kind), ['message', 'task']);
  assert.equal((await get(a.cookie, '/api/search?q=capybara&kinds=')).status, 200);
});

test('q is trimmed and bounded, and a query with no words is a 400', async () => {
  const a = seed('a');
  for (const q of ['', 'a', '   ', `${'x'.repeat(201)}`]) {
    const res = await get(a.cookie, `/api/search?q=${encodeURIComponent(q)}`);
    assert.equal(res.status, 400, `q=${q}`);
  }
  const ok = await get(a.cookie, `/api/search?q=${encodeURIComponent('  capybara  ')}`);
  assert.equal(ok.status, 200);
  assert.deepEqual((await (ok.json() as Promise<any>)).hits, []);
});

test('quotes, %, _, * and NEAR cause no error and no widening', async () => {
  const a = seed('a');
  message(a.botId, 1, 'the plain capybara message', T + 1);
  message(a.botId, 2, 'a literal % sign and _ underscore', T + 2);
  message(a.botId, 3, 'NEAR (cap, otter)', T + 3);
  message(a.botId, 4, 'quoted "capybara" exactly', T + 4);
  for (const q of ["cap'ybara", '%sign%', 'under_score', 'cap*ybara', 'NEAR(capybara otter)', '"quoted"']) {
    const res = await get(a.cookie, `/api/search?q=${encodeURIComponent(q)}`);
    assert.equal(res.status, 200, q);
  }
  // The query reaches LIKE as plain text, every character literal: the metacharacters are escaped,
  // never wildcards, and a query with no FTS word still matches.
  task(a.userId, a.botId, 't_pct', { description: 'a literal %sign% and percent sign here' });
  task(a.userId, a.botId, 't_plain', { description: 'an underscore word here' });
  task(a.userId, a.botId, 't_other', { description: 'something else entirely' });
  assert.deepEqual((await hits(a.cookie, { q: '%sign%', kinds: 'task' })).map((h) => h.target.taskId), ['t_pct'], 'a literal % matches a literal %');
  assert.deepEqual((await hits(a.cookie, { q: 'under_score', kinds: 'task' })).map((h) => h.target.taskId), []);
  assert.deepEqual((await hits(a.cookie, { q: 'percent sign', kinds: 'task' })).map((h) => h.target.taskId), ['t_pct']);
  assert.deepEqual((await hits(a.cookie, { q: 'underscore word', kinds: 'task' })).map((h) => h.target.taskId), ['t_plain']);
  // A prefix query stays a prefix: it never matches an unrelated word.
  assert.deepEqual((await hits(a.cookie, { q: 'cap*', kinds: 'message' })).map((h) => h.target.seq).sort(), [1, 3, 4]);
  assert.deepEqual((await hits(a.cookie, { q: 'zzz*', kinds: 'message' })).map((h) => h.target.seq), []);
});

test('at most 20 hits per kind, newest first, with one-line snippets', async () => {
  const a = seed('a');
  for (let i = 1; i <= 25; i++) message(a.botId, i, `otter message number ${i} spread over a very long line so that the snippet has to be cut`, T + i);
  const found = await hits(a.cookie, { q: 'otter', kinds: 'message' });
  assert.equal(found.length, 20);
  assert.deepEqual(found.map((h) => h.at).sort((x, y) => y - x), found.map((h) => h.at));
  assert.equal(found[0].at, T + 25);
  for (const h of found) {
    assert.ok(h.snippet.length <= 200);
    assert.ok(!h.snippet.includes('\n'));
  }
});

test('LIKE matches the whole query, not just its words', async () => {
  const a = seed('a');
  task(a.userId, a.botId, 't_fu', { description: 'a follow-up plan for the team' });
  task(a.userId, a.botId, 't_mail', { description: 'ping me@example.com about it' });
  task(a.userId, a.botId, 't_cpp', { title: 'C++ language notes', description: 'compiler flags' });
  assert.deepEqual((await hits(a.cookie, { q: 'follow-up', kinds: 'task' })).map((h) => h.target.taskId), ['t_fu'], 'a hyphen is part of the query');
  assert.deepEqual((await hits(a.cookie, { q: 'me@example.com', kinds: 'task' })).map((h) => h.target.taskId), ['t_mail'], 'an email address matches whole');
  assert.deepEqual((await hits(a.cookie, { q: 'C++ language notes', kinds: 'task' })).map((h) => h.target.taskId), ['t_cpp'], 'the plus signs are literal');
});

test('message hits are newest first, not by relevance', async () => {
  const a = seed('a');
  message(a.botId, 1, 'otter', T + 1);
  message(a.botId, 2, 'otter and the rest of the long routine update message text here', T + 2);
  message(a.botId, 3, 'otter and the rest of the long routine update message text here too', T + 3);
  const found = await hits(a.cookie, { q: 'otter', kinds: 'message' });
  assert.deepEqual(found.map((h) => h.at), [T + 3, T + 2, T + 1], 'the short, rarer old message does not jump the queue');
});

test('task hits are newest first across their step and note matches', async () => {
  const a = seed('a');
  task(a.userId, a.botId, 't_old', { note: 'quokka permit note', updated_at: T + 1 });
  task(a.userId, a.botId, 't_new', { updated_at: T + 2 });
  db.prepare('INSERT INTO task_steps(task_id,id,ord,title,status) VALUES (?,?,?,?,?)').run('t_new', 's_new', 0, 'quokka permit step', 'todo');
  const found = await hits(a.cookie, { q: 'quokka permit', kinds: 'task' });
  assert.deepEqual(found.map((h) => h.target.taskId), ['t_new', 't_old'], 'one ordered list over every source');
});

test('the limit never hides an in-scope result behind out-of-scope rows', async () => {
  const a = seed('a');
  const ch = channel(a.userId, 'lim');
  for (let i = 0; i < 60; i++) {
    task(a.userId, a.botId, `t_m${i}`, { updated_at: T + 1000 + i });
    db.prepare('INSERT INTO task_steps(task_id,id,ord,title,status) VALUES (?,?,?,?,?)').run(`t_m${i}`, `s_m${i}`, 0, 'quokka permit march', 'todo');
  }
  task(a.userId, ch, 't_ch', { updated_at: T });
  db.prepare('INSERT INTO task_steps(task_id,id,ord,title,status) VALUES (?,?,?,?,?)').run('t_ch', 's_ch', 0, 'quokka permit channel', 'todo');
  const found = await hits(a.cookie, { q: 'quokka permit', kinds: 'task', channelId: ch });
  assert.deepEqual(found.map((h) => h.target.taskId), ['t_ch'], 'the older channel task survives the limit');
});

test('a file without parts is found by its name', async () => {
  const a = seed('a');
  db.prepare('INSERT INTO files(id,user_id,channel_bot_id,assigned_at,name,mime,size,sha256,kind,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run('f_np', a.userId, null, T + 1, 'wombat census', 'text/plain', 10, 'x', 'upload', 'ready', T + 1);
  const found = await hits(a.cookie, { q: 'wombat census', kinds: 'file' });
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].target, { fileId: 'f_np' });
});

test('snippets centre on the query, and a draft snippet covers the body match', async () => {
  const a = seed('a');
  const fill = 'filler '.repeat(60);
  task(a.userId, a.botId, 't_snip', { description: `${fill} the secret quokka phrase ${fill}` });
  const found = await hits(a.cookie, { q: 'quokka phrase', kinds: 'task' });
  assert.equal(found.length, 1);
  assert.ok(found[0].snippet.includes('quokka phrase'), 'the task snippet centres on the query');
  task(a.userId, a.botId, 't_dsnip');
  db.prepare(
    `INSERT INTO task_drafts(id,task_id,user_id,account,to_json,cc_json,bcc_json,subject,body,thread_id,rev,status,error,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,1,?,NULL,?,?)`,
  ).run('d_snip', 't_dsnip', a.userId, null, '[]', '[]', '[]', 'Wombat invite', 'join the quokka gathering soon', null, 'draft', T, T + 5);
  const d = await hits(a.cookie, { q: 'quokka gathering', kinds: 'draft' });
  assert.equal(d.length, 1);
  assert.ok(d[0].snippet.includes('quokka gathering'), 'the draft snippet covers the body match');
});

test('context counts rows, not seq numbers: ten rows each side across gaps', async () => {
  const a = seed('a');
  for (let i = 0; i < 10; i++) message(a.botId, 90 + i, `far line ${i}`, T + 90 + i);
  for (let i = 0; i < 10; i++) message(a.botId, 100 + i, `early line ${i}`, T + 100 + i);
  for (let i = 0; i < 10; i++) message(a.botId, 130 + i, `line ${i}`, T + 200 + i);
  message(a.botId, 145, 'tenth row after', T + 300);
  message(a.botId, 146, 'eleventh row after', T + 301);
  const res = await get(a.cookie, `/api/search/context?botId=${a.botId}&generation=1&seq=130`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { rows: any[] };
  const seqs = body.rows.map((r) => r.seq);
  assert.ok(seqs.includes(130), 'the message itself');
  const expected = [...Array.from({ length: 10 }, (_, i) => 100 + i), ...Array.from({ length: 10 }, (_, i) => 130 + i), 145];
  assert.deepEqual(seqs, expected, 'ten rows before and ten rows after, in order, across the gap');
});

test('bot-to-bot messages and task briefs are not titled You', async () => {
  const a = seed('a');
  const raw = (seq: number, body: Record<string, unknown>) =>
    db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(a.botId, 1, seq, seq, 'message', JSON.stringify(body), T + seq);
  raw(1, { type: 'message', role: 'user', text: 'ferret ping from a helper bot', from: { kind: 'bot', id: 'b_helper_x', name: 'Helper Bot' } });
  raw(2, { type: 'message', role: 'user', text: 'Work on this task.\n\nTask details follow.' });
  const ping = await hits(a.cookie, { q: 'ferret ping', kinds: 'message' });
  assert.equal(ping.length, 1);
  assert.equal(ping[0].title, 'Helper Bot');
  const brief = await hits(a.cookie, { q: 'Work on this task', kinds: 'message' });
  assert.equal(brief.length, 1);
  assert.equal(brief[0].title, 'Task brief');
});
