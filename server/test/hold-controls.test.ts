import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { loadHistory } from '../src/store.js';
import { toolMap } from '../src/agent/tools.js';
import {
  enqueue,
  expireApprovals,
  interruptForPause,
  isBotBusy,
  listHeld,
  releaseHeld,
  supersedeTurns,
  resolveApproval,
  setComposioToolsForTests,
  setModelCallForTests,
} from '../src/agent/loop.js';
import { setFullPause } from '../src/agent/origin.js';
import { addHold, readHeldForBot } from '../src/agent/held.js';
import { handOff, captchaAwaiting, clearCaptchaWait } from '../src/agent/captcha.js';
import type { ToolCtx } from '../src/agent/tools.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);
// There is no model endpoint in tests: the context budget must not try to look the model up.
setContextTokensForTests(null);

function seed(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, id, t, t);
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

const historyText = (botId: string) =>
  loadHistory(botId).flatMap((it: any) => (typeof it.content === 'string' ? [it.content] : Array.isArray(it.content) ? it.content.map((c: any) => String(c.text ?? c.output ?? '')) : [String(it.output ?? '')])).join('\n');

/** Seed an approval and its matching pending_turns state directly, without a turn. */
function seedParked(botId: string, approvalId: string, status: string, origin: string) {
  const t = now();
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

/** Replace the shell impl with one that counts runs; returns the restore function. */
function countingShell(): { restore: () => void; count: () => number } {
  const savedImpl = toolMap.get('shell')!.impl;
  let ran = 0;
  toolMap.get('shell')!.impl = async () => { ran++; return { output: 'shell ok', summary: 'ok' }; };
  return { restore: () => { toolMap.get('shell')!.impl = savedImpl; }, count: () => ran };
}

/** Park a shell ask whose command names the coding CLI, so the gate always asks. */
async function parkShellAsk(botId: string) {
  script([call('shell', { command: 'claude -p do the thing' }, 'c1')], [done]);
  const turn = enqueue(botId, { type: 'user', text: 'park the batch' });
  await waitFor(() => !!db.prepare('SELECT id FROM approvals WHERE bot_id=?').get(botId));
  await turn.catch(() => undefined);
  return (db.prepare('SELECT id FROM approvals WHERE bot_id=?').get(botId) as any).id as string;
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

test('a paused approval, allowed during the pause, runs once on release before the held message', async () => {
  seed('hc_t1');
  const botId = 'hc_t1';
  const userId = 'u_hc_t1';
  const sh = countingShell();
  try {
    const approvalId = await parkShellAsk(botId);
    setFullPause(userId, true);
    // The approval is allowed while paused: the resume is held first.
    resolveApproval(userId, approvalId, 'allow');
    await botQueue(botId);
    // Then a message arrives: it is held behind the resume.
    await enqueue(botId, { type: 'user', text: 'held during pause' });
    await botQueue(botId);
    const held = readHeldForBot(botId);
    assert.deepEqual(held.map((h) => h.trigger.type), ['resume', 'user'], 'the resume and the message are held, resume first');
    assert.equal(sh.count(), 0, 'the approved tool did not run while paused');
    // Unpause and release everything.
    setFullPause(userId, false);
    const ids = listHeld(userId).map((h) => h.id);
    await releaseHeld(userId, ids, []);
    await botQueue(botId);
    assert.equal(sh.count(), 1, 'the approved tool ran exactly once');
    const hist = historyText(botId);
    assert.ok(hist.includes('held during pause'), 'the held message ran');
    assert.equal(readHeldForBot(botId).length, 0, 'no hold is left behind');
  } finally {
    sh.restore();
  }
});

test('releaseHeld keeps the original order across bots, never runs a discarded item, and never runs twice', async () => {
  seed('hc_t2a');
  seed('hc_t2b');
  script([done]);
  modelCalls = 0;
  // The rows are held before the pause is cleared (the caller clears it before releasing).
  setFullPause('u_hc_t2a', true);
  setFullPause('u_hc_t2b', true);
  addHold('u_hc_t2a', 'hc_t2a', { type: 'user', text: 'first message' }, 'paused');
  addHold('u_hc_t2b', 'hc_t2b', { type: 'user', text: 'second message' }, 'paused');
  addHold('u_hc_t2a', 'hc_t2a', { type: 'user', text: 'never runs' }, 'paused');
  const held = listHeld('u_hc_t2a').length + listHeld('u_hc_t2b').length;
  assert.equal(held, 3, 'three holds exist');
  setFullPause('u_hc_t2a', false);
  setFullPause('u_hc_t2b', false);
  const first = db.prepare("SELECT id FROM held_turns WHERE json_extract(payload,'$.text')='first message'").get()!.id as string;
  const second = db.prepare("SELECT id FROM held_turns WHERE json_extract(payload,'$.text')='second message'").get()!.id as string;
  const discard = db.prepare("SELECT id FROM held_turns WHERE json_extract(payload,'$.text')='never runs'").get()!.id as string;
  await releaseHeld('u_hc_t2a', [first], [discard]);
  await releaseHeld('u_hc_t2b', [second], []);
  await Promise.all([botQueue('hc_t2a'), botQueue('hc_t2b')]);
  assert.ok(historyText('hc_t2a').includes('first message'), 'the first bot ran its hold');
  assert.ok(historyText('hc_t2b').includes('second message'), 'the second bot ran its hold');
  assert.ok(!historyText('hc_t2a').includes('never runs'), 'the discarded item never ran');
  assert.ok(!historyText('hc_t2b').includes('never runs'));
  // A second call on the same ids finds nothing to run.
  const callsAfterRelease = modelCalls;
  await releaseHeld('u_hc_t2a', [first], [discard]);
  await releaseHeld('u_hc_t2b', [second], []);
  await Promise.all([botQueue('hc_t2a'), botQueue('hc_t2b')]);
  assert.equal(modelCalls, callsAfterRelease, 'nothing ran twice');
});

test('an expired approval leaves its deferred item dead when it is discarded, and run exactly once when it is run', async () => {
  const userId = 'u_hc_t3';
  // 1. The item is discarded after it was deferred and expired.
  seed('hc_t3a');
  seedParked('hc_t3a', 'ap_hc_t3a', 'pending', 'user');
  addHold(userId, 'hc_t3a', { type: 'user', text: 'deferred then discarded', defer: true }, 'approval');
  script([done]);
  modelCalls = 0;
  const expiredA = await expireApprovals(['hc_t3a']);
  assert.equal(expiredA.length, 1, 'the approval expired');
  assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('hc_t3a'), 'the batch is closed');
  assert.equal(readHeldForBot('hc_t3a').filter((h) => h.reason === 'approval').length, 0, 'the approval holds were relabelled');
  const discardedId = db.prepare("SELECT id FROM held_turns WHERE json_extract(payload,'$.text')='deferred then discarded'").get()?.id as string | undefined;
  assert.ok(discardedId, 'the hold survived the expiry');
  const callsAfterExpire = modelCalls;
  await releaseHeld(userId, [], [discardedId!]);
  await botQueue('hc_t3a');
  assert.equal(modelCalls, callsAfterExpire, 'the discarded item made no model call');
  assert.ok(!historyText('hc_t3a').includes('deferred then discarded'), 'the discarded text never ran');
  // A further unrelated turn still does not run it.
  script([done]);
  await enqueue('hc_t3a', { type: 'user', text: 'unrelated later turn' });
  await botQueue('hc_t3a');
  assert.ok(!historyText('hc_t3a').includes('deferred then discarded'), 'it stays dead');
  // 2. The same setup, but the item is released instead.
  seed('hc_t3b');
  seedParked('hc_t3b', 'ap_hc_t3b', 'pending', 'user');
  addHold(userId, 'hc_t3b', { type: 'user', text: 'deferred then run', defer: true }, 'approval');
  modelCalls = 0;
  const expiredB = await expireApprovals(['hc_t3b']);
  assert.equal(expiredB.length, 1, 'the approval expired');
  const runId = db.prepare("SELECT id FROM held_turns WHERE json_extract(payload,'$.text')='deferred then run'").get()!.id as string;
  await releaseHeld(userId, [runId], []);
  await botQueue('hc_t3b');
  assert.ok(historyText('hc_t3b').includes('deferred then run'), 'the released item ran');
  assert.ok(modelCalls >= 1, 'it made a model call');
  assert.equal(readHeldForBot('hc_t3b').length, 0, 'no hold is left');
  // A second release of the same id runs nothing again.
  const callsAfterRun = modelCalls;
  await releaseHeld(userId, [runId], []);
  await botQueue('hc_t3b');
  assert.equal(modelCalls, callsAfterRun, 'it ran exactly once');
});

test('interruptForPause leaves an interrupted item and relabels approval holds', async () => {
  seed('hc_t4');
  const userId = 'u_hc_t4';
  // A turn running on a tool call the test holds: it is abortable by interruptForPause.
  const savedImpl = toolMap.get('shell')!.impl;
  let markStarted!: () => void;
  const started = new Promise<void>((r) => { markStarted = r; });
  let releaseCall!: () => void;
  const release = new Promise<void>((r) => { releaseCall = r; });
  // The first shell call (which closes the parked batch) blocks until the test releases it.
  let first = true;
  toolMap.get('shell')!.impl = async () => {
    if (first) { first = false; markStarted(); await release; }
    return { output: 'shell ok', summary: 'ok' };
  };
  addHold(userId, 'hc_t4', { type: 'user', text: 'approval hold', defer: true }, 'approval');
  // A parked batch with a pending approval: the approval hold is about it, so interruptForPause relabels it.
  const t = now();
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)')
    .run('ap_hc_t4', 'hc_t4', 1, 'c0', '', 'pending', t, 'user');
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)')
    .run('hc_t4', JSON.stringify({ calls: [], outputs: [], approvalId: 'ap_hc_t4', depth: 0, origin: 'user' }));
  script([call('shell', { command: 'echo one' }, 'c1')], [done]);
  modelCalls = 0;
  // The turn starts unpaused so its model call runs; the pause begins while it works.
  const turn = enqueue('hc_t4', { type: 'user', text: 'running turn' });
  try {
    await started;
    setFullPause(userId, true);
    interruptForPause(userId);
    releaseCall();
    await turn.catch(() => undefined);
    await botQueue('hc_t4');
  } finally {
    toolMap.get('shell')!.impl = savedImpl;
  }
  const held = readHeldForBot('hc_t4');
  const interrupted = held.filter((h) => h.reason === 'interrupted');
  assert.equal(interrupted.length, 1, 'the interrupted hold is there');
  assert.equal(interrupted[0].trigger.type, 'system');
  assert.ok(String((interrupted[0].trigger as any).text).includes('stopped by a pause'), 'the text names the pause');
  assert.ok(held.every((h) => h.reason !== 'approval'), 'the approval hold was relabelled');
  assert.deepEqual(listHeld(userId).map((h) => h.kind).sort(), ['interrupted', 'message'], 'kinds map through listHeld');
});

test('supersedeTurns stops the turns queued behind a running one, counted from before the queued turns could run', async () => {
  seed('hc_t5');
  // The running turn's model call blocks until the test releases it, so the queued turns cannot run
  // before that: the model-call baseline is taken while they are still only queued.
  let markStarted!: () => void;
  const started = new Promise<void>((r) => { markStarted = r; });
  let releaseCall!: () => void;
  const release = new Promise<void>((r) => { releaseCall = r; });
  modelCalls = 0;
  setModelCallForTests(async () => {
    modelCalls++;
    markStarted();
    await release;
    return { output: [done] };
  });
  const firstTurn = enqueue('hc_t5', { type: 'user', text: 'running first' });
  await started;
  // A bot message and its helper queue up behind the running turn.
  const queuedHelper = enqueue('hc_t5', { type: 'bot', fromBotId: 'hc_t5_other', fromName: 'Helper', text: 'queued helper text', depth: 0 });
  const queued = enqueue('hc_t5', { type: 'user', text: 'queued turn text' });
  assert.equal(modelCalls, 1, 'the baseline: only the running turn has called the model so far');
  supersedeTurns(['hc_t5']);
  releaseCall();
  await Promise.all([firstTurn, queuedHelper, queued]);
  await botQueue('hc_t5');
  assert.equal(modelCalls, 1, 'the queued turns never called the model');
  // A turn enqueued afterwards runs normally.
  setModelCallForTests(async () => { modelCalls++; return { output: [done] }; });
  await enqueue('hc_t5', { type: 'user', text: 'fresh after supersede' });
  await botQueue('hc_t5');
  const hist = historyText('hc_t5');
  assert.equal(modelCalls, 2, 'only the fresh turn called the model');
  assert.ok(hist.includes('queued turn text'), 'the superseded turn left its text in history');
  assert.ok(hist.includes('queued helper text'), 'the superseded bot message left its text in history');
  assert.ok(hist.includes('fresh after supersede'), 'the fresh turn ran');
});

test('supersedeTurns right after resolveApproval: the tool does not run and no batch remains', async () => {
  seed('hc_t6');
  const userId = 'u_hc_t6';
  const sh = countingShell();
  try {
    const approvalId = await parkShellAsk('hc_t6');
    // The user pauses, then allows: the resume queues but is held behind the pause, so it never runs
    // on its own. The supersede below drops it and closes the batch.
    setFullPause(userId, true);
    resolveApproval(userId, approvalId, 'allow');
    await botQueue('hc_t6');
    assert.equal(readHeldForBot('hc_t6').length, 1, 'the resume is held behind the pause');
    assert.equal(sh.count(), 0, 'the approved tool did not run while held');
    supersedeTurns(['hc_t6']);
    await botQueue('hc_t6');
    await waitFor(() => !isBotBusy('hc_t6'));
    assert.equal(sh.count(), 0, 'the approved tool never ran');
    assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('hc_t6'), 'no pending_turns row remains');
    assert.equal(readHeldForBot('hc_t6').length, 0, 'the hold is gone');
  } finally {
    sh.restore();
  }
});

test('supersedeTurns on a resume queued with no turn running closes the decided batch', async () => {
  seed('hc_t6b');
  const userId = 'u_hc_t6b';
  const sh = countingShell();
  try {
    const approvalId = await parkShellAsk('hc_t6b');
    // No pause: the resume queues behind nothing and has not started yet. Supersede in the same tick:
    // "no turn is running" must mean no active AbortController, not an empty queue — otherwise the
    // superseded resume strands the batch whose approval is already decided.
    resolveApproval(userId, approvalId, 'allow');
    supersedeTurns(['hc_t6b']);
    await botQueue('hc_t6b');
    await waitFor(() => !isBotBusy('hc_t6b'));
    assert.equal(sh.count(), 0, 'the approved tool never ran');
    assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('hc_t6b'), 'no pending_turns row remains');
    assert.equal(readHeldForBot('hc_t6b').length, 0, 'no hold is left');
  } finally {
    sh.restore();
  }
});

test('a supersede during an inline held resume stops the outer turn before its own model call', async () => {
  seed('hc_t7');
  const userId = 'u_hc_t7';
  const sh = countingShell();
  try {
    const approvalId = await parkShellAsk('hc_t7');
    // The approval is allowed while paused: its resume is held behind the pause.
    setFullPause(userId, true);
    resolveApproval(userId, approvalId, 'allow');
    await botQueue('hc_t7');
    assert.equal(readHeldForBot('hc_t7').length, 1, 'the resume is held behind the pause');
    setFullPause(userId, false);
    // A message arrives: it runs the held resume inline, and the resume's model call is gated, so the
    // supersede below lands while the inline resume is mid-flight.
    let markStarted!: () => void;
    const started = new Promise<void>((r) => { markStarted = r; });
    let releaseCall!: () => void;
    const release = new Promise<void>((r) => { releaseCall = r; });
    modelCalls = 0;
    setModelCallForTests(async () => {
      modelCalls++;
      markStarted();
      await release;
      return { output: [done] };
    });
    const messageTurn = enqueue('hc_t7', { type: 'user', text: 'message that runs the resume inline' });
    await started;
    const callsAtSupersede = modelCalls;
    supersedeTurns(['hc_t7']);
    releaseCall();
    await messageTurn.catch(() => undefined);
    await botQueue('hc_t7');
    assert.equal(modelCalls, callsAtSupersede, 'the outer turn made no model call of its own');
    assert.ok(historyText('hc_t7').includes('message that runs the resume inline'), 'the superseded message left its text in history');
    assert.equal(sh.count(), 1, 'the approved tool ran as part of the inline resume');
  } finally {
    sh.restore();
  }
});

test('releaseHeld queues every released row before any of them runs, so a supersede supersedes them all', async () => {
  seed('hc_t8');
  const userId = 'u_hc_t8';
  setFullPause(userId, true);
  await enqueue('hc_t8', { type: 'user', text: 'first released message' });
  await enqueue('hc_t8', { type: 'user', text: 'second released message' });
  const rows = listHeld(userId);
  assert.equal(rows.length, 2, 'both messages are held');
  setFullPause(userId, false);
  // The first released message's model call is gated, so the supersede below lands while the first
  // released turn runs and the second is either already queued (fixed) or not yet queued (unfixed).
  let markStarted!: () => void;
  const started = new Promise<void>((r) => { markStarted = r; });
  let releaseCall!: () => void;
  const release = new Promise<void>((r) => { releaseCall = r; });
  modelCalls = 0;
  setModelCallForTests(async () => {
    modelCalls++;
    markStarted();
    await release;
    return { output: [done] };
  });
  const releasePromise = releaseHeld(userId, rows.map((h) => h.id), []);
  await started;
  supersedeTurns(['hc_t8']);
  releaseCall();
  await releasePromise;
  await botQueue('hc_t8');
  assert.equal(modelCalls, 1, 'the second released message never called the model');
  const hist = historyText('hc_t8');
  assert.ok(hist.includes('first released message'), 'the first message ran');
  assert.ok(hist.includes('second released message'), 'the superseded second message left its text in history');
});

test("releaseHeld only claims the caller's own rows", async () => {
  seed('hc_t9a');
  seed('hc_t9b');
  setFullPause('u_hc_t9a', true);
  setFullPause('u_hc_t9b', true);
  await enqueue('hc_t9a', { type: 'user', text: 'a message' });
  await enqueue('hc_t9b', { type: 'user', text: 'b message' });
  const bRow = listHeld('u_hc_t9b')[0];
  assert.ok(bRow, 'the other user has a held row');
  setFullPause('u_hc_t9a', false);
  setFullPause('u_hc_t9b', false);
  script([done]);
  // The first release call mentions the other user's row: it must not claim or run it.
  await releaseHeld('u_hc_t9a', [bRow.id], []);
  await botQueue('hc_t9b');
  assert.equal(readHeldForBot('hc_t9b').length, 1, "the other user's row is still held");
  assert.ok(!historyText('hc_t9b').includes('b message'), "the other user's message did not run");
  // The owning user's release call runs it.
  await releaseHeld('u_hc_t9b', [bRow.id], []);
  await botQueue('hc_t9b');
  assert.ok(historyText('hc_t9b').includes('b message'), 'the owner ran it');
  assert.equal(readHeldForBot('hc_t9b').length, 0, 'no hold is left');
});

test("interruptForPause interrupts only the running bot and keeps an idle bot's captcha wait", async () => {
  seed('hc_t10');
  seed('hc_t10i');
  const userId = 'u_hc_t10';
  // Both bots belong to the same user: interruptForPause iterates the user's bots.
  db.prepare('UPDATE bots SET user_id=? WHERE id=?').run(userId, 'hc_t10i');
  try {
    // The idle bot: a finished turn leaves a captcha wait, and an approval hold waits behind it.
    script([done]);
    await enqueue('hc_t10i', { type: 'user', text: 'finish first' });
    await botQueue('hc_t10i');
    const ctx: ToolCtx = { userId, botId: 'hc_t10i', enqueueBotMessage: () => false, depth: 0, origin: 'user' };
    await handOff(ctx, 'a Cloudflare check');
    assert.ok(captchaAwaiting('hc_t10i'), 'the idle bot waits on a captcha');
    addHold(userId, 'hc_t10i', { type: 'user', text: 'idle approval hold', defer: true }, 'approval');
    // The running bot: its model call is gated, so its turn is still running when the pause begins.
    let markStarted!: () => void;
    const started = new Promise<void>((r) => { markStarted = r; });
    let releaseCall!: () => void;
    const release = new Promise<void>((r) => { releaseCall = r; });
    modelCalls = 0;
    setModelCallForTests(async () => {
      modelCalls++;
      markStarted();
      await release;
      return { output: [done] };
    });
    const runningTurn = enqueue('hc_t10', { type: 'user', text: 'running turn' });
    await started;
    setFullPause(userId, true);
    interruptForPause(userId);
    releaseCall();
    await runningTurn.catch(() => undefined);
    await botQueue('hc_t10');
    await botQueue('hc_t10i');
    // Only the running bot is interrupted.
    assert.equal(readHeldForBot('hc_t10').filter((h) => h.reason === 'interrupted').length, 1, 'the running bot got an interrupted hold');
    assert.equal(readHeldForBot('hc_t10i').filter((h) => h.reason === 'interrupted').length, 0, 'the idle bot got none');
    // The idle bot kept its captcha wait, and its approval hold was relabelled.
    assert.ok(captchaAwaiting('hc_t10i'), 'the idle bot keeps its captcha wait');
    const idleHeld = readHeldForBot('hc_t10i');
    assert.equal(idleHeld.length, 1, 'only the approval hold remains');
    assert.equal(idleHeld[0].reason, 'paused', 'the approval hold was relabelled');
  } finally {
    clearCaptchaWait('hc_t10i');
  }
});

test('a held resume whose approval was denied reads declined, not approved', async () => {
  seed('hc_t11');
  const botId = 'hc_t11';
  const userId = 'u_hc_t11';
  try {
    const approvalId = await parkShellAsk(botId);
    setFullPause(userId, true);
    resolveApproval(userId, approvalId, 'deny');
    await botQueue(botId);
    const held = listHeld(userId);
    assert.equal(held.length, 1, 'the resume is held');
    assert.ok(held[0].summary.startsWith('declined: '), `summary reads declined, got: ${held[0].summary}`);
  } finally {
    setFullPause(userId, false);
  }
});

test('releaseHeld runs a bot\'s held resume before its other held rows, not in held or runIds order', async () => {
  seed('hc_t12');
  const botId = 'hc_t12';
  const userId = 'u_hc_t12';
  const sh = countingShell();
  try {
    const approvalId = await parkShellAsk(botId);
    setFullPause(userId, true);
    // The message is held first, the resume second.
    await enqueue(botId, { type: 'user', text: 'held before resume' });
    await botQueue(botId);
    resolveApproval(userId, approvalId, 'allow');
    await botQueue(botId);
    const held = readHeldForBot(botId);
    assert.deepEqual(held.map((h) => h.trigger.type), ['user', 'resume'], 'the message is held before the resume');
    assert.equal(sh.count(), 0, 'nothing ran during the pause');
    setFullPause(userId, false);
    const ids = listHeld(userId).map((h) => h.id); // held order: [message, resume]
    // Release with the runIds in reverse held order: the bot's resume must still precede its other
    // rows, so the approved tool runs instead of being cancelled by the earlier-held message.
    await releaseHeld(userId, [ids[1], ids[0]], []);
    await botQueue(botId);
    assert.equal(sh.count(), 1, 'the approved tool ran exactly once');
    assert.ok(historyText(botId).includes('held before resume'), 'the held message ran after the resume');
  } finally {
    sh.restore();
  }
});

test('discarding a held resume releases the bot\'s approval holds instead of stranding them', async () => {
  seed('hc_t13');
  const botId = 'hc_t13';
  const userId = 'u_hc_t13';
  const approvalId = await parkShellAsk(botId);
  // A defer:true message is held as an approval hold behind the parked batch.
  script([done]);
  modelCalls = 0;
  await enqueue(botId, { type: 'user', text: 'deferred behind approval', defer: true });
  await botQueue(botId);
  assert.equal(readHeldForBot(botId).filter((h) => h.reason === 'approval').length, 1, 'the message is held as an approval hold');
  setFullPause(userId, true);
  resolveApproval(userId, approvalId, 'allow');
  await botQueue(botId);
  const resumeId = listHeld(userId).find((h) => h.kind === 'approved_action')!.id;
  setFullPause(userId, false);
  // Discard the resume: the approval hold must be released, not stranded behind a dead batch.
  await releaseHeld(userId, [], [resumeId]);
  await botQueue(botId);
  assert.ok(historyText(botId).includes('deferred behind approval'), 'the deferred message ran');
  assert.equal(readHeldForBot(botId).length, 0, 'no hold is left behind');
});