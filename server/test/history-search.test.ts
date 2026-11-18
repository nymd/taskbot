import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { ftsQuery, parseWhen, searchHistory, readHistory, readHistoryEntry } from '../src/agent/history-search.js';

function makeBot(id: string, generation = 1) {
  const t = 1_700_000_000_000;
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at,generation) VALUES (?,?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t, generation);
}

function insertRow(botId: string, generation: number, seq: number, kind: string, body: any, createdAt: number) {
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)').run(
    botId,
    generation,
    seq,
    seq,
    kind,
    JSON.stringify(body),
    createdAt
  );
}

function insertArchive(botId: string, generation: number, ord: number, kind: string, name: string, text: string, at: number | null) {
  const info = db
    .prepare('INSERT INTO history_archive(bot_id,generation,ord,kind,name,call_id,text,at,archived_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(botId, generation, ord, kind, name, null, text, at, 1_700_000_000_000);
  return Number(info.lastInsertRowid);
}

test('ftsQuery tokenizes, lowercases and joins', () => {
  assert.equal(ftsQuery('Deploy the staging-cluster!', 'and'), '"deploy"* AND "the"* AND "staging"* AND "cluster"*');
  assert.equal(ftsQuery('?!', 'and'), null);
  assert.equal(ftsQuery('a b', 'or'), '"a"* OR "b"*');
});

test('parseWhen interprets wall time in the time zone, DST-safe', () => {
  const tz = 'America/Vancouver';
  assert.equal(parseWhen('2026-11-03', tz), Date.UTC(2026, 10, 3, 8, 0, 0));
  assert.equal(parseWhen('2026-11-03', tz, { end: true }), Date.UTC(2026, 10, 4, 8, 0, 0));
  assert.equal(parseWhen('2026-11-01', tz, { end: true }), Date.UTC(2026, 10, 2, 8, 0, 0));
  assert.equal(parseWhen('2026-11-03T14:00', tz), Date.UTC(2026, 10, 3, 22, 0, 0));
  assert.equal(parseWhen('2026-11-03T14:00Z', tz), Date.UTC(2026, 10, 3, 14, 0, 0));
  assert.equal(parseWhen(undefined, tz), undefined);
  assert.equal(parseWhen('', tz), undefined);
  assert.throws(() => parseWhen('yesterday', tz), /Use a date like 2026-11-03 or 2026-11-03T14:00/);
});

test('searchHistory: AND, OR fallback, dedupe, current, time filters, isolation', () => {
  makeBot('b_s1', 2);
  makeBot('b_s2', 1);
  const t1 = 1_000, t2 = 2_000, t3 = 3_000, t4 = 4_000, t5 = 5_000, t6 = 6_000;
  insertRow('b_s1', 1, 1, 'message', { type: 'message', role: 'user', text: 'deploy the staging cluster' }, t1);
  insertRow('b_s1', 2, 1, 'message', { type: 'message', role: 'user', text: 'redeploy the staging cluster now' }, t2);
  insertArchive('b_s1', 2, 0, 'tool_result', 'web', 'see https://staging.example.com for the cluster', t3);
  insertArchive('b_s1', 2, 1, 'summary', '', 'a summary mentioning staging only', t4);
  insertArchive('b_s1', 1, 2, 'user', '', 'deploy the staging cluster', t5);
  insertArchive('b_s1', 1, 0, 'user', '', 'staging synthetic turn that never had a row', t6);
  insertArchive('b_s1', 1, 1, 'tool_call', 'shell', 'staging with no timestamp', null);
  insertRow('b_s2', 1, 1, 'message', { type: 'message', role: 'user', text: 'the staging cluster elsewhere' }, t1);

  const and = searchHistory('b_s1', { query: 'staging cluster' });
  const refs = and.map((h) => h.ref);
  assert.ok(refs.includes('c:1:1') && refs.includes('c:2:1'), 'chat hits');
  const andArchive = and.filter((h) => h.source === 'archive');
  assert.equal(andArchive.length, 1, 'only the tool_result archive hit under AND');
  assert.ok(andArchive[0].snippet.includes('example.com'));
  assert.ok(!andArchive.some((h) => h.who === 'user'), 'duplicate user entry excluded under AND');
  // current flag
  for (const h of and) {
    if (h.generation === 2) assert.equal(h.current, true, 'gen2 current');
    else assert.equal(h.current, false, 'gen1 not current');
  }
  // isolation: no b_s2 rows
  assert.ok(and.every((h) => !h.snippet.includes('elsewhere')));

  // OR fallback: AND finds nothing, OR finds the synthetic + summary
  const or = searchHistory('b_s1', { query: 'synthetic summary zebra' });
  const orRefs = or.map((h) => h.ref);
  assert.ok(or.some((h) => h.snippet.includes('synthetic')), 'OR finds synthetic');
  assert.ok(or.some((h) => h.snippet.includes('summary')), 'OR finds summary');
  assert.ok(orRefs.length > 0);

  // duplicate user entry not a hit, synthetic is (query 'staging')
  const s = searchHistory('b_s1', { query: 'staging' });
  const archiveUserSnips = s.filter((h) => h.source === 'archive' && h.who === 'user').map((h) => h.snippet);
  assert.ok(archiveUserSnips.some((x) => x.includes('synthetic')), 'synthetic user entry is a hit');
  assert.ok(!archiveUserSnips.some((x) => x.includes('deploy the staging cluster')), 'duplicate user entry excluded');

  // time filter excludes NULL at and out-of-range
  const ranged = searchHistory('b_s1', { query: 'staging', after: 2_500, before: 6_500 });
  assert.ok(ranged.every((h) => h.at !== null && h.at >= 2_500 && h.at <= 6_500));
  assert.ok(!ranged.some((h) => h.snippet.includes('no timestamp')), 'NULL at excluded under time filter');

  // time-only listing newest first
  const listing = searchHistory('b_s1', { after: 0, before: 10_000 });
  const ats = listing.map((h) => h.at as number);
  for (let i = 1; i < ats.length; i++) assert.ok(ats[i - 1] >= ats[i], 'newest first');
  assert.ok(listing.some((h) => h.source === 'archive' && h.who === 'summary'));

  // empty query without time throws
  assert.throws(() => searchHistory('b_s1', {}), /Give words to search for, or a time range\./);
});

test('chat who includes the from kind and name', () => {
  makeBot('b_who', 1);
  const t = 9_000;
  insertRow('b_who', 1, 1, 'message', { type: 'message', role: 'user', text: 'daily brief from a routine', from: { kind: 'routine', id: 'r1', name: 'Daily brief' } }, t);
  const hits = searchHistory('b_who', { query: 'daily' });
  const hit = hits.find((h) => h.source === 'chat')!;
  assert.ok(hit, 'chat hit found');
  assert.equal(hit.who, 'routine Daily brief');
});

test('readHistory: chat neighbours, hit, clip, cap, foreign/bad refs', () => {
  makeBot('b_r1', 1);
  const t = 1_000;
  insertRow('b_r1', 1, 1, 'message', { type: 'message', role: 'user', text: 'one' }, t);
  insertRow('b_r1', 1, 2, 'message', { type: 'message', role: 'assistant', text: 'two' }, t);
  insertRow('b_r1', 1, 3, 'tool-call', { type: 'tool-call', callId: 'c', name: 'shell', label: 'Running', status: 'done', args: { cmd: 'ls' } }, t);
  insertRow('b_r1', 1, 4, 'message', { type: 'message', role: 'assistant', text: 'four' }, t);
  insertRow('b_r1', 1, 5, 'message', { type: 'message', role: 'user', text: 'five' }, t);

  const around = readHistory('b_r1', 'c:1:3', 1)!;
  assert.deepEqual(around.map((e) => e.ref), ['c:1:2', 'c:1:3', 'c:1:4']);
  assert.equal(around.find((e) => e.ref === 'c:1:3')!.hit, true);
  assert.equal(around.find((e) => e.ref === 'c:1:2')!.hit, false);
  assert.ok(around.find((e) => e.ref === 'c:1:3')!.who.startsWith('tool '));

  // clip at 1500
  insertRow('b_r1', 1, 6, 'message', { type: 'message', role: 'user', text: 'x'.repeat(2000) }, t);
  const clipped = readHistory('b_r1', 'c:1:6', 1)!;
  const hit = clipped.find((e) => e.ref === 'c:1:6')!;
  assert.ok(hit.text.startsWith('x'.repeat(1500)));
  assert.ok(hit.text.includes('[cut, use read_history with around 0 for the full text]'));
  assert.ok(hit.text.length < 2000);

  // total cap drops farthest first
  makeBot('b_r2', 1);
  for (let seq = 1; seq <= 11; seq++) insertRow('b_r2', 1, seq, 'message', { type: 'message', role: 'user', text: 'y'.repeat(1500) }, t);
  const capped = readHistory('b_r2', 'c:1:6', 5)!;
  assert.ok(capped.length < 11, 'some entries dropped');
  assert.ok(capped.some((e) => e.ref === 'c:1:1'), 'nearest kept');
  assert.ok(!capped.some((e) => e.ref === 'c:1:11'), 'farthest dropped');
  assert.ok(capped.some((e) => e.ref === 'c:1:6' && e.hit));

  // archive neighbours by ord
  makeBot('b_r3', 1);
  const a0 = insertArchive('b_r3', 1, 0, 'user', '', 'a0', t);
  const a1 = insertArchive('b_r3', 1, 1, 'assistant', '', 'a1', t);
  const a2 = insertArchive('b_r3', 1, 2, 'tool_result', 'web', 'a2', t);
  const a3 = insertArchive('b_r3', 1, 3, 'summary', '', 'a3', t);
  const aneigh = readHistory('b_r3', `a:${a2}`, 1)!;
  assert.deepEqual(aneigh.map((e) => e.ref), [`a:${a1}`, `a:${a2}`, `a:${a3}`]);
  assert.equal(aneigh.find((e) => e.ref === `a:${a2}`)!.hit, true);
  assert.equal(aneigh.find((e) => e.ref === `a:${a2}`)!.who, 'tool web result');
  void a0; void a1; void a3;

  // foreign ref -> null
  makeBot('b_r4', 5);
  insertRow('b_r4', 5, 1, 'message', { type: 'message', role: 'user', text: 'mine' }, t);
  assert.equal(readHistory('b_r1', 'c:5:1'), null);
  const otherA = insertArchive('b_r4', 1, 0, 'user', '', 'theirs', t);
  assert.equal(readHistory('b_r1', `a:${otherA}`), null);

  // bad ref -> null
  assert.equal(readHistory('b_r1', 'x:1:1'), null);
  assert.equal(readHistory('b_r1', 'c:1'), null);
});

test('readHistory: tool-call row includes the summary', () => {
  makeBot('b_tc', 1);
  const t = 1_000;
  insertRow('b_tc', 1, 1, 'message', { type: 'message', role: 'user', text: 'run it' }, t);
  insertRow('b_tc', 1, 2, 'tool-call', { type: 'tool-call', callId: 'c', name: 'shell', label: 'Running', status: 'done', args: { cmd: 'ls' }, summary: 'Listed the dir' }, t);
  const rows = readHistory('b_tc', 'c:1:2', 1)!;
  const tc = rows.find((e) => e.ref === 'c:1:2')!;
  assert.equal(tc.text, 'Running: {"cmd":"ls"} Listed the dir');
});

test('readHistoryEntry pages a long tool result', () => {
  makeBot('b_p1', 1);
  const id = insertArchive('b_p1', 1, 0, 'tool_result', 'shell', 'z'.repeat(20000), 1_000);
  const p0 = readHistoryEntry('b_p1', `a:${id}`, 0)!;
  assert.equal(p0.text.length, 8000);
  assert.equal(p0.nextOffset, 8000);
  assert.equal(p0.total, 20000);
  assert.equal(p0.who, 'tool shell result');
  const p1 = readHistoryEntry('b_p1', `a:${id}`, 8000)!;
  assert.equal(p1.nextOffset, 16000);
  const p2 = readHistoryEntry('b_p1', `a:${id}`, 16000)!;
  assert.equal(p2.text.length, 4000);
  assert.equal(p2.nextOffset, null);
  assert.equal(readHistoryEntry('b_p1', 'c:9:9'), null);
});
