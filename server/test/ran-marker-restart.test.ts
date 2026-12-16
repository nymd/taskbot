import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { loadHistory, SELF_OMITTED_OUTPUT } from '../src/store.js';
import { recoverFromRestart, resetPruneGateForTests } from '../src/reliability.js';

function seed(id: string, turnOrigin: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,turn_origin) VALUES (?,?,?,?,?,?)')
    .run(id, `u_${id}`, 'Ranmark', t, t, turnOrigin);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
}

function storedRaw(botId: string): string[] {
  return (db.prepare('SELECT item FROM llm_items WHERE bot_id=? ORDER BY generation ASC, idx ASC').all(botId) as any[]).map((r) => String(r.item));
}

afterEach(() => {
  resetPruneGateForTests();
  db.prepare('DELETE FROM action_ledger').run();
  db.prepare('DELETE FROM pending_turns').run();
  db.prepare('DELETE FROM approvals').run();
  db.prepare('DELETE FROM inbox_items').run();
});

test('a user-origin batch closed by a restart stores its outputs without __ran', () => {
  seed('b_ran1', 'user');
  const t = now();
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)')
    .run('ap_ran1', 'b_ran1', 1, 'c1', 'shell', 'allowed', t, 'user');
  const st = {
    calls: [{ call_id: 'c1', name: 'shell', arguments: '{"command":"x"}', rowSeq: 1 }],
    outputs: [{ type: 'function_call_output', call_id: 'c0', output: 'earlier result', __ran: true }],
    approvalId: 'ap_ran1',
    depth: 0,
    origin: 'user',
  };
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run('b_ran1', JSON.stringify(st));

  recoverFromRestart();

  assert.equal(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('b_ran1'), undefined, 'the batch is closed');
  assert.ok(!storedRaw('b_ran1').some((raw) => raw.includes('__ran')), storedRaw('b_ran1').join('\n'));
  const items = loadHistory('b_ran1');
  const earlier = items.find((i: any) => i.type === 'function_call_output' && i.call_id === 'c0');
  assert.ok(earlier, 'the earlier output is stored');
  assert.equal(earlier.output, 'earlier result');
  assert.ok(!('__ran' in earlier));
  assert.ok(items.some((i: any) => i.type === 'function_call_output' && i.call_id === 'c1'), 'the closed call output is stored too');
});

test('a self-origin batch closed by a restart still scrubs to the "(the call ran)" form', () => {
  seed('b_ran2', 'self');
  const t = now();
  db.prepare('INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at,origin) VALUES (?,?,?,?,?,?,?,?)')
    .run('ap_ran2', 'b_ran2', 1, 'c1', 'shell', 'allowed', t, 'self');
  const st = {
    calls: [{ call_id: 'c1', name: 'shell', arguments: '{"command":"x"}', rowSeq: 1 }],
    outputs: [{ type: 'function_call_output', call_id: 'c0', output: 'raw self content', __ran: true }],
    approvalId: 'ap_ran2',
    depth: 0,
    origin: 'self',
  };
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run('b_ran2', JSON.stringify(st));

  recoverFromRestart();

  assert.equal(db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get('b_ran2'), undefined, 'the batch is closed');
  const items = loadHistory('b_ran2');
  const earlier = items.find((i: any) => i.type === 'function_call_output' && i.call_id === 'c0');
  assert.ok(earlier, 'the earlier output is stored');
  assert.equal(earlier.output, `${SELF_OMITTED_OUTPUT} (the call ran)`);
  assert.ok(!('__ran' in earlier) && !('__self' in earlier), JSON.stringify(earlier));
  assert.ok(!storedRaw('b_ran2').some((raw) => raw.includes('raw self content')), 'the raw self content is scrubbed');
});