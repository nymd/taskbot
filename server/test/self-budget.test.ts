import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { enqueue, enqueueBotMessage, enqueueSelfTurn, isBotBusy, resolveApproval, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { admitSelfTurn, getPerDay, setPerDay, usedToday } from '../src/self-budget.js';
import { selfBudgetApi } from '../src/self-budget.js';
import { listRows } from '../src/store.js';
import { initSubagents } from '../src/agent/subagents.js';
import { runScan } from '../src/scanner.js';
import { setAccountsApiForTests, type AccountsApi } from '../src/composio.js';

initSubagents();

function seed(id: string, userId?: string) {
  const t = now();
  const uid = userId ?? `u_${id}`;
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(uid, `${uid}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run(id, uid, 'B', t, t);
}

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

/** Wait until the bots' serial queues are drained (no turn running or queued for them). */
async function waitForIdle(botIds: string[]): Promise<void> {
  await waitFor(() => !botIds.some(isBotBusy), `bots idle: ${botIds.join(', ')}`);
}

/** Run a scripted turn: the model replies with `steps` outputs in order (last step repeats). */
function script(steps: any[][]) {
  let i = 0;
  setModelCallForTests(async () => {
    const out = steps[Math.min(i, steps.length - 1)];
    i++;
    return { output: out };
  });
}

afterEach(async () => {
  setModelCallForTests(null);
  setComposioToolsForTests(null);
  setAccountsApiForTests(null);
  db.prepare('DELETE FROM self_turn_log').run();
  db.prepare('DELETE FROM self_budget_settings').run();
});

test('getPerDay defaults to 100 and setPerDay validates', () => {
  seed('b_sb1');
  assert.equal(getPerDay('u_b_sb1'), 100);
  setPerDay('u_b_sb1', 0);
  assert.equal(getPerDay('u_b_sb1'), 0);
  setPerDay('u_b_sb1', 10000);
  assert.equal(getPerDay('u_b_sb1'), 10000);
  assert.throws(() => setPerDay('u_b_sb1', -1));
  assert.throws(() => setPerDay('u_b_sb1', 10001));
  assert.throws(() => setPerDay('u_b_sb1', 1.5));
  assert.throws(() => setPerDay('u_b_sb1', '5' as any));
});

test('with perDay 2 the third self turn is refused and makes no model call; perDay 3 admits it', async () => {
  seed('b_sb2');
  let calls = 0;
  setModelCallForTests(async () => { calls++; return { output: [msg('ok')] }; });
  setComposioToolsForTests(async () => []);
  setPerDay('u_b_sb2', 2);

  assert.equal(enqueueSelfTurn('b_sb2', 'one'), true);
  assert.equal(enqueueSelfTurn('b_sb2', 'while busy'), false, 'a busy bot refuses without spending a slot');
  await waitForIdle(['b_sb2']);
  assert.equal(calls, 1);

  assert.equal(enqueueSelfTurn('b_sb2', 'two'), true);
  await waitForIdle(['b_sb2']);
  assert.equal(calls, 2);

  assert.equal(enqueueSelfTurn('b_sb2', 'three'), false, 'the cap is spent');
  await waitForIdle(['b_sb2']);
  assert.equal(calls, 2, 'the refused turn made no model call');
  assert.equal(usedToday('u_b_sb2'), 2);

  // The same third call succeeds with perDay 3.
  setPerDay('u_b_sb2', 3);
  assert.equal(enqueueSelfTurn('b_sb2', 'three'), true);
  await waitForIdle(['b_sb2']);
  assert.equal(calls, 3);
});

test('a self turn calling send_to_bot with the budget exhausted does not start a turn on the other bot', async () => {
  seed('b_sb3a', 'u_b_sb3');
  seed('b_sb3b', 'u_b_sb3');
  db.prepare('UPDATE bots SET name=? WHERE id=?').run('BotB', 'b_sb3b');
  setComposioToolsForTests(async () => []);
  setPerDay('u_b_sb3', 1);
  let bCalls = 0;
  let aDone = false;
  setModelCallForTests(async (ctx) => {
    if (ctx.botId === 'b_sb3a') {
      if (aDone) return { output: [msg('done')] };
      aDone = true;
      return { output: [call('send_to_bot', { bot_name: 'BotB', message: 'hello' }, 'c1')] };
    }
    bCalls++;
    return { output: [msg('ack')] };
  });

  // The only slot goes to the first self turn; its send_to_bot is then over the cap.
  assert.equal(enqueueSelfTurn('b_sb3a', 'go'), true);
  await waitForIdle(['b_sb3a', 'b_sb3b']);
  assert.equal(bCalls, 0, 'the refused bot message never ran a turn');
  assert.equal(listRows('b_sb3b').filter((r) => r.kind === 'message').length, 0, 'no message row was appended');
  const toolCalls = listRows('b_sb3a').filter((r) => r.kind === 'tool-call');
  assert.equal(toolCalls.length, 1);
  assert.equal((toolCalls[0].body as any).status, 'done', 'the tool output is unchanged on refusal');
});

test('an approved self batch resumes with the budget exhausted', async () => {
  seed('b_sb4');
  setComposioToolsForTests(async () => []);
  setPerDay('u_b_sb4', 1);
  script([[call('remember', { text: 'x' }, 'c1')], [msg('done')]]);

  // The single slot starts the turn, which parks on an approval for `remember`.
  assert.equal(enqueueSelfTurn('b_sb4', 'go'), true);
  await waitFor(() => !!db.prepare('SELECT 1 FROM approvals WHERE bot_id=?').get('b_sb4'), 'the turn to ask');
  assert.equal(usedToday('u_b_sb4'), 1);

  const ap = db.prepare('SELECT * FROM approvals WHERE bot_id=?').get('b_sb4') as any;
  resolveApproval('u_b_sb4', ap.id, 'allow');
  await waitFor(() => listRows('b_sb4').filter((r) => r.kind === 'tool-call').every((r) => (r.body as any).status === 'done'), 'the resumed batch to run');
  await waitForIdle(['b_sb4']);
  assert.equal(usedToday('u_b_sb4'), 1, 'resume is not counted');
});

test('a self message sent while a resume is queued is counted, not skipped', async () => {
  seed('b_sb12a', 'u_b_sb12');
  seed('b_sb12b', 'u_b_sb12');
  setComposioToolsForTests(async () => []);
  setPerDay('u_b_sb12', 1);
  let calls = 0;
  setModelCallForTests(async (ctx) => {
    calls++;
    if (ctx.botId === 'b_sb12b' && calls === 1) return { output: [call('remember', { text: 'x' }, 'c1')] };
    return { output: [msg('done')] };
  });

  // The single slot starts the turn, which parks on an approval for `remember`.
  assert.equal(enqueueSelfTurn('b_sb12b', 'go'), true);
  await waitFor(() => !!db.prepare('SELECT 1 FROM approvals WHERE bot_id=?').get('b_sb12b'), 'the turn to ask');
  setPerDay('u_b_sb12', 0);
  const ap = db.prepare('SELECT * FROM approvals WHERE bot_id=?').get('b_sb12b') as any;
  resolveApproval('u_b_sb12', ap.id, 'allow');
  // The resume is queued and the pending row survives until it finishes: a self message sent now
  // must go through the cap, not skip it because of the pending row.
  assert.ok(isBotBusy('b_sb12b'), 'the resume is queued');
  enqueueBotMessage('b_sb12a', 'b_sb12b', 'late', 0, false, 'self');
  await waitForIdle(['b_sb12b']);
  assert.equal(calls, 2, 'only the parked turn and its resume ran');
  assert.equal(listRows('b_sb12b').filter((r) => r.kind === 'message').length, 0, 'the self message was refused');
  assert.equal(usedToday('u_b_sb12'), 1);
});

test('a self message sent to a paused busy bot with the cap spent is refused at send time', async () => {
  seed('b_sb13a', 'u_b_sb13');
  seed('b_sb13b', 'u_b_sb13');
  setComposioToolsForTests(async () => []);
  setPerDay('u_b_sb13', 0);
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  let calls = 0;
  setModelCallForTests(async (ctx) => {
    calls++;
    if (ctx.botId === 'b_sb13b') await gate;
    return { output: [msg('hi')] };
  });

  const turn = enqueue('b_sb13b', { type: 'user', text: 'hello' });
  await waitFor(() => isBotBusy('b_sb13b'), 'the user turn to start');
  setPaused('u_b_sb13', true);
  // The pause could lift before the busy target reaches this message, so the cap is checked now.
  enqueueBotMessage('b_sb13a', 'b_sb13b', 'self note', 0, false, 'self');
  assert.equal(listRows('b_sb13b').filter((r) => r.kind === 'message').length, 0, 'the self message was refused');
  setPaused('u_b_sb13', false);
  release();
  await turn;
  await waitForIdle(['b_sb13b']);
  assert.equal(calls, 1, 'only the user turn ran');
  assert.equal(usedToday('u_b_sb13'), 0);
});

test('a user turn is unaffected by the budget', async () => {
  seed('b_sb5');
  setComposioToolsForTests(async () => []);
  setPerDay('u_b_sb5', 0);
  let calls = 0;
  setModelCallForTests(async () => { calls++; return { output: [msg('hi')] }; });

  await enqueue('b_sb5', { type: 'user', text: 'hello' });
  await waitFor(() => calls >= 1, 'the user turn to call the model');
  await waitForIdle(['b_sb5']);
  assert.equal(usedToday('u_b_sb5'), 0, 'a user turn logs nothing');
  assert.equal(enqueueSelfTurn('b_sb5', 'bg'), false, 'with perDay 0 no background turn starts');
});

test('manual scan is exempt from the budget; a scheduled scan is not', async () => {
  seed('b_sb6');
  db.prepare('UPDATE bots SET is_primary=1 WHERE id=?').run('b_sb6');
  setAccountsApiForTests({
    async list() { return [{ id: 'ca_1', toolkit: { slug: 'gmail' }, alias: null, status: 'ACTIVE' }]; },
    async authorize() { throw new Error('unused'); },
    async setAlias() {},
    async remove() {},
    async refresh() { return { redirectUrl: '' }; },
  } satisfies AccountsApi);
  setComposioToolsForTests(async () => []);
  setPerDay('u_b_sb6', 1);
  assert.equal(admitSelfTurn('u_b_sb6', now()), true, 'spend the only slot');

  assert.equal(await runScan('u_b_sb6'), false, 'a scheduled scan is over the cap');
  assert.equal(await runScan('u_b_sb6', { manual: true }), true, 'a manual scan is exempt');
  await waitForIdle(['b_sb6']);
  assert.equal(usedToday('u_b_sb6'), 1, 'the manual scan is not counted');
});

test('rows older than 24 hours do not count; rows older than 48 hours are deleted', () => {
  seed('b_sb7');
  setPerDay('u_b_sb7', 1);
  const t = now();
  db.prepare('INSERT INTO self_turn_log(user_id,at) VALUES (?,?)').run('u_b_sb7', t - 24 * 3600_000);
  assert.equal(admitSelfTurn('u_b_sb7', t), true, 'a row exactly 24 h old is outside the window');
  db.prepare('INSERT INTO self_turn_log(user_id,at) VALUES (?,?)').run('u_b_sb7', t - 23 * 3600_000);
  assert.equal(admitSelfTurn('u_b_sb7', t), false, 'a row inside the window counts');
  // The 48 h prune: an old row is gone after an admission attempt.
  db.prepare('DELETE FROM self_turn_log WHERE user_id=?').run('u_b_sb7');
  db.prepare('INSERT INTO self_turn_log(user_id,at) VALUES (?,?)').run('u_b_sb7', t - 49 * 3600_000);
  assert.equal(admitSelfTurn('u_b_sb7', t), true);
  assert.equal((db.prepare('SELECT count(*) AS n FROM self_turn_log WHERE user_id=? AND at=?').get('u_b_sb7', t - 49 * 3600_000) as any).n, 0, 'the 49 h old row was deleted');
});

test('perDay 0 admits nothing', () => {
  seed('b_sb8');
  setPerDay('u_b_sb8', 0);
  assert.equal(admitSelfTurn('u_b_sb8', now()), false);
  assert.equal(admitSelfTurn('u_b_sb8', now()), false);
});

test("another user's usage does not count", () => {
  seed('b_sb9a', 'u_b_sb9');
  seed('b_sb9b', 'u_b_sb10');
  setPerDay('u_b_sb9', 1);
  setPerDay('u_b_sb10', 1);
  const t = now();
  assert.equal(admitSelfTurn('u_b_sb9', t), true);
  assert.equal(admitSelfTurn('u_b_sb9', t), false, 'the first user is over the cap');
  assert.equal(admitSelfTurn('u_b_sb10', t), true, "the other user's usage does not count");
});

test('the budget API validates perDay and reports usage', async () => {
  seed('b_sb11');
  const t = now();
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run('tok_sb11', 'u_b_sb11', t, t + 30 * 24 * 3600_000);
  const app = new Hono().route('/api/autonomy-budget', selfBudgetApi);
  const req = (method: string, body?: unknown) =>
    app.request('/api/autonomy-budget', {
      method,
      headers: { cookie: 'grokbot_session=tok_sb11', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const g0 = await req('GET');
  assert.equal(g0.status, 200);
  assert.deepEqual(await g0.json(), { perDay: 100, usedToday: 0 });

  for (const bad of ['5', null, -1, 1.5, 10001]) {
    const r = await req('PUT', { perDay: bad });
    assert.equal(r.status, 400, `perDay ${JSON.stringify(bad)} is rejected`);
    const j = await r.json() as any;
    assert.equal(typeof j.error, 'string');
  }

  const ok = await req('PUT', { perDay: 5 });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { perDay: 5, usedToday: 0 });
  assert.equal(getPerDay('u_b_sb11'), 5);

  db.prepare('INSERT INTO self_turn_log(user_id,at) VALUES (?,?)').run('u_b_sb11', t - 60_000);
  const g1 = await req('GET');
  assert.deepEqual(await g1.json(), { perDay: 5, usedToday: 1 });
});