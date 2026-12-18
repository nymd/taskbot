import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { listRows } from '../src/store.js';
import { initSubagents, deleteSubagent } from '../src/agent/subagents.js';
import { api } from '../src/routes.js';
import { enqueue, isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { TOOLS, toolMap, type ToolCtx } from '../src/agent/tools.js';
import { checkAfterAction, captchaAwaiting, handOff, captchaTick, clearCaptchaWait } from '../src/agent/captcha.js';
import { recoverFromRestart } from '../src/reliability.js';
import { computers } from '../src/desktop/provider.js';
import {
  LOGIN_WAIT_GATED_TOOLS,
  LOGIN_WAIT_REFUSAL,
  LOGIN_WAIT_WITHHELD,
  LOGIN_DONE_TEXT,
  LOGIN_CANCEL_TEXT,
  openLoginWait,
  loginWaitSince,
  expireLoginWaits,
  loginWaitsApi,
} from '../src/login-waits.js';

initSubagents();
setComposioToolsForTests(async () => []);

const app = new Hono().route('/api/login-waits', loginWaitsApi);
const botApp = new Hono().route('/api', api);

function seed(id: string, userId = `u_${id}`): string {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, 'B', t, t);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
  return `taskbot_session=tok_${userId}`;
}

function seedComputer(userId: string, botId: string, screenId: string) {
  const t = now();
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run(userId, `c_${userId}`, 'running', t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run(botId, userId, screenId, t);
}

function insertWait(userId: string, botId: string, createdAt: number, status = 'open', origin = 'user'): string {
  const waitId = `lw_${botId}_${Math.random().toString(36).slice(2, 10)}`;
  db.prepare('INSERT INTO login_waits(id,user_id,bot_id,site,reason,origin,status,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(waitId, userId, botId, 'x.com', 'test', origin, status, createdAt);
  return waitId;
}

const waitStatus = (waitId: string) => (db.prepare('SELECT status FROM login_waits WHERE id=?').get(waitId) as any)?.status ?? null;
const historyOf = (botId: string) =>
  (db.prepare("SELECT item FROM llm_items WHERE bot_id=? ORDER BY generation, idx").all(botId) as any[]).map((r) => JSON.parse(r.item));
const toolCallRows = (botId: string) => listRows(botId).filter((r) => r.kind === 'tool-call').map((r) => r.body as any);

const msg = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (name: string, args: any, id: string) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });

function script(steps: any[][]) {
  let i = 0;
  setModelCallForTests(async () => {
    const out = steps[Math.min(i, steps.length - 1)];
    i++;
    return { output: out };
  });
}

/** Wait until this bot's serial queue is empty and no batch is parked. */
const settled = async (botId: string) => {
  const deadline = Date.now() + 5000;
  while (isBotBusy(botId) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(!isBotBusy(botId), `${botId} is still busy`);
  assert.ok(!db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId), `${botId} still has a pending turn`);
};

const settleAll = async () => {
  for (const b of db.prepare('SELECT id FROM bots').all() as any[]) await settled(b.id).catch(() => undefined);
};

afterEach(async () => {
  await settleAll();
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  db.prepare('DELETE FROM login_waits').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM approvals').run();
  for (const u of db.prepare('SELECT id FROM users').all() as any[]) setPaused(u.id, false);
});

test('the gated set covers every tool that touches the screen', () => {
  for (const name of [
    'computer_screenshot', 'computer_click', 'computer_type', 'computer_key', 'computer_scroll', 'computer_drag',
    'open_browser', 'shell', 'save_file', 'request_captcha_help', 'delegate_coding_task',
    'search_web', 'read_webpage', 'read_pages',
  ]) {
    assert.ok(LOGIN_WAIT_GATED_TOOLS.has(name), `${name} is gated`);
  }
  // Every registered tool whose implementation touches the screen must be in the gated set.
  // (`read_pages` may not be registered in the test env, so it is asserted against the constant above.)
  for (const t of TOOLS) {
    if (/onScreen|shot\(|screenFor/.test(String(t.impl))) {
      assert.ok(LOGIN_WAIT_GATED_TOOLS.has(t.name), `${t.name} touches the screen but is not gated`);
    }
  }
});

test('loginWaitSince sees a wait opened during a call even after it closed', () => {
  seed('b_lw_unit', 'u_lw_unit');
  const t0 = now();
  assert.equal(loginWaitSince('u_lw_unit', t0 - 1000), false);
  const w = insertWait('u_lw_unit', 'b_lw_unit', t0);
  db.prepare("UPDATE login_waits SET status='done' WHERE id=?").run(w);
  assert.equal(loginWaitSince('u_lw_unit', t0 - 1), true);
  assert.equal(loginWaitSince('u_lw_unit', t0 + 1000), false);
});

test('request_login validates its arguments', async () => {
  seed('b_lw_val');
  const tool = toolMap.get('request_login')!;
  const ctx: ToolCtx = { userId: 'u_b_lw_val', botId: 'b_lw_val', enqueueBotMessage: () => {}, depth: 0, origin: 'user' };
  assert.match(String((await tool.impl({ site: '', reason: 'r' }, ctx)).output), /site/);
  assert.match(String((await tool.impl({ site: 'x', reason: '' }, ctx)).output), /reason/);
  assert.match(String((await tool.impl({ site: 'x'.repeat(201), reason: 'r' }, ctx)).output), /site/);
  assert.match(String((await tool.impl({ site: 'x', reason: 'r'.repeat(501) }, ctx)).output), /reason/);
  const first = await tool.impl({ site: 'x.com', reason: 'r' }, ctx);
  assert.match(String(first.output), /Asked the user/);
  assert.equal(first.endTurn, true);
  const second = await tool.impl({ site: 'y.com', reason: 'r' }, ctx);
  assert.match(String(second.output), /already signing in/);
});

test('request_login posts a login card and ends the turn', async () => {
  seed('b_lw_card');
  let modelCalls = 0;
  setModelCallForTests(async () => {
    modelCalls++;
    if (modelCalls === 1) return { output: [call('request_login', { site: 'x.com', reason: 'posting' }, 'c1')] };
    return { output: [msg('should not run')] };
  });
  await enqueue('b_lw_card', { type: 'user', text: 'sign in somewhere' });
  assert.equal(modelCalls, 1, 'the turn ended at the request');
  const waits = db.prepare('SELECT * FROM login_waits').all() as any[];
  assert.equal(waits.length, 1);
  assert.equal(waits[0].status, 'open');
  assert.equal(waits[0].site, 'x.com');
  assert.equal(waits[0].reason, 'posting');
  assert.equal(waits[0].origin, 'user');
  const cards = listRows('b_lw_card').filter((r) => r.kind === 'card');
  assert.equal(cards.length, 1);
  const body: any = cards[0].body;
  assert.equal(body.card, 'login');
  assert.equal(body.status, 'open');
  assert.equal(body.waitId, waits[0].id);
  assert.equal(body.site, 'x.com');
  assert.equal(body.reason, 'posting');
});

test('a batch of request_login and computer_screenshot does not run the screenshot', async () => {
  seed('b_lw_batch');
  let shots = 0;
  const savedShot = computers.screenshot;
  computers.screenshot = async () => {
    shots++;
    return { image: 'aGVsbG8=', mime_type: 'image/jpeg', width: 10, height: 10 };
  };
  try {
    script([[call('request_login', { site: 'x.com', reason: 'r' }, 'c1'), call('computer_screenshot', {}, 'c2')], [msg('x')]]);
    await enqueue('b_lw_batch', { type: 'user', text: 'go' });
    assert.equal(shots, 0, 'the screenshot never ran');
    const rows = toolCallRows('b_lw_batch');
    const shotRow = rows.find((r) => r.name === 'computer_screenshot');
    assert.ok(shotRow, 'the screenshot call has a row');
    assert.equal(shotRow.summary, LOGIN_WAIT_REFUSAL);
    assert.equal(shotRow.status, 'denied');
    const outputs = historyOf('b_lw_batch').flatMap((items: any[]) => items).filter((it: any) => it.type === 'function_call_output');
    assert.ok(outputs.some((o: any) => o.output === LOGIN_WAIT_REFUSAL), 'the refusal is in the history');
    assert.ok(!historyOf('b_lw_batch').some((items: any[]) => JSON.stringify(items).includes('Current screen.')), 'no screenshot output');
    assert.equal(openLoginWait('u_b_lw_batch'), true);
  } finally {
    computers.screenshot = savedShot;
  }
});

test('an open wait refuses gated tools on every bot of the user, even a parallel shell batch', async () => {
  seed('b_lw_gate_a', 'u_lw_gate');
  seed('b_lw_gate_b', 'u_lw_gate');
  insertWait('u_lw_gate', 'b_lw_gate_a', now());
  let bashCalls = 0;
  const savedBash = computers.bash;
  computers.bash = async () => {
    bashCalls++;
    return { exit_code: 0, output: 'hi', success: true };
  };
  try {
    // The other bot: a parallel batch of two shells runs neither.
    script([[call('shell', { command: 'echo one' }, 'c1'), call('shell', { command: 'echo two' }, 'c2')], [msg('x')]]);
    await enqueue('b_lw_gate_b', { type: 'user', text: 'go' });
    assert.equal(bashCalls, 0);
    for (const row of toolCallRows('b_lw_gate_b')) {
      assert.equal(row.summary, LOGIN_WAIT_REFUSAL);
      assert.equal(row.status, 'denied');
    }
    // The bot that asked for the login is refused too.
    script([[call('shell', { command: 'echo three' }, 'c3')], [msg('x')]]);
    await enqueue('b_lw_gate_a', { type: 'user', text: 'go' });
    assert.equal(bashCalls, 0);
    const outputs = historyOf('b_lw_gate_a').flatMap((items: any[]) => items).filter((it: any) => it.type === 'function_call_output');
    assert.ok(outputs.some((o: any) => o.output === LOGIN_WAIT_REFUSAL));
  } finally {
    computers.bash = savedBash;
  }
});

test("another user's bot is unaffected by an open wait", async () => {
  seed('b_lw_other_a', 'u_lw_other_a');
  seed('b_lw_other_b', 'u_lw_other_b');
  insertWait('u_lw_other_a', 'b_lw_other_a', now());
  seedComputer('u_lw_other_b', 'b_lw_other_b', 'screen-lw-other');
  const savedBash = computers.bash;
  const savedGetComputer = computers.getComputer;
  const savedGetScreen = computers.getScreen;
  computers.getComputer = async (id: string) => ({ id, name: id, status: 'running', resolution: '1280x800x24', asleep: null });
  computers.getScreen = async () => ({ id: 'screen-lw-other', display: ':1', width: 1280, height: 800, default: false });
  computers.bash = async () => ({ exit_code: 0, output: 'hello-world', success: true });
  try {
    script([[call('shell', { command: 'echo hi' }, 'c1')], [msg('x')]]);
    await enqueue('b_lw_other_b', { type: 'user', text: 'go' });
    const outputs = historyOf('b_lw_other_b').flatMap((items: any[]) => items).filter((it: any) => it.type === 'function_call_output');
    assert.ok(outputs.some((o: any) => typeof o.output === 'string' && o.output.includes('hello-world')), 'the real output is kept');
    assert.ok(!outputs.some((o: any) => o.output === LOGIN_WAIT_REFUSAL));
    assert.equal(openLoginWait('u_lw_other_b'), false);
  } finally {
    computers.bash = savedBash;
    computers.getComputer = savedGetComputer;
    computers.getScreen = savedGetScreen;
  }
});

test('a gated tool that opens a login wait while it runs reports the output as withheld', async () => {
  seed('b_lw_inflight');
  const saved = toolMap.get('shell')!.impl;
  toolMap.get('shell')!.impl = async () => {
    insertWait('u_b_lw_inflight', 'b_lw_inflight', now());
    return { output: 'REAL OUTPUT MARKER', summary: 'real' };
  };
  try {
    script([[call('shell', { command: 'echo x' }, 'c1')], [msg('x')]]);
    await enqueue('b_lw_inflight', { type: 'user', text: 'go' });
    const rows = toolCallRows('b_lw_inflight');
    assert.equal(rows[0].summary, 'Output withheld');
    assert.equal(rows[0].status, 'done');
    const hist = JSON.stringify(historyOf('b_lw_inflight'));
    assert.ok(hist.includes(LOGIN_WAIT_WITHHELD), 'the withheld text is in the history');
    assert.ok(!hist.includes(LOGIN_WAIT_REFUSAL), 'the call is not reported as not run');
    assert.ok(!hist.includes('REAL OUTPUT MARKER'), 'the real output never reaches the model or the row');
    // The ledger only ever stored the withheld text: a restart cannot copy the real output back into history.
    const gen = (db.prepare('SELECT generation FROM bots WHERE id=?').get('b_lw_inflight') as any).generation;
    const callRow = listRows('b_lw_inflight').find((r) => r.kind === 'tool-call')!;
    const ledger = db.prepare('SELECT state, result FROM action_ledger WHERE bot_id=? AND call_id=?').get('b_lw_inflight', `${gen}:${callRow.seq}:c1`) as any;
    assert.equal(ledger.state, 'done');
    assert.ok(String(ledger.result).includes(LOGIN_WAIT_WITHHELD), 'the ledger stores the withheld text');
    assert.ok(!String(ledger.result).includes('REAL OUTPUT MARKER'), 'the ledger never stores the real output');
    db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run(
      'b_lw_inflight',
      JSON.stringify({ calls: [{ call_id: 'c1', name: 'shell', arguments: '{"command":"echo x"}', rowSeq: callRow.seq }], outputs: [], approvalId: '', depth: 0, origin: 'user' }),
    );
    recoverFromRestart();
    const after = JSON.stringify(historyOf('b_lw_inflight'));
    assert.ok(!after.includes('REAL OUTPUT MARKER'), 'a restart replays only the withheld text');
    assert.ok(after.includes(LOGIN_WAIT_WITHHELD));
  } finally {
    toolMap.get('shell')!.impl = saved;
  }
});

test('a gated tool whose wait was already closed during the call still reports the output as withheld', async () => {
  seed('b_lw_inflight2');
  const saved = toolMap.get('shell')!.impl;
  toolMap.get('shell')!.impl = async () => {
    const w = insertWait('u_b_lw_inflight2', 'b_lw_inflight2', now());
    db.prepare("UPDATE login_waits SET status='done' WHERE id=?").run(w);
    return { output: 'REAL OUTPUT MARKER 2', summary: 'real' };
  };
  try {
    script([[call('shell', { command: 'echo x' }, 'c1')], [msg('x')]]);
    await enqueue('b_lw_inflight2', { type: 'user', text: 'go' });
    const rows = toolCallRows('b_lw_inflight2');
    assert.equal(rows[0].summary, 'Output withheld');
    const hist = JSON.stringify(historyOf('b_lw_inflight2'));
    assert.ok(!hist.includes('REAL OUTPUT MARKER 2'));
    assert.ok(hist.includes(LOGIN_WAIT_WITHHELD));
  } finally {
    toolMap.get('shell')!.impl = saved;
  }
});

test('a click that opens a wait mid-call leaves no handoff row with the host and no watcher', async () => {
  seed('b_lw_handoff');
  seedComputer('u_b_lw_handoff', 'b_lw_handoff', 'screen-lw-handoff');
  const savedAutopass = env.captchaAutopassSec;
  env.captchaAutopassSec = 0;
  const savedBash = computers.bash;
  computers.bash = async () => ({ exit_code: 0, success: true, output: JSON.stringify([{ id: '1', type: 'page', title: 'Just a moment...', url: 'https://shop.example.com/' }]) });
  const savedClick = toolMap.get('computer_click')!.impl;
  toolMap.get('computer_click')!.impl = async (_a, ctx) => {
    insertWait(ctx.userId, ctx.botId, now());
    return checkAfterAction(ctx, { output: 'Clicked.' }, async () => ({ output: 'fresh screenshot' }));
  };
  try {
    script([[call('computer_click', { x: 1, y: 1 }, 'c1')], [msg('x')]]);
    await enqueue('b_lw_handoff', { type: 'user', text: 'go' });
    const msgs = listRows('b_lw_handoff').filter((r) => r.kind === 'message');
    assert.ok(!msgs.some((r) => JSON.stringify(r.body).includes('shop.example.com')), 'no handoff row carries the host');
    assert.equal(captchaAwaiting('b_lw_handoff'), null, 'no watcher was started');
    const outputs = historyOf('b_lw_handoff').flatMap((items: any[]) => items).filter((it: any) => it.type === 'function_call_output');
    assert.ok(outputs.some((o: any) => o.output === LOGIN_WAIT_WITHHELD), 'the call output is the withheld text');
    assert.ok(!JSON.stringify(outputs).includes('fresh screenshot'), 'the retaken screenshot never reaches the model');
  } finally {
    toolMap.get('computer_click')!.impl = savedClick;
    computers.bash = savedBash;
    env.captchaAutopassSec = savedAutopass;
  }
});

const cloudflareBash = async () => ({ exit_code: 0, success: true, output: JSON.stringify([{ id: '1', type: 'page', title: 'Just a moment...', url: 'https://shop.example.com/' }]) });

test('a login wait that opens during the captcha retake leaves no handoff row and no watcher', async () => {
  seed('b_lw_retake');
  seedComputer('u_b_lw_retake', 'b_lw_retake', 'screen-lw-retake');
  const savedAutopass = env.captchaAutopassSec;
  env.captchaAutopassSec = 0;
  const savedBash = computers.bash;
  computers.bash = cloudflareBash;
  try {
    const ctx: ToolCtx = { userId: 'u_b_lw_retake', botId: 'b_lw_retake', enqueueBotMessage: () => {}, depth: 0, origin: 'user', callStartedAt: now() };
    const res = await checkAfterAction(ctx, { output: 'Clicked.' }, async () => {
      insertWait('u_b_lw_retake', 'b_lw_retake', now());
      return { output: 'fresh screenshot' };
    });
    assert.equal(res.endTurn, true);
    const msgs = listRows('b_lw_retake').filter((r) => r.kind === 'message');
    assert.ok(!msgs.some((r) => JSON.stringify(r.body).includes('shop.example.com')), 'no handoff row carries the host');
    assert.equal(captchaAwaiting('b_lw_retake'), null, 'no watcher was started');
  } finally {
    computers.bash = savedBash;
    env.captchaAutopassSec = savedAutopass;
    clearCaptchaWait('b_lw_retake');
  }
});

test('a login wait opened and already done inside the captcha retake also leaves no row and no watcher', async () => {
  seed('b_lw_retake2');
  seedComputer('u_b_lw_retake2', 'b_lw_retake2', 'screen-lw-retake2');
  const savedAutopass = env.captchaAutopassSec;
  env.captchaAutopassSec = 0;
  const savedBash = computers.bash;
  computers.bash = cloudflareBash;
  try {
    const ctx: ToolCtx = { userId: 'u_b_lw_retake2', botId: 'b_lw_retake2', enqueueBotMessage: () => {}, depth: 0, origin: 'user', callStartedAt: now() };
    const res = await checkAfterAction(ctx, { output: 'Clicked.' }, async () => {
      const w = insertWait('u_b_lw_retake2', 'b_lw_retake2', now());
      db.prepare("UPDATE login_waits SET status='done' WHERE id=?").run(w);
      return { output: 'fresh screenshot' };
    });
    assert.equal(res.endTurn, true);
    const msgs = listRows('b_lw_retake2').filter((r) => r.kind === 'message');
    assert.ok(!msgs.some((r) => JSON.stringify(r.body).includes('shop.example.com')), 'no handoff row carries the host');
    assert.equal(captchaAwaiting('b_lw_retake2'), null, 'no watcher was started');
  } finally {
    computers.bash = savedBash;
    env.captchaAutopassSec = savedAutopass;
    clearCaptchaWait('b_lw_retake2');
  }
});

test('the captcha watcher is dropped while the user has an open login wait', async () => {
  seed('b_lw_wdrop');
  seedComputer('u_b_lw_wdrop', 'b_lw_wdrop', 'screen-lw-wdrop');
  let probes = 0;
  const savedBash = computers.bash;
  computers.bash = async () => {
    probes++;
    return { exit_code: 0, success: true, output: JSON.stringify([{ id: '1', type: 'page', title: 'Home', url: 'https://example.com/' }]) };
  };
  try {
    const ctx: ToolCtx = { userId: 'u_b_lw_wdrop', botId: 'b_lw_wdrop', enqueueBotMessage: () => {}, depth: 0, origin: 'user' };
    await handOff(ctx, 'a Cloudflare check', { kind: 'Cloudflare check', url: 'https://shop.example.com/' });
    assert.ok(captchaAwaiting('b_lw_wdrop'), 'the watcher is waiting');
    probes = 0;
    insertWait('u_b_lw_wdrop', 'b_lw_wdrop', now());
    assert.equal(await captchaTick(ctx, 'shop.example.com'), false);
    assert.equal(probes, 0, 'the browser was not probed during the sign-in');
    assert.equal(captchaAwaiting('b_lw_wdrop'), null, 'the watcher was dropped');
  } finally {
    computers.bash = savedBash;
    clearCaptchaWait('b_lw_wdrop');
  }
});

test('done lifts the wait, closes the card and enqueues a self continuation', async () => {
  const cookie = seed('b_lw_done');
  const seen: { origin: string; input: any[] }[] = [];
  let n = 0;
  setModelCallForTests(async (ctx, _tools, _system, _signal, _nudge, prepared) => {
    seen.push({ origin: ctx.origin, input: prepared?.input ?? [] });
    n++;
    if (n === 1) return { output: [call('request_login', { site: 'x.com', reason: 'r' }, 'c1')] };
    return { output: [msg('ok')] };
  });
  // A self-initiated request: the wait stores origin self.
  await enqueue('b_lw_done', { type: 'system', text: 'sign in for me', origin: 'self' });
  assert.equal(openLoginWait('u_b_lw_done'), true);
  const waitId = (db.prepare('SELECT id FROM login_waits WHERE bot_id=?').get('b_lw_done') as any).id;
  const res = await app.request(`/api/login-waits/${waitId}/done`, { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  await settled('b_lw_done');
  assert.equal(waitStatus(waitId), 'done');
  assert.equal(openLoginWait('u_b_lw_done'), false);
  const card = listRows('b_lw_done').find((r) => r.kind === 'card')!;
  assert.equal((card.body as any).status, 'done');
  assert.equal(seen.length, 2, 'the continuation ran as a new turn');
  assert.equal(seen[1].origin, 'self');
  assert.ok(JSON.stringify(seen[1].input).includes(LOGIN_DONE_TEXT), 'the continuation text reaches the model');
});

test('cancel closes the card and enqueues the cancel continuation', async () => {
  const cookie = seed('b_lw_cancel');
  const seen: { origin: string; input: any[] }[] = [];
  let n = 0;
  setModelCallForTests(async (ctx, _tools, _system, _signal, _nudge, prepared) => {
    seen.push({ origin: ctx.origin, input: prepared?.input ?? [] });
    n++;
    if (n === 1) return { output: [call('request_login', { site: 'x.com', reason: 'r' }, 'c1')] };
    return { output: [msg('ok')] };
  });
  await enqueue('b_lw_cancel', { type: 'user', text: 'sign in for me' });
  const waitId = (db.prepare('SELECT id FROM login_waits WHERE bot_id=?').get('b_lw_cancel') as any).id;
  const res = await app.request(`/api/login-waits/${waitId}/cancel`, { method: 'POST', headers: { cookie } });
  assert.equal(res.status, 200);
  await settled('b_lw_cancel');
  assert.equal(waitStatus(waitId), 'cancelled');
  assert.equal(openLoginWait('u_b_lw_cancel'), false);
  const card = listRows('b_lw_cancel').find((r) => r.kind === 'card')!;
  assert.equal((card.body as any).status, 'cancelled');
  assert.equal(seen.length, 2);
  assert.equal(seen[1].origin, 'user');
  assert.ok(JSON.stringify(seen[1].input).includes(LOGIN_CANCEL_TEXT));
});

test('the login-wait routes check ownership and state', async () => {
  seed('b_lw_route_a', 'u_lw_route_a');
  seed('b_lw_route_b', 'u_lw_route_b');
  const waitId = insertWait('u_lw_route_a', 'b_lw_route_a', now());
  setModelCallForTests(async () => ({ output: [msg('ok')] }));
  // No session: 401. A foreign user: 404. An unknown id: 404.
  assert.equal((await app.request(`/api/login-waits/${waitId}/done`, { method: 'POST' })).status, 401);
  assert.equal((await app.request(`/api/login-waits/${waitId}/done`, { method: 'POST', headers: { cookie: 'taskbot_session=tok_u_lw_route_b' } })).status, 404);
  assert.equal((await app.request('/api/login-waits/lw_nope/done', { method: 'POST', headers: { cookie: 'taskbot_session=tok_u_lw_route_a' } })).status, 404);
  // Done, then done again and cancel: 409 both times. With no card row the status still changes.
  assert.equal((await app.request(`/api/login-waits/${waitId}/done`, { method: 'POST', headers: { cookie: 'taskbot_session=tok_u_lw_route_a' } })).status, 200);
  await settled('b_lw_route_a');
  assert.equal(waitStatus(waitId), 'done');
  assert.equal((await app.request(`/api/login-waits/${waitId}/done`, { method: 'POST', headers: { cookie: 'taskbot_session=tok_u_lw_route_a' } })).status, 409);
  assert.equal((await app.request(`/api/login-waits/${waitId}/cancel`, { method: 'POST', headers: { cookie: 'taskbot_session=tok_u_lw_route_a' } })).status, 409);
});

test('waits older than 30 minutes are cancelled by the expiry tick', async () => {
  seed('b_lw_expire');
  const staleId = insertWait('u_b_lw_expire', 'b_lw_expire', now() - 31 * 60 * 1000);
  const freshId = insertWait('u_b_lw_expire', 'b_lw_expire', now() - 29 * 60 * 1000);
  const seen: string[] = [];
  setModelCallForTests(async (_ctx, _tools, _system, _signal, _nudge, prepared) => {
    seen.push(JSON.stringify(prepared?.input ?? []));
    return { output: [msg('ok')] };
  });
  expireLoginWaits(now());
  await settled('b_lw_expire');
  assert.equal(waitStatus(staleId), 'cancelled');
  assert.equal(waitStatus(freshId), 'open');
  assert.ok(seen.some((s) => s.includes(LOGIN_CANCEL_TEXT)), 'the cancel continuation was enqueued');
});

test('a model-initiated removal cannot end an open wait, while the user route still cancels it', async () => {
  const cookie = seed('b_lw_del_p', 'u_lw_del');
  seed('b_lw_del_s', 'u_lw_del');
  db.prepare('UPDATE bots SET parent_bot_id=?, hidden=1 WHERE id=?').run('b_lw_del_p', 'b_lw_del_s');
  const wS = insertWait('u_lw_del', 'b_lw_del_s', now());
  // deleteSubagent refuses while the wait is open, and the wait stays open.
  const refused = deleteSubagent('b_lw_del_p', 'b_lw_del_s');
  assert.equal(refused.ok, false);
  assert.equal(waitStatus(wS), 'open');
  assert.ok(db.prepare('SELECT 1 FROM bots WHERE id=?').get('b_lw_del_s'), 'the subagent is still there');
  // The stop_subagent tool reports the refusal instead of stopping the subagent.
  script([[call('stop_subagent', { subagent_id: 'b_lw_del_s' }, 'c1')], [msg('x')]]);
  await enqueue('b_lw_del_p', { type: 'user', text: 'stop the helper' });
  assert.ok(db.prepare('SELECT 1 FROM bots WHERE id=?').get('b_lw_del_s'), 'stop_subagent kept the subagent');
  assert.equal(waitStatus(wS), 'open');
  const outputs = historyOf('b_lw_del_p').flatMap((items: any[]) => items).filter((it: any) => it.type === 'function_call_output');
  assert.ok(outputs.some((o: any) => String(o.output).includes('signing in')), 'the tool reports the refusal');
  // The user's own route keeps cancelling the wait.
  const res = await botApp.request('/api/bots/b_lw_del_s', { method: 'DELETE', headers: { cookie } });
  assert.equal(res.status, 200);
  assert.equal(waitStatus(wS), 'cancelled');
  assert.ok(!db.prepare('SELECT 1 FROM bots WHERE id=?').get('b_lw_del_s'));
});

test('spawn_subagent eviction skips the subagent that holds the open wait', async () => {
  seed('b_lw_ev_p', 'u_lw_ev');
  for (const id of ['b_lw_ev_s', 'b_lw_ev_t', 'b_lw_ev_u', 'b_lw_ev_v']) seed(id, 'u_lw_ev');
  db.prepare("UPDATE bots SET parent_bot_id='b_lw_ev_p', hidden=1 WHERE id IN ('b_lw_ev_s','b_lw_ev_t','b_lw_ev_u','b_lw_ev_v')").run();
  const wS = insertWait('u_lw_ev', 'b_lw_ev_s', now());
  let n = 0;
  setModelCallForTests(async (ctx) => {
    if (ctx.botId === 'b_lw_ev_p' && n++ === 0) return { output: [call('spawn_subagent', { goal: 'more work' }, 'c1')] };
    return { output: [msg('done')] };
  });
  await enqueue('b_lw_ev_p', { type: 'user', text: 'spawn another helper' });
  await settleAll();
  assert.ok(db.prepare('SELECT 1 FROM bots WHERE id=?').get('b_lw_ev_s'), 'the subagent with the open wait survived eviction');
  assert.equal(waitStatus(wS), 'open');
  assert.ok(!db.prepare('SELECT 1 FROM bots WHERE id=?').get('b_lw_ev_t'), 'an idle subagent was evicted to make room');
  const children = (db.prepare("SELECT id FROM bots WHERE parent_bot_id='b_lw_ev_p' AND hidden=1").all() as any[]).length;
  assert.equal(children, 4, 'the cap is still respected');
});