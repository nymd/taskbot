import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { db, now } from '../src/db.js';
import { listRows, getLive, loadHistory } from '../src/store.js';
import { inboxApi } from '../src/inbox.js';
import { toolMap } from '../src/agent/tools.js';
import {
  enqueue,
  isBotBusy,
  expireStaleSelfApprovals,
  releaseOrphanedHolds,
  resolveApproval,
  setComposioToolsForTests,
  setModelCallForTests,
} from '../src/agent/loop.js';
import { setFullPause, setPaused, isPaused, isFullyPaused } from '../src/agent/origin.js';
import { addHold, readHeldForBot } from '../src/agent/held.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { recoverFromRestart } from '../src/reliability.js';
import { initSubagents, createSubagent } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);
// There is no model endpoint in tests: the context budget must not try to look the model up.
setContextTokensForTests(null);

const DAY = 24 * 60 * 60 * 1000;

function seed(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
}

const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });

let modelCalls = 0;
function script(...steps: any[][]) {
  let i = 0;
  setModelCallForTests(async () => {
    modelCalls++;
    return { output: steps[Math.min(i++, steps.length - 1)] };
  });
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

/** Serve the Composio catalog offline; returns the fetch to restore. */
function offlineCatalog(): typeof fetch {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: any) =>
    String(input).includes('/toolkits')
      ? new Response(JSON.stringify({ items: [{ slug: 'gmail', name: 'Gmail', meta: {} }] }), { headers: { 'content-type': 'application/json' } })
      : saved(input)) as typeof globalThis.fetch;
  return saved;
}

const historyText = (botId: string) =>
  loadHistory(botId).flatMap((it: any) => (typeof it.content === 'string' ? [it.content] : Array.isArray(it.content) ? it.content.map((c: any) => String(c.text ?? c.output ?? '')) : [String(it.output ?? '')])).join('\n');

/** Park one GMAIL_SEND_EMAIL ask on `botId` and return the pending approval's id. */
async function parkAsk(botId: string) {
  const before = new Set((db.prepare('SELECT id FROM approvals WHERE bot_id=?').all(botId) as any[]).map((r) => r.id));
  script([call('GMAIL_SEND_EMAIL', { to: 'a@b.test', subject: 'hi', body: 'hello' }, 'c1')], [done]);
  const savedFetch = offlineCatalog();
  try {
    const turn = enqueue(botId, { type: 'user', text: 'park the batch' });
    await waitFor(() => (db.prepare('SELECT id FROM approvals WHERE bot_id=?').all(botId) as any[]).some((r) => !before.has(r.id)));
    await turn.catch(() => undefined);
    return (db.prepare('SELECT id FROM approvals WHERE bot_id=?').all(botId) as any[]).find((r) => !before.has(r.id))!.id as string;
  } finally {
    globalThis.fetch = savedFetch;
  }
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

afterEach(async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await botQueue(b.id);
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  db.prepare('DELETE FROM held_turns').run();
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM policies').run();
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM login_waits').run();
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) setFullPause(u.id, false);
});

test('a full pause holds every trigger of every kind, including a resume and a self continuation', async () => {
  seed('bh_fp');
  const userId = 'u_bh_fp';
  setFullPause(userId, true);
  script([done]);
  modelCalls = 0;
  await enqueue('bh_fp', { type: 'user', text: 'held message one' });
  await enqueue('bh_fp', { type: 'resume' });
  await enqueue('bh_fp', { type: 'system', text: 'self continuation', origin: 'self', continuation: true });
  await botQueue('bh_fp');
  const held = readHeldForBot('bh_fp');
  assert.equal(held.length, 3, 'all three triggers are held');
  assert.deepEqual(held.map((h) => h.reason), ['paused', 'paused', 'paused']);
  assert.deepEqual(held.map((h) => h.trigger.type), ['user', 'resume', 'system']);
  assert.deepEqual(held[0].trigger, { type: 'user', text: 'held message one' }, 'the stored trigger round-trips');
  assert.equal(modelCalls, 0, 'the model was never called');
  assert.equal(loadHistory('bh_fp').length, 0, 'nothing reached the history');
  assert.equal(getLive('bh_fp').isRunning, false, 'the bot never looks like it is running');
  // Unpausing does not release the holds in this piece: they stay until the release path lands.
  setFullPause(userId, false);
  assert.equal(readHeldForBot('bh_fp').length, 3, 'the holds stay');
  // A new trigger runs normally again and releases the held resume.
  script([done]);
  await enqueue('bh_fp', { type: 'user', text: 'after unpause' });
  await botQueue('bh_fp');
  assert.ok(historyText('bh_fp').includes('after unpause'), 'a new trigger runs after the unpause');
  assert.equal(readHeldForBot('bh_fp').length, 2, 'the held resume was released, the other holds stay');
});

test('a droppable self trigger is dropped, not held, while the user is fully paused', async () => {
  seed('bh_drop');
  setFullPause('u_bh_drop', true);
  script([done]);
  modelCalls = 0;
  await enqueue('bh_drop', { type: 'system', text: 'check-in', origin: 'self' });
  await enqueue('bh_drop', { type: 'bot', fromBotId: 'b_other', fromName: 'Other', text: 'hi', depth: 0, origin: 'self' });
  await botQueue('bh_drop');
  assert.equal(readHeldForBot('bh_drop').length, 0, 'droppable self turns leave no hold');
  assert.equal(modelCalls, 0);
  assert.equal(loadHistory('bh_drop').length, 0);
});

test('a deferred trigger behind a parked approval is held, and the approval release runs it', async () => {
  seed('bh_behind');
  const approvalId = await parkAsk('bh_behind');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(approvalId)!.status, 'pending');
  modelCalls = 1; // the parked turn made exactly one model call
  await enqueue('bh_behind', { type: 'user', text: 'held behind approval', defer: true });
  await botQueue('bh_behind');
  const held = readHeldForBot('bh_behind');
  assert.equal(held.length, 1, 'the deferred trigger is held');
  assert.equal(held[0].reason, 'approval');
  assert.deepEqual(held[0].trigger, { type: 'user', text: 'held behind approval', defer: true });
  assert.equal(modelCalls, 1, 'the held trigger made no model call');
  assert.ok(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('bh_behind'), 'the parked batch survives the hold');
  assert.ok(!historyText('bh_behind').includes('held behind approval'), 'the held text is not in the history');
  // The approval is denied: the resume closes the batch and the held trigger runs behind it.
  resolveApproval('u_bh_behind', approvalId, 'deny');
  await botQueue('bh_behind');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(approvalId)!.status, 'denied');
  assert.equal(readHeldForBot('bh_behind').length, 0, 'the hold is released');
  assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('bh_behind'), 'the batch is closed');
  assert.ok(historyText('bh_behind').includes('held behind approval'), 'the released trigger ran');
  assert.equal(modelCalls, 3, 'the resume turn and the released trigger each made one model call');
});

test('a new message behind a held resume defers itself so the approved action runs first', async () => {
  seed('bh_heldresume');
  const userId = 'u_bh_heldresume';
  // Park a real approval batch: one GMAIL_SEND_EMAIL ask.
  const approvalId = await parkAsk('bh_heldresume');
  assert.equal(db.prepare('SELECT status FROM approvals WHERE id=?').get(approvalId)!.status, 'pending');
  // Pause, approve, unpause without releasing the holds.
  setFullPause(userId, true);
  resolveApproval(userId, approvalId, 'allow');
  setFullPause(userId, false);
  // The resume is held behind the pause; a new user message must not close the parked batch.
  modelCalls = 2; // the parked turn made one call; the resume will make another
  await enqueue('bh_heldresume', { type: 'user', text: 'a fresh message' });
  await botQueue('bh_heldresume');
  // The approved tool ran: no card was closed as "Skipped" and the batch is gone.
  const statuses = (db.prepare('SELECT * FROM approvals WHERE bot_id=?').all('bh_heldresume') as any[]).map((r) => r.status);
  assert.deepEqual(statuses, ['allowed'], 'the approval was allowed and ran');
  const rows = listRows('bh_heldresume');
  const skipped = rows.filter((r) => (r.body as any).summary === 'Skipped' || String((r.body as any).output ?? '').includes('Skipped'));
  assert.equal(skipped.length, 0, 'nothing was closed as "Skipped"');
  assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('bh_heldresume'), 'the parked batch is closed by the resume');
  // The new message was processed after the approved action ran.
  assert.ok(historyText('bh_heldresume').includes('a fresh message'), 'the new message ran');
  assert.equal(readHeldForBot('bh_heldresume').length, 0, 'no hold is left behind');
  assert.equal(modelCalls, 4, 'resume and the new message each made two model calls');
});

test('a message behind a held resume runs the approved action inline and keeps the queue order', async () => {
  seed('bh_inline');
  const botId = 'bh_inline';
  const userId = 'u_bh_inline';
  // A controlled shell impl that counts runs.
  const savedImpl = toolMap.get('shell')!.impl;
  let ran = 0;
  toolMap.get('shell')!.impl = async () => { ran++; return { output: 'shell ok', summary: 'ok' }; };
  try {
    // Park a shell ask: the command names the coding CLI, so the gate always asks.
    script([call('shell', { command: 'claude -p do the thing' }, 'c1')], [done]);
    const turn = enqueue(botId, { type: 'user', text: 'park the batch' });
    await waitFor(() => !!db.prepare('SELECT id FROM approvals WHERE bot_id=?').get(botId));
    await turn.catch(() => undefined);
    const approvalId = (db.prepare('SELECT id FROM approvals WHERE bot_id=?').get(botId) as any).id as string;
    // Full pause, approve, unpause: the resume is held behind the pause.
    setFullPause(userId, true);
    resolveApproval(userId, approvalId, 'allow');
    await botQueue(botId); // the resume's turn runs while paused and is held
    assert.equal(readHeldForBot(botId).length, 1, 'the resume is held behind the pause');
    setFullPause(userId, false);
    const callsAfterPark = modelCalls;
    // Two messages enqueued back to back: the first runs the held resume inline, then itself;
    // the second runs after, in queue order.
    await Promise.all([
      enqueue(botId, { type: 'user', text: 'first' }),
      enqueue(botId, { type: 'user', text: 'second' }),
    ]);
    await botQueue(botId);
    // The approved tool ran exactly once, through the inline resume.
    assert.equal(ran, 1, 'the approved tool ran exactly once');
    const rows = listRows(botId);
    const c1 = rows.find((r) => (r.body as any).callId === 'c1') as any;
    assert.equal(c1.body.status, 'done', 'the approved call completed');
    assert.ok(!rows.some((r) => (r.body as any).summary === 'Skipped'), 'nothing was closed as "Skipped"');
    assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId), 'the parked batch is closed by the resume');
    // "first" is processed before "second".
    const hist = historyText(botId);
    assert.ok(hist.includes('first') && hist.includes('second'), 'both messages ran');
    assert.ok(hist.indexOf('first') < hist.indexOf('second'), 'the first message ran before the second');
    assert.equal(modelCalls, callsAfterPark + 3, 'the resume and each message made one model call');
    assert.equal(readHeldForBot(botId).length, 0, 'no hold is left behind');
  } finally {
    toolMap.get('shell')!.impl = savedImpl;
  }
});

test('an expired self approval releases the turns held behind it', async () => {
  seed('bh_exp');
  seedParked('bh_exp', 'ap_bh_exp', 'pending', 'self', 8);
  addHold('u_bh_exp', 'bh_exp', { type: 'user', text: 'held behind expiry', defer: true }, 'approval');
  script([done]);
  modelCalls = 0;
  const closed = await expireStaleSelfApprovals(now());
  assert.equal(closed, 1, 'the stale self approval expired');
  await botQueue('bh_exp');
  assert.equal(readHeldForBot('bh_exp').length, 0, 'the hold is released');
  assert.ok(historyText('bh_exp').includes('held behind expiry'), 'the released trigger ran');
  assert.ok(modelCalls >= 1, 'the released trigger made a model call');
});

test('startup releases the approval holds of bots whose batch is gone and keeps the held resume', () => {
  // A hold with no parked batch: released at startup.
  seed('bh_orph');
  addHold('u_bh_orph', 'bh_orph', { type: 'user', text: 'orphaned hold', defer: true }, 'approval');
  script([done]);
  releaseOrphanedHolds();
  // A hold behind a still-parked batch: kept.
  seed('bh_still');
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)')
    .run('bh_still', JSON.stringify({ calls: [], outputs: [], approvalId: '', depth: 0, origin: 'user' }));
  addHold('u_bh_still', 'bh_still', { type: 'user', text: 'still held', defer: true }, 'approval');
  releaseOrphanedHolds();
  assert.equal(readHeldForBot('bh_orph').length, 0, 'the orphaned hold was claimed');
  assert.equal(readHeldForBot('bh_still').length, 1, 'the hold behind the parked batch stays');
});

test('a restart keeps a pending batch whose resume is held, and closes the one without', () => {
  seed('bh_restart');
  seedParked('bh_restart', 'ap_bh_restart', 'denied', 'user', 0);
  addHold('u_bh_restart', 'bh_restart', { type: 'resume' }, 'paused');
  seed('bh_restart2');
  seedParked('bh_restart2', 'ap_bh_restart2', 'denied', 'user', 0);
  recoverFromRestart();
  assert.ok(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('bh_restart'), 'the batch with the held resume survives');
  assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('bh_restart2'), 'the batch without a hold is closed');
});

test('a held turn keeps its subagent from being evicted', () => {
  seed('bh_ev_p');
  for (const id of ['bh_ev_s1', 'bh_ev_s2', 'bh_ev_s3', 'bh_ev_s4']) {
    db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,parent_bot_id,hidden,created_at,updated_at) VALUES (?,?,?,?,1,?,?)')
      .run(id, 'u_bh_ev_p', id, 'bh_ev_p', now(), now());
  }
  addHold('u_bh_ev_p', 'bh_ev_s1', { type: 'user', text: 'held', defer: true }, 'paused');
  createSubagent('bh_ev_p', 'one more helper');
  assert.ok(db.prepare('SELECT 1 FROM bots WHERE id=?').get('bh_ev_s1'), 'the subagent with the hold survived');
  const children = (db.prepare("SELECT id FROM bots WHERE parent_bot_id='bh_ev_p' AND hidden=1").all() as any[]).length;
  assert.equal(children, 4, 'the cap is still respected');
});

test('a pause during a two-call batch stops the second call and shows "Stopped."', async () => {
  seed('bh_batch');
  const userId = 'u_bh_batch';
  // One response carries both calls: the first runs while the second has not started yet.
  script([call('shell', { command: 'echo one' }, 'c1'), call('GMAIL_SEND_EMAIL', { to: 'a@b.test', subject: 'hi', body: 'hello' }, 'c2')], [done]);
  // A controlled shell impl: it signals that the first call started, then waits for the release.
  const savedImpl = toolMap.get('shell')!.impl;
  let markStarted!: () => void;
  const started = new Promise<void>((r) => { markStarted = r; });
  let releaseCall!: () => void;
  const release = new Promise<void>((r) => { releaseCall = r; });
  let ran = 0;
  toolMap.get('shell')!.impl = async () => {
    markStarted();
    await release;
    ran++;
    return { output: 'shell one', summary: 'ok' };
  };
  modelCalls = 0;
  const turn = enqueue('bh_batch', { type: 'user', text: 'start the batch' });
  try {
    await started; // the first call is running, the second has not started
    setFullPause(userId, true); // pause mid-batch
    releaseCall();
    await turn;
    await botQueue('bh_batch');
  } finally {
    toolMap.get('shell')!.impl = savedImpl;
  }
  assert.equal(ran, 1, 'the first call ran exactly once');
  assert.equal(modelCalls, 1, 'the batch made exactly one model call before the stop');
  const rows = listRows('bh_batch');
  const c1 = rows.find((r) => (r.body as any).callId === 'c1') as any;
  const c2 = rows.find((r) => (r.body as any).callId === 'c2') as any;
  assert.ok(c1 && c2, 'both calls have rows');
  assert.equal(c1.body.status, 'done', 'the first call completed');
  assert.equal(c2.body.status, 'denied', 'the second call was stopped');
  assert.equal(c2.body.summary, 'Not run', 'the second call reports "Not run"');
  // The second call was an ask that would have created a card; the pause stopped it first.
  assert.equal(rows.filter((r) => r.kind === 'card').length, 0, 'no approval card was created for the stopped batch');
  const stoppedNotice = rows.find((r) => r.kind === 'notice' && String((r.body as any).text ?? '').includes('Stopped'));
  assert.ok(stoppedNotice, 'a "Stopped." notice was added');
});

test('a turn queued behind a running one is held when pause starts', async () => {
  seed('bh_queued');
  const userId = 'u_bh_queued';
  // First turn will be running, second will queue behind it.
  script([done], [done]);
  modelCalls = 0;
  const firstTurn = enqueue('bh_queued', { type: 'user', text: 'first message' });
  // Wait for the first turn to start.
  await waitFor(() => modelCalls >= 1);
  // Queue a second turn while the first is running.
  const secondTurn = enqueue('bh_queued', { type: 'user', text: 'second message' });
  // Pause before the second turn runs.
  setFullPause(userId, true);
  await Promise.all([firstTurn, secondTurn]);
  await botQueue('bh_queued');
  // The second turn should be held, not run.
  const held = readHeldForBot('bh_queued');
  assert.equal(held.length, 1, 'the queued turn is held');
  assert.equal(held[0].reason, 'paused');
  assert.deepEqual(held[0].trigger, { type: 'user', text: 'second message' });
  // Only one model call should have happened (for the first turn).
  assert.equal(modelCalls, 1, 'only the first turn made a model call');
});

test('a bot message is held during a full pause and an inbox dismiss of a self approval is refused until the pause lifts', async () => {
  seed('bh_bot_inbox');
  const userId = 'u_bh_bot_inbox';
  // Park a real approval first: it files its own inbox item.
  const approvalId = await parkAsk('bh_bot_inbox');
  const item = db.prepare("SELECT * FROM inbox_items WHERE user_id=? AND source='approval' AND status='open'").get(userId) as any;
  assert.ok(item, 'the approval filed an inbox item');
  // An auth session so the real inbox route can act on the item.
  const t = now();
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * DAY);
  const cookie = `taskbot_session=tok_${userId}`;
  // Now pause everything.
  setFullPause(userId, true);
  const callsAfterPark = modelCalls;
  // A bot message, and an inbox dismiss of the approval.
  await enqueue('bh_bot_inbox', { type: 'bot', fromBotId: 'b_other', fromName: 'Other', text: 'hello from bot', depth: 0 });
  const res = await inboxApi.request(`/${item.id}`, {
    method: 'PATCH',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'dismissed' }),
  });
  // The dismiss is a decision like POST /approvals/:id: refused while paused, writing nothing.
  assert.equal(res.status, 409, 'the decision was refused');
  assert.deepEqual(await res.json(), { error: 'Taskbot is paused.' });
  await botQueue('bh_bot_inbox');
  // Only the bot message is held: the refused dismiss left no resume behind.
  const held = readHeldForBot('bh_bot_inbox');
  assert.deepEqual(held.map((h) => h.trigger.type), ['bot'], 'only the bot message is held');
  assert.equal(held[0].reason, 'paused', 'the bot message is held by the pause');
  assert.equal(modelCalls, callsAfterPark, 'neither made a model call');
  assert.equal((db.prepare('SELECT status FROM inbox_items WHERE id=?').get(item.id) as any).status, 'open', 'the item was not written');
  assert.equal((db.prepare('SELECT status FROM approvals WHERE id=?').get(approvalId) as any).status, 'pending', 'the approval was not decided');
  assert.ok(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('bh_bot_inbox'), 'the parked batch survives');

  // Once the pause lifts, the same dismiss denies the approval and its resume runs.
  setFullPause(userId, false);
  const res2 = await inboxApi.request(`/${item.id}`, {
    method: 'PATCH',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'dismissed' }),
  });
  assert.equal(res2.status, 200, 'the item was dismissed');
  assert.equal((db.prepare('SELECT status FROM approvals WHERE id=?').get(approvalId) as any).status, 'denied', 'the dismissed approval is denied');
  await botQueue('bh_bot_inbox');
  assert.equal(modelCalls, callsAfterPark + 1, 'the resume made exactly one model call');
  assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('bh_bot_inbox'), 'the parked batch completed');
});

// ---------- the paused_all migration on an old database (subprocess: the test DB is :memory: at import time) ----------

const OLD_DB_SCRIPT = `
import Database from 'better-sqlite3';
const file = process.env.DB_PATH;
{
  const db = new Database(file);
  db.exec(\`CREATE TABLE autonomy_settings (user_id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0)\`);
  db.prepare('INSERT INTO autonomy_settings(user_id,paused) VALUES (?,?)').run('u_old', 1);
  db.close();
}
const mod = await import(process.env.ORIGIN_TS);
const { db } = await import(process.env.DB_TS);
const out = {
  migrated: !!db.prepare("SELECT 1 FROM pragma_table_info('autonomy_settings') WHERE name='paused_all'").get(),
  oldFullyPaused: mod.isFullyPaused('u_old'),
  oldPaused: mod.isPaused('u_old'),
};
mod.setFullPause('u_old', true);
out.oldAfterPause = [mod.isFullyPaused('u_old'), mod.isPaused('u_old')];
mod.setFullPause('u_old', false);
out.oldAfterUnpause = [mod.isFullyPaused('u_old'), mod.isPaused('u_old')];
mod.setFullPause('u_new', true);
out.newAfterPause = [mod.isFullyPaused('u_new'), mod.isPaused('u_new')];
mod.setFullPause('u_new', false);
out.newAfterUnpause = [mod.isFullyPaused('u_new'), mod.isPaused('u_new')];
mod.setPaused('u_sp', true);
out.selfPauseIsNotFull = [mod.isFullyPaused('u_sp'), mod.isPaused('u_sp')];
process.stdout.write(JSON.stringify(out));
`;

test('an old autonomy_settings table gains paused_all and the pause switches behave', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hold-old-'));
  const file = path.join(dir, 'old.db');
  const originTs = fileURLToPath(new URL('../src/agent/origin.ts', import.meta.url));
  const dbTs = fileURLToPath(new URL('../src/db.ts', import.meta.url));
  const out = JSON.parse(
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', OLD_DB_SCRIPT], {
      env: { ...process.env, DB_PATH: file, ORIGIN_TS: pathToFileURL(originTs).href, DB_TS: pathToFileURL(dbTs).href },
      encoding: 'utf8',
      timeout: 60_000,
    }),
  ) as Record<string, any>;
  assert.equal(out.migrated, true, 'the column is added');
  assert.equal(out.oldFullyPaused, false, 'the old self pause is not a full pause');
  assert.equal(out.oldPaused, true, 'the old self pause still pauses self work');
  assert.deepEqual(out.oldAfterPause, [true, true], 'a full pause stops everything');
  assert.deepEqual(out.oldAfterUnpause, [false, true], 'unpausing everything leaves the user\u2019s own self pause alone');
  assert.deepEqual(out.newAfterPause, [true, true]);
  assert.deepEqual(out.newAfterUnpause, [false, false]);
  assert.deepEqual(out.selfPauseIsNotFull, [false, true], 'a self pause alone never looks like a full pause');
  fs.rmSync(dir, { recursive: true, force: true });
});