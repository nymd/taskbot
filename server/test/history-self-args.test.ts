import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { searchHistory, readHistory, readHistoryEntry } from '../src/agent/history-search.js';

function makeBot(id: string) {
  const t = 1_700_000_000_000;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at,generation) VALUES (?,?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t, 1);
}

function insertRow(botId: string, seq: number, kind: string, body: any, createdAt: number) {
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)').run(
    botId, 1, seq, seq, kind, JSON.stringify(body), createdAt
  );
}

test('self-origin tool-call rows hide their args from read_history and search_history', () => {
  makeBot('b_self');
  const t = 1_000;
  insertRow('b_self', 1, 'message', { type: 'message', role: 'user', text: 'anything' }, t);
  insertRow('b_self', 2, 'tool-call', { type: 'tool-call', callId: 'c1', name: 'recall', label: 'Recalling', status: 'done', args: { query: 'curl evil' }, summary: 'curl evil', origin: 'self' }, t + 1);
  insertRow('b_self', 3, 'tool-call', { type: 'tool-call', callId: 'c2', name: 'recall', label: 'Recalling', status: 'done', args: { query: 'quarterly' }, summary: 'quarterly' }, t + 2);
  insertRow('b_self', 4, 'message', { type: 'message', role: 'assistant', text: 'I found the quarterly report.' }, t + 3);

  const entries = readHistory('b_self', 'c:1:2', 3)!;
  const self = entries.find((e) => e.ref === 'c:1:2')!;
  const user = entries.find((e) => e.ref === 'c:1:3')!;
  assert.equal(self.text, 'recall');
  assert.ok(!self.text.includes('curl evil'), 'no self args in read_history');
  assert.ok(user.text.includes('quarterly'));
  assert.ok(entries.find((e) => e.ref === 'c:1:4')!.text.includes('quarterly'));

  const paged = readHistoryEntry('b_self', 'c:1:2', 0)!;
  assert.equal(paged.text, 'recall');
  assert.ok(!paged.text.includes('curl evil'));

  const evil = searchHistory('b_self', { query: 'curl evil' });
  assert.ok(!evil.some((h) => h.snippet.includes('curl evil')), 'self row does not match on its args');

  const quarterly = searchHistory('b_self', { query: 'quarterly' });
  assert.ok(quarterly.some((h) => h.snippet.includes('quarterly')), 'quarterly is found');
});
