import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { createApp } from '../src/app.js';
import { appendRow, loadHistory } from '../src/store.js';
import { toolMap } from '../src/agent/tools.js';
import { enqueue, isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setFullPause } from '../src/agent/origin.js';
import { fileItem } from '../src/inbox.js';
import { setFileDeps, signFileToken } from '../src/desktop/files.js';
import { computers } from '../src/desktop/provider.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { initSubagents } from '../src/agent/subagents.js';
import { initChannels } from '../src/channels.js';

initSubagents();
initChannels();
setComposioToolsForTests(async () => []);
// There is no model endpoint in tests: the context budget must not try to look the model up.
setContextTokensForTests(null);

const app = createApp();
const SAVED_XAI_KEY = env.xaiKey;
const PAUSED = { error: 'Taskbot is paused.' };

let seq = 0;
function seed(userId = `u_fp_${++seq}`): { userId: string; botId: string; cookie: string } {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  const botId = `${userId}_primary`;
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, 'B', 1, t, t);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
  return { userId, botId, cookie: `taskbot_session=tok_${userId}` };
}

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });

const get = (path: string, cookie: string) => app.request(path, { headers: { cookie } });
const post = (path: string, cookie: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.request(path, {
    method: 'POST',
    headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const settled = async (botId: string) => {
  const deadline = Date.now() + 5000;
  while (isBotBusy(botId) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(!isBotBusy(botId), `${botId} is still busy`);
};

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  let waited = 0;
  while (waited < ms && !check()) {
    await new Promise((r) => setTimeout(r, 20));
    waited += 20;
  }
  assert.ok(check(), 'the condition never became true');
}

/** Replace the shell impl with one that counts runs; returns the restore function. */
function countingShell(): { restore: () => void; count: () => number } {
  const savedImpl = toolMap.get('shell')!.impl;
  let ran = 0;
  toolMap.get('shell')!.impl = async () => { ran++; return { output: 'shell ok', summary: 'ok' }; };
  return { restore: () => { toolMap.get('shell')!.impl = savedImpl; }, count: () => ran };
}

/** Park a shell ask whose command names the coding CLI, so the gate always asks. */
async function parkShellAsk(botId: string) {
  let i = 0;
  setModelCallForTests(async () => ({ output: ([[call('shell', { command: 'claude -p do the thing' }, 'c1')], [done]])[Math.min(i++, 1)] }));
  const turn = enqueue(botId, { type: 'user', text: 'park the batch' });
  await waitFor(() => !!db.prepare('SELECT id FROM approvals WHERE bot_id=?').get(botId));
  await turn.catch(() => undefined);
  return (db.prepare('SELECT id FROM approvals WHERE bot_id=?').get(botId) as any).id as string;
}

const rowCount = (botId: string) => (db.prepare('SELECT COUNT(*) AS n FROM rows WHERE bot_id=?').get(botId) as any).n as number;
const taskState = (taskId: string) => (db.prepare('SELECT state FROM tasks WHERE id=?').get(taskId) as any).state as string;
const approvalStatus = (id: string) => (db.prepare('SELECT status FROM approvals WHERE id=?').get(id) as any).status as string;
const countOf = (table: string, userId: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id=?`).get(userId) as any).n as number;

const historyText = (botId: string) =>
  loadHistory(botId).flatMap((it: any) => (typeof it.content === 'string' ? [it.content] : Array.isArray(it.content) ? it.content.map((c: any) => String(c.text ?? c.output ?? '')) : [String(it.output ?? '')])).join('\n');

afterEach(async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await settled(b.id).catch(() => undefined);
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  env.xaiKey = SAVED_XAI_KEY;
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM held_turns').run();
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM policies').run();
  db.prepare('DELETE FROM missed_runs').run();
  db.prepare('DELETE FROM task_drafts').run();
  db.prepare('DELETE FROM tasks').run();
  db.prepare('DELETE FROM routines').run();
  db.prepare('DELETE FROM computers').run();
  db.prepare('DELETE FROM screens').run();
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) setFullPause(u.id, false);
});

// ---------- 1. every guarded route refuses while the user is fully paused ----------

test('every guarded route refuses with 409 while the user is fully paused and writes nothing', async () => {
  const { userId, botId, cookie } = seed();
  const sh = countingShell();
  try {
    db.prepare("INSERT INTO tasks(id,bot_id,title,state,important,created_at,updated_at) VALUES (?,?,?,?,1,?,?)").run('t_fp1', botId, 'Task', 'todo', now(), now());
    db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,enabled,created_at) VALUES (?,?,?,?,?,1,?)').run('r_fp1', botId, 'Daily', 'do it', '0 9 * * *', now());
    const cardSeq = appendRow(botId, 'card', { type: 'card', card: 'question', question: 'Q?', options: ['a', 'b'], status: 'pending' }).seq;
    db.prepare("INSERT INTO task_drafts(id,task_id,user_id,account,to_json,cc_json,bcc_json,subject,body,rev,attempt,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,1,0,'draft',?,?)")
      .run('d_fp1', 't_fp1', userId, null, '["a@b.c"]', '[]', '[]', 'S', 'B', now(), now());
    const approvalId = await parkShellAsk(botId);
    await settled(botId);

    const paused = await post('/api/autonomy/full-pause', cookie);
    assert.equal(paused.status, 200);
    assert.deepEqual(await paused.json(), { fullyPaused: true });
    const state = await (await get('/api/autonomy', cookie)).json();
    assert.equal(state.fullyPaused, true);
    // `paused` keeps its existing meaning: it is true while any pause is on, full pause included.
    assert.equal(state.paused, true);

    const before = rowCount(botId);
    const guard = async (label: string, res: any) => {
      assert.equal(res.status, 409, `${label}: expected 409`);
      assert.deepEqual(await res.json(), PAUSED, `${label}: wrong body`);
    };

    await guard('messages', await post(`/api/bots/${botId}/messages`, cookie, { text: 'hello' }));
    await guard('task start', await post('/api/tasks/t_fp1/start', cookie));
    await guard('task reply', await post('/api/tasks/t_fp1/reply', cookie, { text: 'hi' }));
    await guard('approval', await post(`/api/approvals/${approvalId}`, cookie, { decision: 'allow' }));
    await guard('routine run', await post('/api/routines/r_fp1/run', cookie));
    await guard('computer ensure', await post('/api/computer/ensure', cookie));
    await guard('card answer', await post(`/api/bots/${botId}/cards/${cardSeq}/answer`, cookie, { answer: 'a' }));
    await guard('card dismiss', await post(`/api/bots/${botId}/cards/${cardSeq}/dismiss`, cookie));
    await guard('consolidate', await post(`/api/bots/${botId}/memories/consolidate`, cookie));
    await guard('compact', await post(`/api/bots/${botId}/compact`, cookie));
    await guard('screen reset', await post(`/api/bots/${botId}/screen/reset`, cookie));
    await guard('files wake', await get(`/api/bots/${botId}/files?wake=1`, cookie));
    await guard('draft send', await post('/api/task-drafts/d_fp1/send', cookie, { rev: 1, attempt: 0 }));

    // The voice routes need a key to get past their 503; the pause gate fires before any call to xAI.
    env.xaiKey = 'test';
    await guard('voice session', await post('/api/voice/session', cookie, { botId }));
    await guard('voice tool', await post('/api/voice/tool', cookie, { botId, name: 'send_task', args: {} }));
    await guard('voice preview', await post('/api/voice/preview', cookie, {}));
    const fd = new FormData();
    fd.append('file', new File([new Uint8Array(300).fill(65)], 'dictation.webm', { type: 'audio/webm' }));
    const stt = await app.request('/api/voice/stt', { method: 'POST', headers: { cookie }, body: fd });
    assert.equal(stt.status, 409);
    assert.deepEqual(await stt.json(), PAUSED);
    // /end is not an execution action: it still closes the (absent) call.
    const end = await post('/api/voice/end', cookie, { botId, callId: 'call_nope' });
    assert.equal(end.status, 200);
    assert.deepEqual(await end.json(), { ok: true, duplicate: true });

    // Listing an asleep box is not an execution action: no wake, no 409.
    const files = await get(`/api/bots/${botId}/files`, cookie);
    assert.notEqual(files.status, 409);
    assert.equal((await files.json()).status, 'asleep');

    // Nothing was written: no rows, no task state, no missed run, no approval resolution.
    assert.equal(rowCount(botId), before);
    assert.equal(taskState('t_fp1'), 'todo');
    assert.equal((db.prepare('SELECT status FROM task_drafts WHERE id=?').get('d_fp1') as any).status, 'draft');
    assert.equal(approvalStatus(approvalId), 'pending');
    assert.equal(countOf('missed_runs', userId), 0);
    assert.equal(countOf('computers', userId), 0);

    // Sign-in routes still respond without a session.
    const me = await app.request('/api/auth/me');
    assert.equal(me.status, 200);
  } finally {
    sh.restore();
  }
});

// ---------- 2. pausing during a running turn ----------

test('pausing during a running turn holds the interrupted trigger once and no tool runs afterwards', async () => {
  const { botId, cookie } = seed();
  const sh = countingShell();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let modelCalls = 0;
  setModelCallForTests(async () => { modelCalls++; await gate; return { output: [call('shell', { command: 'touch x' }, 'c1'), done] }; });
  try {
    const turn = enqueue(botId, { type: 'user', text: 'long running work' });
    // The turn is inside its first model call, blocked on the gate.
    await waitFor(() => modelCalls >= 1);

    const paused = await post('/api/autonomy/full-pause', cookie);
    assert.equal(paused.status, 200);
    assert.deepEqual(await paused.json(), { fullyPaused: true });
    // A second pause is a no-op: it adds no second hold.
    const again = await post('/api/autonomy/full-pause', cookie);
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { fullyPaused: true });

    const preview = await (await get('/api/autonomy/resume-preview', cookie)).json();
    assert.equal(preview.held.length, 1, 'exactly one interrupted hold');
    assert.equal(preview.held[0].kind, 'interrupted');
    assert.equal(preview.expired.length, 0);

    // Let the blocked model call finish: the paused turn stops before its tool runs.
    release();
    await turn.catch(() => undefined);
    await settled(botId);
    assert.equal(sh.count(), 0, 'no tool ran after the pause');
    assert.equal(modelCalls, 1);

    const after = await (await get('/api/autonomy/resume-preview', cookie)).json();
    assert.equal(after.held.length, 1, 'the interrupted hold survived the stopped turn');
    assert.equal(after.held[0].kind, 'interrupted');
  } finally {
    sh.restore();
    release();
  }
});

// ---------- 3. pausing with a parked approval ----------

test('a paused approval is previewed for expiry and the resume never runs its tool', async () => {
  const { botId, cookie } = seed();
  const sh = countingShell();
  try {
    const approvalId = await parkShellAsk(botId);
    await settled(botId);
    assert.equal(approvalStatus(approvalId), 'pending');

    const paused = await post('/api/autonomy/full-pause', cookie);
    assert.equal(paused.status, 200);
    const preview = await (await get('/api/autonomy/resume-preview', cookie)).json();
    assert.ok(preview.expired.some((a: any) => a.id === approvalId), 'the pending approval is previewed');
    assert.equal(preview.held.length, 0);

    // A complete resume with nothing to run or discard: the approval expires, the pause lifts, nothing runs.
    const resume = await post('/api/autonomy/resume', cookie, { run: [], discard: [] });
    assert.equal(resume.status, 200);
    assert.deepEqual(await resume.json(), { fullyPaused: false });
    await settled(botId);
    assert.equal(sh.count(), 0, 'the tool of the expired approval never ran');
    assert.equal(approvalStatus(approvalId), 'expired');
    assert.equal((await (await get('/api/autonomy', cookie)).json()).fullyPaused, false);
  } finally {
    sh.restore();
  }
});

// ---------- 4. the resume contract ----------

test('resume names every held turn, runs the run list once, never the discard list, and a second resume 409s', async () => {
  const { botId, cookie } = seed();
  const sh = countingShell();
  try {
    const approvalId = await parkShellAsk(botId);
    await settled(botId);
    await post('/api/autonomy/full-pause', cookie);

    // Two turns arrive during the pause: both are held behind the pause gate.
    const t1 = enqueue(botId, { type: 'user', text: 'run me' });
    const t2 = enqueue(botId, { type: 'user', text: 'discard me' });
    await Promise.all([t1.catch(() => undefined), t2.catch(() => undefined)]);
    const preview = await (await get('/api/autonomy/resume-preview', cookie)).json();
    assert.equal(preview.held.length, 2);
    const h1 = preview.held.find((h: any) => h.summary === 'run me');
    const h2 = preview.held.find((h: any) => h.summary === 'discard me');
    assert.ok(h1 && h2, 'both held turns are previewed');

    // A resume that misses h2 is refused: still paused, the approval still pending.
    const bad = await post('/api/autonomy/resume', cookie, { run: [h1.id], discard: [] });
    assert.equal(bad.status, 409);
    assert.deepEqual(await bad.json(), { error: 'Every held turn must be run or discarded.' });
    assert.equal((await (await get('/api/autonomy', cookie)).json()).fullyPaused, true);
    assert.equal(approvalStatus(approvalId), 'pending');

    // A complete resume: h1 runs exactly once, h2 is discarded, the approval expires.
    let modelCalls = 0;
    setModelCallForTests(async () => { modelCalls++; return { output: [done] }; });
    const good = await post('/api/autonomy/resume', cookie, { run: [h1.id], discard: [h2.id] });
    assert.equal(good.status, 200);
    assert.deepEqual(await good.json(), { fullyPaused: false });
    await settled(botId);
    assert.equal(modelCalls, 1, 'the run item ran exactly once');
    assert.equal(sh.count(), 0);
    const after = await (await get('/api/autonomy/resume-preview', cookie)).json();
    assert.equal(after.held.length, 0);
    const hist = historyText(botId);
    assert.ok(hist.includes('run me'), 'the run item reached the history');
    assert.ok(!hist.includes('discard me'), 'the discarded item never ran');
    assert.equal(approvalStatus(approvalId), 'expired');

    // A second resume: the user is no longer paused.
    const second = await post('/api/autonomy/resume', cookie, { run: [], discard: [] });
    assert.equal(second.status, 409);
    assert.deepEqual(await second.json(), { error: 'Taskbot is not paused.' });
  } finally {
    sh.restore();
  }
});

// ---------- 5. cross-site writes and per-user isolation ----------

test('cross-site cookie writes are refused and one user cannot preview or release another user holds', async () => {
  const a = seed();
  const b = seed();
  // A pauses and gets a hold.
  const paused = await post('/api/autonomy/full-pause', a.cookie);
  assert.equal(paused.status, 200);
  const t = enqueue(a.botId, { type: 'user', text: 'a hold' });
  await t.catch(() => undefined);
  const pa = await (await get('/api/autonomy/resume-preview', a.cookie)).json();
  assert.equal(pa.held.length, 1);

  // Cross-site cookie writes are refused on the pause and the resume alike.
  const cs1 = await app.request('/api/autonomy/full-pause', { method: 'POST', headers: { cookie: a.cookie, origin: 'https://evil.example' } });
  assert.equal(cs1.status, 403);
  assert.deepEqual(await cs1.json(), { error: 'forbidden' });
  const cs2 = await app.request('/api/autonomy/resume', {
    method: 'POST',
    headers: { cookie: a.cookie, 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ run: [], discard: [] }),
  });
  assert.equal(cs2.status, 403);
  assert.deepEqual(await cs2.json(), { error: 'forbidden' });

  // B pauses: B's preview shows B's own state, not A's holds.
  const pb = await post('/api/autonomy/full-pause', b.cookie);
  assert.equal(pb.status, 200);
  const prevB = await (await get('/api/autonomy/resume-preview', b.cookie)).json();
  assert.deepEqual(prevB, { held: [], expired: [], missed: [] });

  // B resumes naming A's held id in run and again in discard: the id belongs to A, so A's hold
  // must be untouched and A must stay paused.
  const aHoldId = pa.held[0].id;
  const rb = await post('/api/autonomy/resume', b.cookie, { run: [aHoldId], discard: [aHoldId] });
  assert.equal(rb.status, 200);
  assert.deepEqual(await rb.json(), { fullyPaused: false });
  const pa2 = await (await get('/api/autonomy/resume-preview', a.cookie)).json();
  assert.equal(pa2.held.length, 1);
  assert.equal(pa2.held[0].id, aHoldId);
  assert.equal((await (await get('/api/autonomy', a.cookie)).json()).fullyPaused, true);
  assert.equal((await (await get('/api/autonomy', b.cookie)).json()).fullyPaused, false);
});

// ---------- 6. the voice gates sit after the body read ----------

test('a pause pressed during a voice upload is still honoured: /preview and /stt check after the body read', async () => {
  const { botId, cookie } = seed();
  env.xaiKey = 'test';
  // Count every fetch: the gate must stop both requests before they leave for xAI.
  const realFetch = globalThis.fetch;
  let xaiCalls = 0;
  globalThis.fetch = (async () => { xaiCalls++; return new Response('nope', { status: 502 }); }) as typeof fetch;
  try {
    /** A request body that stalls on its first read until released. */
    const stalledBody = () => {
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      let signalRead!: () => void;
      const readStarted = new Promise<void>((r) => { signalRead = r; });
      const stream = new ReadableStream<Uint8Array>({
        start(c) { ctrl = c; },
        pull() { signalRead(); },
      });
      return { stream, readStarted, release: (bytes: Uint8Array) => { ctrl.enqueue(bytes); ctrl.close(); } };
    };

    // /preview: the JSON body stalls, the pause is pressed while it is stalled, then the body arrives.
    const prev = stalledBody();
    const prevPromise = app.request('/api/voice/preview', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: prev.stream as any, duplex: 'half' } as any);
    await prev.readStarted; // the handler is inside c.req.json(), waiting for the upload
    assert.equal((await post('/api/autonomy/full-pause', cookie)).status, 200);
    prev.release(new TextEncoder().encode(JSON.stringify({ botId })));
    const prevRes = await prevPromise;
    assert.equal(prevRes.status, 409);
    assert.deepEqual(await prevRes.json(), PAUSED);

    // /stt: the same with a stalled multipart recording.
    const stt = stalledBody();
    const sttPromise = app.request('/api/voice/stt', { method: 'POST', headers: { cookie }, body: stt.stream as any, duplex: 'half' } as any);
    await stt.readStarted;
    assert.equal((await post('/api/autonomy/full-pause', cookie)).status, 200); // a second pause is a no-op
    const fd = new FormData();
    fd.append('file', new File([new Uint8Array(300).fill(65)], 'dictation.webm', { type: 'audio/webm' }));
    stt.release(new Uint8Array(await new Response(fd).arrayBuffer()));
    const sttRes = await sttPromise;
    assert.equal(sttRes.status, 409);
    assert.deepEqual(await sttRes.json(), PAUSED);

    assert.equal(xaiCalls, 0, 'neither upload reached xAI');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- 7. the inbox's approval denial is a decision too ----------

test('dismissing or completing a self-approval inbox item while paused 409s and writes nothing; after the pause it denies the approval', async () => {
  const { userId, botId, cookie } = seed();
  try {
    const approvalId = 'ap_fp_inb';
    db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(approvalId, botId, 1, 'call_fp_inb', 'shell', 'pending', now());
    const item = fileItem(userId, { kind: 'decision', title: 'Approval waiting', source: 'approval', dedupeKey: `approval:${approvalId}` }).item;
    const patch = (status: string) =>
      app.request(`/api/inbox/${item.id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ status }) });
    const itemStatus = () => (db.prepare('SELECT status FROM inbox_items WHERE id=?').get(item.id) as any).status as string;

    assert.equal((await post('/api/autonomy/full-pause', cookie)).status, 200);
    for (const status of ['dismissed', 'done']) {
      const res = await patch(status);
      assert.equal(res.status, 409, `${status}: expected 409`);
      assert.deepEqual(await res.json(), PAUSED);
    }
    assert.equal(itemStatus(), 'open', 'the item was not written');
    assert.equal(approvalStatus(approvalId), 'pending', 'the approval was not decided');

    // Once the pause is lifted the same dismiss denies the approval and closes the item.
    setFullPause(userId, false);
    setModelCallForTests(async () => ({ output: [done] }));
    const res = await patch('dismissed');
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as any).item.status, 'dismissed');
    assert.equal(approvalStatus(approvalId), 'denied');
    await settled(botId);
  } finally {
    db.prepare('DELETE FROM inbox_items WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM inbox_sources WHERE user_id=?').run(userId);
  }
});

// ---------- 8. the desktop file link wakes the computer: paused, that wake is refused too ----------

test('GET /api/desktop-files/:token while paused 409s and never wakes the computer; after the pause it serves the file', async () => {
  const { userId, cookie } = seed();
  const COMPUTER = `desk_${userId}`;
  db.prepare('INSERT INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run(userId, COMPUTER, 'running', now());
  let ensures = 0;
  setFileDeps({
    ensure: async () => { ensures++; return COMPUTER; },
    endpoint: async () => ({ host: 'h', token: 't' }),
    fileStream: async () => new Response('file body', { status: 200 }),
  });
  const token = signFileToken(COMPUTER, '/root/taskbot/files/b/x.txt', 60_000);
  try {
    assert.equal((await post('/api/autonomy/full-pause', cookie)).status, 200);
    const res = await get(`/api/desktop-files/${token}`, cookie);
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), PAUSED);
    assert.equal(ensures, 0, 'the computer was not woken');

    setFullPause(userId, false);
    const ok = await get(`/api/desktop-files/${token}`, cookie);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'file body');
    assert.equal(ensures, 1, 'the wake happens once the pause is lifted');
  } finally {
    setFileDeps(null);
  }
});

// ---------- 9. a file download always wakes the computer: paused, that wake is refused too ----------

test('POST /api/bots/:id/files/download while paused 409s and calls no computer; after the pause it exports the file', async () => {
  const { userId, botId, cookie } = seed();
  const COMPUTER = `dl_${userId}`;
  db.prepare('INSERT INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run(userId, COMPUTER, 'running', now());
  let exports = 0;
  const savedExport = computers.exportFile;
  computers.exportFile = async () => { exports++; return { url: 'https://dl.test/file' }; };
  try {
    assert.equal((await post('/api/autonomy/full-pause', cookie)).status, 200);
    const res = await post(`/api/bots/${botId}/files/download`, cookie, { path: 'x.txt' });
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), PAUSED);
    assert.equal(exports, 0, 'the computer was not called');

    setFullPause(userId, false);
    const ok = await post(`/api/bots/${botId}/files/download`, cookie, { path: 'x.txt' });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { url: 'https://dl.test/file' });
    assert.equal(exports, 1, 'the export happens once the pause is lifted');
  } finally {
    computers.exportFile = savedExport;
  }
});