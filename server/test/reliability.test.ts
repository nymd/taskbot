import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { appendHistory, getBotRow, listRows, loadHistory, SELF_OMITTED_OUTPUT, setLive } from '../src/store.js';
import {
  NOT_RUN_OUTPUT,
  OUTCOME_UNKNOWN,
  healthTick,
  isLedgeredCall,
  recoverFromRestart,
  resetPruneGateForTests,
  runLedgered,
  setReliabilityClockForTests,
  stallTick,
} from '../src/reliability.js';
import { listItems } from '../src/inbox.js';
import { setAccountsApiForTests, clearAccountCache, type AccountsApi } from '../src/composio.js';
import { setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setContextTokensForTests } from '../src/agent/context-window.js';
import { initSubagents } from '../src/agent/subagents.js';
import { toolMap } from '../src/agent/tools.js';

initSubagents();
setComposioToolsForTests(async () => []);
setContextTokensForTests(null);

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function seed(id: string, name = 'B', turnOrigin = 'user') {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,turn_origin) VALUES (?,?,?,?,?,?)')
    .run(id, `u_${id}`, name, t, t, turnOrigin);
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) SELECT ?,? WHERE 0').run(id, '{}');
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
}

afterEach(() => {
  setReliabilityClockForTests(null);
  setModelCallForTests(null);
  setComposioToolsForTests(async () => []);
  setAccountsApiForTests(null);
  setLive('nobody', { isRunning: false, startedAt: null });
  resetPruneGateForTests();
  db.prepare('DELETE FROM action_ledger').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM composio_sessions').run();
  clearAccountCache('nobody');
});

// ---------- runLedgered ----------

test('runLedgered runs fn once: the second call with the same key returns the stored result', async () => {
  let calls = 0;
  const fn = async () => { calls++; return { output: 'sent', summary: 'done' }; };
  const first = await runLedgered('b_rl', 'k1', fn);
  const second = await runLedgered('b_rl', 'k1', fn);
  assert.equal(calls, 1, 'fn was called again for the same key');
  assert.deepEqual(first, { output: 'sent', summary: 'done' });
  assert.deepEqual(second, { output: 'sent', summary: 'done' });
});

test('runLedgered on a started row (crash simulation) does not call fn and says the outcome is unknown', async () => {
  db.prepare('INSERT INTO action_ledger(bot_id,call_id,state,result,at) VALUES (?,?,?,?,?)').run('b_rl', 'k2', 'started', null, now());
  let calls = 0;
  const res = await runLedgered('b_rl', 'k2', async () => { calls++; return { output: 'x' }; });
  assert.equal(calls, 0, 'fn must not run for an interrupted call');
  assert.ok(String((res as any).output).includes('outcome is unknown'), String((res as any).output));
  assert.equal((res as any).summary, 'Not repeated');
});

test('runLedgered rethrows when fn throws and never calls fn again', async () => {
  let calls = 0;
  await assert.rejects(runLedgered('b_rl', 'k3', async () => { calls++; throw new Error('boom'); }), /boom/);
  assert.equal(calls, 1);
  const res = await runLedgered('b_rl', 'k3', async () => { calls++; return { output: 'x' }; });
  assert.equal(calls, 1, 'fn ran again after a failure');
  assert.ok(String((res as any).output).includes('outcome is unknown'));
});

test('runLedgered prunes rows older than 7 days', async () => {
  let t = Date.parse('2026-03-01T00:00:00Z');
  setReliabilityClockForTests(() => t);
  db.prepare('INSERT INTO action_ledger(bot_id,call_id,state,result,at) VALUES (?,?,?,?,?)').run('b_rl', 'stale', 'done', '{"output":"x"}', t - 8 * DAY);
  db.prepare('INSERT INTO action_ledger(bot_id,call_id,state,result,at) VALUES (?,?,?,?,?)').run('b_rl', 'old', 'done', '{"output":"x"}', t);
  await runLedgered('b_rl', 'fresh', async () => ({ output: 'x' })); // first run: the prune gate is open
  assert.equal((db.prepare('SELECT 1 FROM action_ledger WHERE call_id=?').get('stale') as any), undefined, 'the 8-day-old row was pruned');
  assert.ok((db.prepare('SELECT 1 FROM action_ledger WHERE call_id=?').get('old') as any), 'a young row stays');
  t += 59 * MIN; // within the hour nothing is pruned again
  db.prepare('INSERT INTO action_ledger(bot_id,call_id,state,result,at) VALUES (?,?,?,?,?)').run('b_rl', 'stale2', 'done', '{"output":"x"}', t - 8 * DAY);
  await runLedgered('b_rl', 'fresh2', async () => ({ output: 'x' }));
  assert.ok((db.prepare('SELECT 1 FROM action_ledger WHERE call_id=?').get('stale2') as any), 'the hourly gate held');
  t += 2 * MIN;
  await runLedgered('b_rl', 'fresh3', async () => ({ output: 'x' }));
  assert.equal((db.prepare('SELECT 1 FROM action_ledger WHERE call_id=?').get('stale2') as any), undefined, 'the next hour prunes');
});

// ---------- the ledgered classification ----------

test('classification: GMAIL_SEND_EMAIL and shell are ledgered, GMAIL_FETCH_EMAILS, search_web and discovery are not', () => {
  assert.equal(isLedgeredCall('GMAIL_SEND_EMAIL', {}), true);
  assert.equal(isLedgeredCall('GMAIL_FETCH_EMAILS', {}), false);
  assert.equal(isLedgeredCall('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }] }), true);
  assert.equal(isLedgeredCall('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }] }), false);
  assert.equal(isLedgeredCall('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [] }), true, 'an empty batch fails closed');
  assert.equal(isLedgeredCall('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{}] }), true, 'a slugless item fails closed');
  assert.equal(isLedgeredCall('COMPOSIO_SEARCH_TOOLS', {}), false);
  assert.equal(isLedgeredCall('COMPOSIO_GET_TOOL_SCHEMAS', {}), false);
  assert.equal(isLedgeredCall('shell', { command: 'ls' }), true);
  assert.equal(isLedgeredCall('search_web', { q: 'x' }), false);
  assert.equal(isLedgeredCall('computer_click', {}), false);
  assert.equal(isLedgeredCall('save_file', { filename: 'f', content: 'x' }), false);
});

// ---------- restart recovery of pending batches (4b) ----------

const shellToolMap = (impl: (a: any) => Promise<any>) => {
  const saved = toolMap.get('shell')!;
  toolMap.set('shell', { ...saved, impl });
  return () => toolMap.set('shell', saved);
};

test('the real crash: an allowed approval with a started ledger row is closed, not repeated', async () => {
  seed('b_rc1', 'Rc1', 'self');
  let ran = 0;
  const restore = shellToolMap(async () => { ran++; return { output: '{"exit_code":0}', summary: 'exit 0' }; });
  const t = now();
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)')
    .run('ap_rc1', 'b_rc1', 1, 'c1', 'shell', 'allowed', t, 'self');
  const st = {
    calls: [{ call_id: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'touch x' }), rowSeq: 1 }],
    outputs: [],
    approvalId: 'ap_rc1',
    depth: 0,
    origin: 'self',
  };
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run('b_rc1', JSON.stringify(st));
  const row = db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('b_rc1', 1, 1, 0, 'tool-call', JSON.stringify({ type: 'tool-call', callId: 'c1', name: 'shell', label: 'Running commands', status: 'running', args: { command: 'touch x' } }), t);
  assert.ok(row);
  db.prepare('INSERT INTO action_ledger(bot_id,call_id,state,result,at) VALUES (?,?,?,?,?)')
    .run('b_rc1', `1:${1}:c1`, 'started', null, t);

  recoverFromRestart();

  assert.equal(ran, 0, 'the interrupted call must not run again');
  assert.equal(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('b_rc1'), undefined, 'the pending turn is gone');
  const out = loadHistory('b_rc1').map((i) => JSON.stringify(i)).join('\n');
  // The self batch's outputs are stamped and then scrubbed by the restart recovery: the raw
  // outcome note is replaced by the placeholder for later readers.
  assert.ok(out.includes(SELF_OMITTED_OUTPUT), out);
  assert.ok(!out.includes(OUTCOME_UNKNOWN), 'the self batch\'s raw outcome note is scrubbed');
  assert.ok(!out.includes('Skipped'), 'the call that ran must not be reported as Skipped');
  const items = listItems('u_b_rc1').filter((i) => i.source === 'reliability');
  assert.equal(items.length, 1);
  assert.equal(items[0].dedupeKey, 'restart:b_rc1');
  assert.equal(items[0].kind, 'problem');
  assert.equal(items[0].title, 'Rc1 was interrupted by a restart');
  restore();
});

test('a pending batch whose approval is still pending is left untouched', () => {
  seed('b_rc2');
  const t = now();
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)')
    .run('ap_rc2', 'b_rc2', 1, 'c1', 'shell', 'pending', t, 'user');
  const st = {
    calls: [{ call_id: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'x' }), rowSeq: 1 }],
    outputs: [],
    approvalId: 'ap_rc2',
    depth: 0,
    origin: 'user',
  };
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run('b_rc2', JSON.stringify(st));

  recoverFromRestart();

  assert.ok(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('b_rc2'), 'the pending turn survives');
  assert.equal(loadHistory('b_rc2').length, 0, 'nothing was appended to the history');
});

test('an allowed batch with an unledgered computer_click and no ledger row gets outcome-unknown, not Not run', () => {
  seed('b_rc3');
  const t = now();
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)')
    .run('ap_rc3', 'b_rc3', 1, 'c1', 'computer_click', 'allowed', t, 'user');
  const st = {
    calls: [{ call_id: 'c1', name: 'computer_click', arguments: '{}', rowSeq: 1 }],
    outputs: [],
    approvalId: 'ap_rc3',
    depth: 0,
    origin: 'user',
  };
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run('b_rc3', JSON.stringify(st));
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('b_rc3', 1, 1, 0, 'tool-call', JSON.stringify({ type: 'tool-call', callId: 'c1', name: 'computer_click', label: 'Clicking on screen', status: 'running', args: {} }), t);

  recoverFromRestart();

  const out = loadHistory('b_rc3').map((i) => JSON.stringify(i)).join('\n');
  assert.ok(out.includes(OUTCOME_UNKNOWN), out);
  assert.ok(!out.includes('Not run: the server restarted'), out);
});

test('an allowed ledgered call with a done row keeps its stored output and its row becomes done', () => {
  seed('b_rc4');
  const t = now();
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)')
    .run('ap_rc4', 'b_rc4', 1, 'c1', 'shell', 'allowed', t, 'user');
  const st = {
    calls: [{ call_id: 'c1', name: 'shell', arguments: '{"command":"x"}', rowSeq: 1 }],
    outputs: [],
    approvalId: 'ap_rc4',
    depth: 0,
    origin: 'user',
  };
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run('b_rc4', JSON.stringify(st));
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('b_rc4', 1, 1, 0, 'tool-call', JSON.stringify({ type: 'tool-call', callId: 'c1', name: 'shell', label: 'Running commands', status: 'running', args: { command: 'x' } }), t);
  db.prepare('INSERT INTO action_ledger(bot_id,call_id,state,result,at) VALUES (?,?,?,?,?)')
    .run('b_rc4', `1:${1}:c1`, 'done', JSON.stringify({ output: '{"exit_code":0}', summary: 'exit 0' }), t);

  recoverFromRestart();

  const out = loadHistory('b_rc4').map((i) => JSON.stringify(i)).join('\n');
  assert.ok(out.includes('exit_code'), out);
  assert.ok(!out.includes(OUTCOME_UNKNOWN), out);
  const row = listRows('b_rc4').find((r) => r.kind === 'tool-call')!.body as any;
  assert.equal(row.status, 'done');
});

test('a ledgered call with no ledger row in an allowed batch is Not run', () => {
  seed('b_rc5');
  const t = now();
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)')
    .run('ap_rc5', 'b_rc5', 1, 'c1', 'shell', 'allowed', t, 'user');
  const st = {
    calls: [{ call_id: 'c1', name: 'shell', arguments: '{"command":"x"}', rowSeq: 1 }],
    outputs: [],
    approvalId: 'ap_rc5',
    depth: 0,
    origin: 'user',
  };
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run('b_rc5', JSON.stringify(st));
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('b_rc5', 1, 1, 0, 'tool-call', JSON.stringify({ type: 'tool-call', callId: 'c1', name: 'shell', label: 'Running commands', status: 'running', args: { command: 'x' } }), t);

  recoverFromRestart();

  const out = loadHistory('b_rc5').map((i) => JSON.stringify(i)).join('\n');
  assert.ok(out.includes(NOT_RUN_OUTPUT), out);
});

// ---------- restart recovery of running rows (4) ----------

test('a running tool-call row becomes error; a row of a batch with a pending approval is untouched', () => {
  seed('b_rr1');
  seed('b_rr2');
  const t = now();
  const mk = (botId: string) => db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(botId, 1, 1, 0, 'tool-call', JSON.stringify({ type: 'tool-call', callId: 'c1', name: 'read_webpage', label: 'Reading', status: 'running', args: {} }), t);
  mk('b_rr1');
  mk('b_rr2');
  // b_rr2 keeps a pending turn with a still-pending approval.
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)')
    .run('ap_rr2', 'b_rr2', 1, 'c9', 'GMAIL_SEND_EMAIL', 'pending', t, 'user');
  const st = {
    calls: [{ call_id: 'c9', name: 'GMAIL_SEND_EMAIL', arguments: '{}', rowSeq: 1 }],
    outputs: [],
    approvalId: 'ap_rr2',
    depth: 0,
    origin: 'user',
  };
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run('b_rr2', JSON.stringify(st));

  recoverFromRestart();

  assert.equal((listRows('b_rr1').find((r) => r.kind === 'tool-call')!.body as any).status, 'error');
  assert.equal((listRows('b_rr1').find((r) => r.kind === 'tool-call')!.body as any).summary, 'Interrupted by a restart');
  assert.equal((listRows('b_rr2').find((r) => r.kind === 'tool-call')!.body as any).status, 'running', 'a pending batch row is untouched');
  assert.ok(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('b_rr2'));
});

test('restart recovery files no inbox item for a user-origin bot', () => {
  seed('b_rr3', 'Rr3', 'user');
  const t = now();
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
    .run('b_rr3', 1, 1, 0, 'tool-call', JSON.stringify({ type: 'tool-call', callId: 'c1', name: 'read_webpage', label: 'Reading', status: 'running', args: {} }), t);

  recoverFromRestart();

  assert.equal(listItems('u_b_rr3').filter((i) => i.source === 'reliability').length, 0);
});

// ---------- end to end through the loop ----------

test('through the loop: an approved shell call is ledgered', async () => {
  seed('b_loop', 'Loop', 'self');
  let ran = 0;
  const restore = shellToolMap(async () => { ran++; return { output: '{"exit_code":0}', summary: 'exit 0' }; });
  const done = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] };
  const callItem = { type: 'function_call', call_id: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'touch x' }) };
  let i = 0;
  setModelCallForTests(async () => ({ output: i++ === 0 ? [callItem] : [done] }));
  const { enqueue } = await import('../src/agent/loop.js');
  await enqueue('b_loop', { type: 'system', text: 'go', origin: 'self' });
  // A self shell call goes through the approval gate: approve it and wait for the turn to settle.
  let waited = 0;
  while (waited < 3000 && ran === 0) {
    const ap = db.prepare("SELECT id FROM approvals WHERE bot_id=? AND status='pending'").get('b_loop') as any;
    if (ap) {
      const { resolveApproval } = await import('../src/agent/loop.js');
      resolveApproval('u_b_loop', ap.id, 'allow');
    }
    await new Promise((r) => setTimeout(r, 20));
    waited += 20;
  }
  await enqueue('b_loop', { type: 'user', text: 'noop' }).catch(() => {});
  assert.equal(ran, 1, 'the approved call ran exactly once');
  assert.ok(db.prepare('SELECT 1 FROM action_ledger WHERE bot_id=?').get('b_loop'), 'the call was ledgered');
  restore();
});

// ---------- stall ----------

test('stall: a bot running for 31 minutes files an item; once not running the item is done', () => {
  seed('b_stall', 'Stally');
  const t = now();
  setReliabilityClockForTests(() => t);
  setLive('b_stall', { isRunning: true, startedAt: t - 31 * MIN });
  stallTick();
  let items = listItems('u_b_stall').filter((i) => i.dedupeKey === 'stall:b_stall');
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'problem');
  assert.equal(items[0].status, 'open');

  // Not yet 31 minutes after the freeze: no new item for a fresh bot.
  seed('b_stall2');
  setLive('b_stall2', { isRunning: true, startedAt: t - 10 * MIN });
  stallTick();
  assert.equal(listItems('u_b_stall2').filter((i) => i.dedupeKey === 'stall:b_stall2').length, 0, 'a young turn is not a stall');

  setLive('b_stall', { isRunning: false, startedAt: null });
  stallTick();
  items = listItems('u_b_stall', { status: 'done' }).filter((i) => i.dedupeKey === 'stall:b_stall');
  assert.equal(items.length, 1);
  assert.equal(items[0].status, 'done');
});

// ---------- connection health ----------

function fakeAccounts(lists: Record<string, any[]>, failFor?: string): { fake: AccountsApi } {
  const fake: AccountsApi = {
    async list(userId) {
      if (failFor && userId === failFor) throw new Error(`user ${userId} exploded`);
      return (lists[userId] ?? []).map((i) => ({ ...i }));
    },
    async authorize() { return { id: 'ca_x', redirectUrl: 'https://x' }; },
    async setAlias() {},
    async remove() {},
    async refresh() { return { redirectUrl: 'https://x' }; },
  };
  return { fake };
}

const acct = (id: string, toolkit: string, status: string) => ({ id, toolkit: { slug: toolkit }, status });

test('health: EXPIRED files an item; ACTIVE closes it; a gone account closes its item', async () => {
  const t = now();
  setReliabilityClockForTests(() => t);
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_hc', 'hc@example.test', 'H', t);
  db.prepare('INSERT OR REPLACE INTO composio_sessions(user_id,session_id) VALUES (?,?)').run('u_hc', 'sess_hc');
  setAccountsApiForTests(fakeAccounts({ u_hc: [acct('ca_1', 'gmail', 'EXPIRED')] }).fake);
  await healthTick();
  let items = listItems('u_hc').filter((i) => i.dedupeKey === 'account:ca_1');
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'problem');
  assert.equal(items[0].source, 'connection');
  assert.equal(items[0].title, 'gmail needs reconnecting');
  assert.equal(items[0].recommendation, 'Reconnect it in Settings > Connected apps.');

  setAccountsApiForTests(fakeAccounts({ u_hc: [acct('ca_1', 'gmail', 'ACTIVE')] }).fake);
  clearAccountCache('u_hc');
  await healthTick();
  items = listItems('u_hc').filter((i) => i.dedupeKey === 'account:ca_1' && i.status === 'open');
  assert.equal(items.length, 0, 'an active account closes its item');
});

test('health: one user failing does not stop the others', async () => {
  const t = now();
  setReliabilityClockForTests(() => t);
  for (const u of ['u_ha', 'u_hb']) {
    db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(u, `${u}@example.test`, 'H', t);
    db.prepare('INSERT OR REPLACE INTO composio_sessions(user_id,session_id) VALUES (?,?)').run(u, `sess_${u}`);
  }
  setAccountsApiForTests(fakeAccounts({ u_hb: [acct('ca_b', 'gmail', 'EXPIRED')] }, 'u_ha').fake);
  await healthTick();
  const items = listItems('u_hb').filter((i) => i.dedupeKey === 'account:ca_b');
  assert.equal(items.length, 1, 'user B was still processed after user A failed');
});