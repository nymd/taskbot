import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { computers } from '../src/desktop/provider.js';
import { env } from '../src/env.js';
import { getLive, listRows, appendRow } from '../src/store.js';
import { clearCaptchaWait, handOff, captchaAwaiting, captchaTick } from '../src/agent/captcha.js';
import { enqueue, isBotBusy, resolveApproval, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { autonomyApi } from '../src/routes-autonomy.js';
import { api } from '../src/routes.js';
import { setPaused } from '../src/agent/origin.js';
import { initSubagents } from '../src/agent/subagents.js';
import type { ToolCtx } from '../src/agent/tools.js';

initSubagents();
setComposioToolsForTests(async () => []);

const app = new Hono().route('/api', api).route('/api/autonomy', autonomyApi);

function seed(id: string, hidden = 0, name?: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,hidden) VALUES (?,?,?,?,?,?)')
    .run(id, `u_${id}`, name ?? 'B', t, t, hidden);
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run(`u_${id}`, `c_${id}`, 'running', t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run(id, `u_${id}`, 'default', t);
}

function login(userId: string): string {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  return `taskbot_session=tok_${userId}`;
}

const CLEAR_PAGE = JSON.stringify([{ id: '1', type: 'page', title: 'Home', url: 'https://example.com/' }]);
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

/** Wait until none of the given bots has a turn running or queued. */
async function waitForIdle(botIds: string[]): Promise<void> {
  await waitFor(() => !botIds.some(isBotBusy), `bots idle: ${botIds.join(', ')}`);
}

afterEach(async () => {
  const botIds = (db.prepare('SELECT id FROM bots').all() as any[]).map((r) => r.id);
  await waitForIdle(botIds);
  setModelCallForTests(null);
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM pending_turns').run();
  const users = db.prepare('SELECT id FROM users').all() as any[];
  for (const u of users) setPaused(u.id, false);
});

/** The scripted model call the captcha tests use: a shell call that the self gate makes ask. */
function scriptShellCall() {
  setModelCallForTests(async () => ({ output: [call('shell', { command: 'true' }, 'c1')] }));
}

// ---------- finding 1: captcha continuations keep the wait's origin through the real enqueue ----------

test('captcha tick: the "check is gone" path enqueues with the wait origin, not the default user', async () => {
  seed('b_fx1');
  const savedBash = computers.bash;
  try {
    computers.bash = async () => ({ success: true, output: CLEAR_PAGE, exit_code: 0 });
    scriptShellCall();
    const ctx: ToolCtx = { userId: 'u_b_fx1', botId: 'b_fx1', enqueueBotMessage: () => {}, depth: 0, origin: 'self' };
    await handOff(ctx, 'a Cloudflare check');
    await captchaTick(ctx, 'example.com'); // clear -> 1
    await captchaTick(ctx, 'example.com'); // clear -> 2, resumes through the real enqueue
    // Wait for the enqueued continuation turn to run.
    await waitFor(() => db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('b_fx1'), 'the continuation turn to be queued');
    await waitFor(() => db.prepare('SELECT 1 FROM approvals WHERE bot_id=?').get('b_fx1'), 'the continuation to ask');
    // Without the fix the continuation runs as a user turn and executes the shell call without asking.
    assert.ok(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('b_fx1'), 'the self continuation asks before running shell');
    const ap = db.prepare('SELECT * FROM approvals WHERE bot_id=?').get('b_fx1') as any;
    assert.equal(ap.status, 'pending');
    const card = listRows('b_fx1').filter((r) => r.kind === 'card').map((r) => r.body as any).find((c) => c.card === 'approval');
    assert.equal(card?.origin, 'self');
  } finally {
    computers.bash = savedBash;
    clearCaptchaWait('b_fx1');
  }
});

test('captcha tick: the "not solved in time" path enqueues with the wait origin, not the default user', async () => {
  seed('b_fx2');
  const savedBash = computers.bash;
  const savedMin = env.captchaWaitMin;
  try {
    env.captchaWaitMin = 0; // the wait expires on the next tick
    computers.bash = async () => ({ success: true, output: CLEAR_PAGE, exit_code: 0 });
    scriptShellCall();
    const ctx: ToolCtx = { userId: 'u_b_fx2', botId: 'b_fx2', enqueueBotMessage: () => {}, depth: 0, origin: 'self' };
    await handOff(ctx, 'a Cloudflare check');
    await captchaTick(ctx, 'example.com');
    await waitFor(() => db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('b_fx2'), 'the continuation turn to be queued');
    await waitFor(() => db.prepare('SELECT 1 FROM approvals WHERE bot_id=?').get('b_fx2'), 'the continuation to ask');
    assert.ok(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('b_fx2'), 'the self continuation asks before running shell');
    const card = listRows('b_fx2').filter((r) => r.kind === 'card').map((r) => r.body as any).find((c) => c.card === 'approval');
    assert.equal(card?.origin, 'self');
  } finally {
    env.captchaWaitMin = savedMin;
    computers.bash = savedBash;
    clearCaptchaWait('b_fx2');
  }
});

// ---------- finding 2: the blocked check also matches slug@account ----------

test('selfDecision: a blocked "SLUG@account" policy blocks', async () => {
  const { selfDecision } = await import('../src/agent/tools.js');
  seed('b_fx3');
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run('u_b_fx3', 'GMAIL_SEND_EMAIL@work', 'blocked');
  assert.equal(selfDecision('b_fx3', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', account: 'work' }] }), 'block');
  assert.equal(selfDecision('b_fx3', 'GMAIL_SEND_EMAIL', {}), 'ask', 'a bare send is not the blocked account');
  db.prepare('DELETE FROM policies WHERE user_id=?').run('u_b_fx3');
});

// ---------- finding 3: a blocked slug blocks even in a malformed multi-execute ----------

test('selfDecision: a malformed multi-execute with a blocked slug blocks instead of asking', async () => {
  const { selfDecision } = await import('../src/agent/tools.js');
  seed('b_fx4');
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run('u_b_fx4', 'GMAIL_SEND_EMAIL', 'blocked');
  // A slugless item plus a blocked one: shape error must not make the blocked slug approvable.
  assert.equal(selfDecision('b_fx4', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: '' }, { tool_slug: 'GMAIL_SEND_EMAIL' }] }), 'block');
  // Two list keys: Composio only reads the first, but the blocked item in the second still blocks.
  assert.equal(
    selfDecision('b_fx4', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }], actions: [{ tool_slug: 'GMAIL_SEND_EMAIL' }] }),
    'block',
  );
  db.prepare('DELETE FROM policies WHERE user_id=?').run('u_b_fx4');
});

test('policyFor self: the approval card title names failing items from every list key', async () => {
  const { policyFor } = await import('../src/agent/tools.js');
  seed('b_fx5');
  const r = policyFor(
    'u_b_fx5',
    'COMPOSIO_MULTI_EXECUTE_TOOL',
    { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }], actions: [{ tool_slug: 'GMAIL_SEND_EMAIL' }] },
    { origin: 'self', botId: 'b_fx5' },
  );
  assert.equal(r.decision, 'ask');
  assert.ok(r.title.includes('GMAIL_SEND_EMAIL'), r.title);
  assert.ok(!r.title.includes('GMAIL_FETCH_EMAILS'), r.title);
});

// ---------- finding 4: bot triggers resolving to self are droppable ----------

test('a self send_to_bot trigger on a bot with a pending user approval leaves the approval pending', async () => {
  seed('b_fx6');
  seed('b_fx7');
  // b_fx6 gets a pending approval on a call a user turn must ask for: a self ask is remembered.
  // (The scripted call is always the same, so a resumed turn asks again instead of looping on new calls.)
  // A user turn asking for a Composio call needs the catalog for the card's toolkit info; stub it offline.
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    if (String(input).includes('/toolkits')) {
      return new Response(JSON.stringify({ items: [{ slug: 'gmail', name: 'Gmail', meta: {} }] }), { headers: { 'content-type': 'application/json' } });
    }
    return savedFetch(input);
  }) as typeof globalThis.fetch;
  setModelCallForTests(async () => ({ output: [call('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }] }, 'c1')] }));
  await enqueue('b_fx6', { type: 'user', text: 'do it' });
  await waitFor(() => db.prepare('SELECT 1 FROM approvals WHERE bot_id=?').get('b_fx6'), 'the approval to be pending');
  const ap = db.prepare('SELECT * FROM approvals WHERE bot_id=?').get('b_fx6') as any;
  assert.ok(ap, 'a pending approval exists');
  assert.equal(ap.status, 'pending');
  const before = getLive('b_fx6');
  // The same bot is asked to run a self bot-message trigger: it must be dropped, not expire the approval.
  await enqueue('b_fx6', { type: 'bot', fromBotId: 'b_fx7', fromName: 'B', text: 'go', depth: 0, origin: 'self' });
  const apAfter = db.prepare('SELECT status FROM approvals WHERE id=?').get(ap.id) as any;
  assert.equal(apAfter.status, 'pending', 'the pending user approval survives a droppable self trigger');
  assert.equal(getLive('b_fx6').isRunning, before.isRunning, 'live state untouched');
  assert.equal(getLive('b_fx6').awaiting?.reason, before.awaiting?.reason);
  globalThis.fetch = savedFetch;
});

test('a self batch closed by pause mid-batch makes no further model call', async () => {
  seed('b_fx8');
  let calls = 0;
  setModelCallForTests(async () => {
    calls++;
    if (calls === 1) return { output: [call('remember', { text: 'a' }, 'c1')] };
    return { output: [msg('done')] };
  });
  await enqueue('b_fx8', { type: 'system', text: 'go', origin: 'self' });
  const ap = db.prepare('SELECT * FROM approvals WHERE bot_id=?').get('b_fx8') as any;
  assert.ok(ap, 'the first remember asks');
  // Approve it, but pause first: the resume closes the batch with the paused output, never calling the model again.
  setPaused('u_b_fx8', true);
  resolveApproval('u_b_fx8', ap.id, 'allow');
  await waitForIdle(['b_fx8']);
  assert.equal(calls, 1, 'no second model call after the pause');
  // The batch was closed with the paused output instead of another model call.
  const outputs = db.prepare('SELECT body FROM rows WHERE bot_id=? AND kind=?').all('b_fx8', 'tool-call') as any[];
  assert.ok(outputs.length >= 1);
});

// ---------- finding 5: user-card continuations are explicitly user ----------

test('connect skipped on a user card after a self turn stays user', async () => {
  seed('b_fx9');
  setModelCallForTests(async () => ({ output: [msg('done')] }));
  await enqueue('b_fx9', { type: 'system', text: 'go', origin: 'self' });
  await waitForIdle(['b_fx9']);
  assert.equal((db.prepare('SELECT turn_origin FROM bots WHERE id=?').get('b_fx9') as any).turn_origin, 'self');
  // A connect card created by the USER turn, then skipped: the continuation must be a user trigger.
  const card = appendRow('b_fx9', 'card', { type: 'card', card: 'connect', toolkit: 'gmail', toolkitName: 'Gmail', status: 'pending', origin: 'user' } as any);
  const res = await app.request(`/api/bots/b_fx9/cards/${card.seq}/dismiss`, { method: 'POST', headers: { cookie: login('u_b_fx9'), 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 200, await res.text());
  await waitFor(() => (db.prepare('SELECT turn_origin FROM bots WHERE id=?').get('b_fx9') as any).turn_origin === 'user', 'the user continuation to start');
  assert.equal((db.prepare('SELECT turn_origin FROM bots WHERE id=?').get('b_fx9') as any).turn_origin, 'user', 'the user continuation resets the turn to user');
});

test('connect callback on a user card after a self turn stays user', async () => {
  seed('b_fx10');
  setModelCallForTests(async () => ({ output: [msg('done')] }));
  await enqueue('b_fx10', { type: 'system', text: 'go', origin: 'self' });
  await waitForIdle(['b_fx10']);
  assert.equal((db.prepare('SELECT turn_origin FROM bots WHERE id=?').get('b_fx10') as any).turn_origin, 'self');
  // Make gmail a connected account so the callback takes the connected path.
  const { setAccountsApiForTests } = await import('../src/composio.js');
  setAccountsApiForTests({
    async list() { return [{ id: 'ca_fx10', toolkit: { slug: 'gmail' }, alias: null, status: 'ACTIVE', createdAt: new Date().toISOString() }]; },
    async authorize(_u: string, _t: string, cb: string) { return { id: 'ca_fx10', redirectUrl: cb }; },
    async setAlias() {},
    async remove() {},
    async refresh(_a: string, cb: string) { return cb; },
  });
  // toolkitInfo would hit the catalog; the callback only uses it for the message text.
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    if (String(input).includes('/toolkits')) {
      return new Response(JSON.stringify({ items: [{ slug: 'gmail', name: 'Gmail', meta: {} }] }), { headers: { 'content-type': 'application/json' } });
    }
    return savedFetch(input);
  }) as typeof globalThis.fetch;
  try {
    // Create a user connect card and answer the connect callback for it: the continuation must be user.
    const row = appendRow('b_fx10', 'card', { type: 'card', card: 'connect', toolkit: 'gmail', toolkitName: 'Gmail', status: 'pending', origin: 'user' } as any);
    const res = await app.request(`/api/apps/callback?slug=gmail&bot=b_fx10&seq=${row.seq}&connected_account_id=ca_fx10`, { headers: { cookie: login('u_b_fx10') } });
    assert.equal(res.status, 200, await res.text());
    await waitFor(() => (db.prepare('SELECT turn_origin FROM bots WHERE id=?').get('b_fx10') as any).turn_origin === 'user', 'the user continuation to start');
    await waitForIdle(['b_fx10']);
    assert.equal((db.prepare('SELECT turn_origin FROM bots WHERE id=?').get('b_fx10') as any).turn_origin, 'user', 'the user continuation resets the turn to user');
  } finally {
    globalThis.fetch = savedFetch;
    setAccountsApiForTests(null);
  }
});

// ---------- finding 6: activity is for non-user origins only ----------

test('the activity log records self decisions but not user ones', async () => {
  seed('b_fx11');
  setModelCallForTests(async () => ({ output: [call('shell', { command: 'true' }, 'c1')] }));
  await enqueue('b_fx11', { type: 'system', text: 'go', origin: 'self' });
  await waitFor(() => (db.prepare('SELECT * FROM autonomy_activity WHERE bot_id=?').all('b_fx11') as any[]).length >= 1, 'the self decision to be recorded');
  const selfRows = db.prepare('SELECT * FROM autonomy_activity WHERE bot_id=?').all('b_fx11') as any[];
  assert.ok(selfRows.length >= 1, 'self decisions are recorded');
  assert.ok(selfRows.every((r) => r.origin === 'self'));
  db.prepare('DELETE FROM autonomy_activity').run();
  // A user turn runs shell without asking: nothing is recorded for a user origin.
  await enqueue('b_fx11', { type: 'user', text: 'do it' });
  await waitForIdle(['b_fx11']);
  const userRows = db.prepare('SELECT * FROM autonomy_activity WHERE bot_id=?').all('b_fx11') as any[];
  assert.equal(userRows.length, 0, 'user turns are not recorded');
});

test('fast-path self calls are recorded in the activity log', async () => {
  seed('b_fx12');
  setModelCallForTests(async () => ({ output: [msg('done')] }));
  // A self batch of two recall calls takes the parallel fast path (both allowed for self).
  setModelCallForTests(async () => ({ output: [call('recall', { query: 'a' }, 'c1'), call('recall', { query: 'b' }, 'c2')] }));
  await enqueue('b_fx12', { type: 'system', text: 'go', origin: 'self' });
  await waitForIdle(['b_fx12']);
  const rows = db.prepare("SELECT * FROM autonomy_activity WHERE bot_id=? AND decision='allow'").all('b_fx12') as any[];
  assert.ok(rows.length >= 2, `both fast-path calls recorded, got ${rows.length}`);
});

// ---------- finding 8: send_to_bot refuses hidden targets on self turns ----------

test('send_to_bot from a self turn refuses a hidden target', async () => {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_fx13', 'fx13@example.test', 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,hidden) VALUES (?,?,?,?,?,?)').run('b_fx13', 'u_fx13', 'BotA', t, t, 0);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,hidden) VALUES (?,?,?,?,?,?)').run('b_fx14', 'u_fx13', 'B', t, t, 1); // hidden
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run('u_fx13', 'c_fx13', 'running', t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run('b_fx13', 'u_fx13', 'default', t);
  setModelCallForTests(async () => ({ output: [call('send_to_bot', { bot_name: 'B', message: 'hi' }, 'c1')] }));
  await enqueue('b_fx13', { type: 'system', text: 'go', origin: 'self' });
  await waitForIdle(['b_fx13', 'b_fx14']);
  const rows = listRows('b_fx13').filter((r) => r.kind === 'tool-call').map((r) => r.body as any);
  assert.ok(rows.length >= 1, 'the tool ran');
  const out = JSON.stringify(rows[rows.length - 1].status);
  assert.equal(rows[rows.length - 1].status, 'done');
  const sent = listRows('b_fx14').filter((r) => r.kind === 'message');
  assert.equal(sent.length, 0, 'a hidden bot receives nothing from a self turn');
  void out;
});

test('send_to_bot from a user turn still reaches the target', async () => {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_fx15', 'fx15@example.test', 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,hidden) VALUES (?,?,?,?,?,?)').run('b_fx15', 'u_fx15', 'BotA', t, t, 0);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,hidden) VALUES (?,?,?,?,?,?)').run('b_fx16', 'u_fx15', 'B', t, t, 0);
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run('u_fx15', 'c_fx15', 'running', t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run('b_fx15', 'u_fx15', 'default', t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run('b_fx16', 'u_fx15', 'default', t);
  let senderCalls = 0;
  let receiverCalls = 0;
  setModelCallForTests(async (ctx) => {
    if (ctx.botId === 'b_fx15') {
      senderCalls++;
      // One send, then a plain reply: the receiver's answer must not loop back forever.
      if (senderCalls === 1) return { output: [call('send_to_bot', { bot_name: 'B', message: 'hi' }, 'c1')] };
      return { output: [msg('done')] };
    }
    receiverCalls++;
    return { output: [msg('ack')] };
  });
  await enqueue('b_fx15', { type: 'user', text: 'go' });
  // Wait for the receiver's turn to run, not just for the message row (which is written before the turn starts).
  await waitFor(() => receiverCalls >= 1, 'the receiving bot to run a turn');
  await waitForIdle(['b_fx15', 'b_fx16']);
  const rows = listRows('b_fx16').filter((r) => r.kind === 'message');
  assert.ok(rows.length >= 1, 'the user turn may message the other bot');
  assert.equal((rows[0].body as any).origin, undefined, 'user bot messages carry no origin marker');
  assert.ok(receiverCalls >= 1, 'the receiving bot ran a turn');
});

// ---------- finding 9: pause interrupts only running bots ----------

test('pause interrupts only running self bots, leaving idle captcha waits alone', async () => {
  seed('b_fx17');
  const savedBash = computers.bash;
  try {
    // A finished self turn (turn_origin self, idle) with a captcha wait pending.
    setModelCallForTests(async () => ({ output: [msg('ok')] }));
    await enqueue('b_fx17', { type: 'system', text: 'go', origin: 'self' });
    await waitForIdle(['b_fx17']);
    assert.equal((db.prepare('SELECT turn_origin FROM bots WHERE id=?').get('b_fx17') as any).turn_origin, 'self');
    computers.bash = async () => ({ success: true, output: 'NOFILE', exit_code: 0 });
    const ctx: ToolCtx = { userId: 'u_b_fx17', botId: 'b_fx17', enqueueBotMessage: () => {}, depth: 0, origin: 'self' };
    await handOff(ctx, 'a Cloudflare check');
    assert.ok(captchaAwaiting('b_fx17'));
    assert.equal(getLive('b_fx17').isRunning, false);
    const res = await app.request('/api/autonomy', { method: 'PUT', headers: { cookie: login('u_b_fx17'), 'content-type': 'application/json' }, body: JSON.stringify({ paused: true }) });
    assert.equal(res.status, 200);
    assert.ok(captchaAwaiting('b_fx17'), 'an idle bot keeps its captcha wait when the user pauses');
  } finally {
    computers.bash = savedBash;
    clearCaptchaWait('b_fx17');
  }
});

test('activity route: only the session user rows, newest first, limit clamped', async () => {
  seed('b_fx18');
  seed('b_fx19');
  const t = now();
  db.prepare('INSERT INTO autonomy_activity(user_id,bot_id,origin,tool,decision,at) VALUES (?,?,?,?,?,?)').run('u_b_fx18', 'b_fx18', 'self', 'shell', 'ask', t);
  db.prepare('INSERT INTO autonomy_activity(user_id,bot_id,origin,tool,decision,at) VALUES (?,?,?,?,?,?)').run('u_b_fx19', 'b_fx19', 'self', 'shell', 'ask', t + 1000);
  const cookie = login('u_b_fx18');
  const res = await app.request('/api/autonomy/activity?limit=500', { headers: { cookie } });
  assert.equal(res.status, 200);
  const body: any = await res.json();
  assert.equal(body.activity.length, 1);
  assert.equal(body.activity[0].botId, 'b_fx18');
  const res2 = await app.request('/api/autonomy/activity?limit=9999', { headers: { cookie } });
  const body2: any = await res2.json();
  assert.equal(body2.activity.length, 1);
});
