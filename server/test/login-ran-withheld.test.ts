import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { listRows, SELF_OMITTED_OUTPUT } from '../src/store.js';
import { initSubagents } from '../src/agent/subagents.js';
import { enqueue, isBotBusy, setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { toolMap } from '../src/agent/tools.js';
import { recoverFromRestart } from '../src/reliability.js';
import { LOGIN_WAIT_REFUSAL, LOGIN_WAIT_WITHHELD } from '../src/login-waits.js';

initSubagents();
setComposioToolsForTests(async () => []);

const IMAGE = 'aGVsbG8=';

function seed(id: string, userId = `u_${id}`): void {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, 'B', t, t);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
}

function insertWait(userId: string, botId: string, createdAt: number): string {
  const waitId = `lw_${botId}_${Math.random().toString(36).slice(2, 10)}`;
  db.prepare('INSERT INTO login_waits(id,user_id,bot_id,site,reason,origin,status,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(waitId, userId, botId, 'x.com', 'test', 'user', 'open', createdAt);
  return waitId;
}

const historyOf = (botId: string) =>
  (db.prepare('SELECT item FROM llm_items WHERE bot_id=? ORDER BY generation, idx').all(botId) as any[]).map((r) => JSON.parse(r.item));
const toolOutputs = (botId: string) =>
  historyOf(botId).flatMap((items: any[]) => items).filter((it: any) => it.type === 'function_call_output');
const toolCallRows = (botId: string) => listRows(botId).filter((r) => r.kind === 'tool-call').map((r) => r.body as any);
const ledgerOf = (botId: string, callId: string) => {
  const gen = (db.prepare('SELECT generation FROM bots WHERE id=?').get(botId) as any).generation;
  const seq = listRows(botId).find((r) => r.kind === 'tool-call')!.seq;
  return db.prepare('SELECT state, result FROM action_ledger WHERE bot_id=? AND call_id=?').get(botId, `${gen}:${seq}:${callId}`) as any;
};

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

test('an overlapped shell call reports the withheld text instead of its output', async () => {
  seed('b_rw_inflight');
  const saved = toolMap.get('shell')!.impl;
  toolMap.get('shell')!.impl = async () => {
    insertWait('u_b_rw_inflight', 'b_rw_inflight', now());
    return {
      output: [{ type: 'input_text', text: 'REAL OUTPUT MARKER' }, { type: 'input_image', image_url: `data:image/jpeg;base64,${IMAGE}`, detail: 'high' }],
      summary: 'real',
    };
  };
  try {
    script([[call('shell', { command: 'git push' }, 'c1')], [msg('x')]]);
    await enqueue('b_rw_inflight', { type: 'user', text: 'push it' });
    assert.deepEqual(toolOutputs('b_rw_inflight').map((o: any) => o.output), [LOGIN_WAIT_WITHHELD]);
    const row = toolCallRows('b_rw_inflight')[0];
    assert.equal(row.status, 'done');
    assert.equal(row.summary, 'Output withheld');
    const stored = JSON.stringify(historyOf('b_rw_inflight'));
    assert.ok(!stored.includes('REAL OUTPUT MARKER'), 'the real output is never stored');
    assert.ok(!stored.includes(IMAGE), 'the image is dropped with it');
    const ledger = ledgerOf('b_rw_inflight', 'c1');
    assert.equal(ledger.state, 'done');
    assert.ok(String(ledger.result).includes(LOGIN_WAIT_WITHHELD), 'the ledger stores the withheld text');
    assert.ok(!String(ledger.result).includes('REAL OUTPUT MARKER'), 'the ledger never stores the real output');
  } finally {
    toolMap.get('shell')!.impl = saved;
  }
});

test('a restart replays the withheld text for a call that overlapped the sign-in', async () => {
  seed('b_rw_restart');
  const saved = toolMap.get('shell')!.impl;
  toolMap.get('shell')!.impl = async () => {
    insertWait('u_b_rw_restart', 'b_rw_restart', now());
    return { output: 'REAL OUTPUT MARKER', summary: 'real' };
  };
  try {
    script([[call('shell', { command: 'git push' }, 'c1')], [msg('x')]]);
    await enqueue('b_rw_restart', { type: 'user', text: 'push it' });
    const seq = listRows('b_rw_restart').find((r) => r.kind === 'tool-call')!.seq;
    db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run(
      'b_rw_restart',
      JSON.stringify({ calls: [{ call_id: 'c1', name: 'shell', arguments: '{"command":"git push"}', rowSeq: seq }], outputs: [], approvalId: '', depth: 0, origin: 'user' }),
    );
    recoverFromRestart();
    const outs = toolOutputs('b_rw_restart');
    assert.ok(outs.length > 0 && outs.every((o: any) => o.output === LOGIN_WAIT_WITHHELD), JSON.stringify(outs));
    const stored = JSON.stringify(historyOf('b_rw_restart'));
    assert.ok(!stored.includes('REAL OUTPUT MARKER'), 'a restart cannot copy the real output back');
  } finally {
    toolMap.get('shell')!.impl = saved;
  }
});

test('a call refused by the login-wait pre-check is recorded as not run', async () => {
  seed('b_rw_refused');
  let ran = 0;
  const saved = toolMap.get('search_web')!.impl;
  toolMap.get('search_web')!.impl = async () => {
    ran++;
    return { output: 'searched', summary: 'searched' };
  };
  try {
    insertWait('u_b_rw_refused', 'b_rw_refused', now());
    script([[call('search_web', { query: 'q' }, 'c1')], [msg('x')]]);
    await enqueue('b_rw_refused', { type: 'system', text: 'look it up', origin: 'self' });
    assert.equal(ran, 0, 'the impl never ran');
    const outs = toolOutputs('b_rw_refused');
    assert.equal(outs.length, 1);
    assert.ok(outs[0].output.startsWith(SELF_OMITTED_OUTPUT) && outs[0].output.endsWith('(the call did not run)'), outs[0].output);
    const row = toolCallRows('b_rw_refused')[0];
    assert.equal(row.status, 'denied');
    assert.equal(row.summary, LOGIN_WAIT_REFUSAL);
  } finally {
    toolMap.get('search_web')!.impl = saved;
  }
});

test('a parallel batch refused by the login-wait pre-check records every call as not run', async () => {
  seed('b_rw_par_refused');
  const ran: string[] = [];
  const savedSearch = toolMap.get('search_web')!.impl;
  const savedRead = toolMap.get('read_webpage')!.impl;
  toolMap.get('search_web')!.impl = async () => {
    ran.push('search_web');
    return { output: 'searched', summary: 'searched' };
  };
  toolMap.get('read_webpage')!.impl = async () => {
    ran.push('read_webpage');
    return { output: 'read', summary: 'read' };
  };
  try {
    insertWait('u_b_rw_par_refused', 'b_rw_par_refused', now());
    script([[call('search_web', { query: 'q' }, 'c1'), call('read_webpage', { url: 'https://x.test/' }, 'c2')], [msg('x')]]);
    await enqueue('b_rw_par_refused', { type: 'system', text: 'look both up', origin: 'self' });
    assert.deepEqual(ran, [], 'neither impl ran');
    const outs = toolOutputs('b_rw_par_refused');
    assert.equal(outs.length, 2);
    for (const o of outs) assert.ok(o.output.endsWith('(the call did not run)'), o.output);
    for (const row of toolCallRows('b_rw_par_refused')) {
      assert.equal(row.status, 'denied');
      assert.equal(row.summary, LOGIN_WAIT_REFUSAL);
    }
  } finally {
    toolMap.get('search_web')!.impl = savedSearch;
    toolMap.get('read_webpage')!.impl = savedRead;
  }
});

test('an overlapped call in a parallel batch is recorded as ran', async () => {
  seed('b_rw_par_inflight');
  const inflight = async (name: string, botId: string) => {
    await new Promise((r) => setTimeout(r, 0));
    insertWait(`u_${botId}`, botId, now());
    return { output: `REAL ${name}`, summary: 'real' };
  };
  const savedSearch = toolMap.get('search_web')!.impl;
  const savedRead = toolMap.get('read_webpage')!.impl;
  toolMap.get('search_web')!.impl = () => inflight('search', 'b_rw_par_inflight');
  toolMap.get('read_webpage')!.impl = () => inflight('read', 'b_rw_par_inflight');
  try {
    script([[call('search_web', { query: 'q' }, 'c1'), call('read_webpage', { url: 'https://x.test/' }, 'c2')], [msg('x')]]);
    await enqueue('b_rw_par_inflight', { type: 'system', text: 'look both up', origin: 'self' });
    const outs = toolOutputs('b_rw_par_inflight');
    assert.equal(outs.length, 2);
    for (const o of outs) assert.ok(o.output.endsWith('(the call ran)'), o.output);
    const rows = toolCallRows('b_rw_par_inflight');
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.status, 'done');
      assert.equal(row.summary, 'Output withheld');
    }
    assert.ok(!JSON.stringify(historyOf('b_rw_par_inflight')).includes('REAL search'), 'the real output is never stored');
  } finally {
    toolMap.get('search_web')!.impl = savedSearch;
    toolMap.get('read_webpage')!.impl = savedRead;
  }
});