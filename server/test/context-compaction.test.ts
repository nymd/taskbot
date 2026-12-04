import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { appendHistory, loadHistory, getBotRow } from '../src/store.js';
import {
  DROPPED_NOTE,
  estimateChars,
  forgetConversationCaches,
  historySize,
  maybeCompact,
  noteUsage,
  renderTranscript,
  setCompactorForTests,
  setSummaryLlmForTests,
} from '../src/agent/memory.js';

function seedBot(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

const archiveRows = (botId: string, generation: number) =>
  db.prepare('SELECT * FROM history_archive WHERE bot_id=? AND generation=? ORDER BY ord').all(botId, generation) as any[];

/** Six user turns of ~2,000 chars each. */
const sixTurns = () => Array.from({ length: 6 }, (_, i) => ({ role: 'user', content: `turn ${i + 1}: ` + 'x'.repeat(2000) }));

const compactionRows = (botId: string) => db.prepare('SELECT * FROM compactions WHERE bot_id=?').all(botId) as any[];

test('renderTranscript: over the limit keeps the head and the tail, under the limit it is untouched', () => {
  const items: any[] = [{ role: 'user', content: 'FIRST-ASK ' + 'a'.repeat(3000) }];
  for (let i = 0; i < 4; i++) items.push({ role: 'user', content: `filler ${i} ` + 'y'.repeat(1500) });
  items.push({ role: 'user', content: `LAST-STEP ` + 'z'.repeat(1000) });
  const full = renderTranscript(items);
  assert.ok(full.length > 2000);
  assert.ok(!full.includes('…middle cut…'));

  const cut = renderTranscript(items, 2000);
  assert.ok(cut.length <= 2000 + 20);
  assert.ok(cut.includes('FIRST-ASK'));
  assert.ok(cut.includes('LAST-STEP'));
  assert.ok(cut.includes('[…middle cut…]'));
});

test('maybeCompact honours the limit option', async () => {
  seedBot('b_cc_limit');
  const hist = sixTurns();
  appendHistory('b_cc_limit', hist);
  const loaded = loadHistory('b_cc_limit');
  setCompactorForTests(async () => [{ role: 'user', content: 'a short summary' }]);
  try {
    assert.equal(await maybeCompact('b_cc_limit', loaded), loaded, 'under the default 300,000 nothing happens');
    const next = await maybeCompact('b_cc_limit', loaded, { limit: 4000 });
    assert.notEqual(next, loaded);
    assert.ok(next.length < loaded.length);
    assert.ok(next.length === 2);
    assert.equal(compactionRows('b_cc_limit').length, 1);
  } finally {
    setCompactorForTests(null);
  }
});

test('maybeCompact: a forced drop when the summary fails, no change without force', async () => {
  seedBot('b_cc_drop');
  const g = getBotRow('b_cc_drop').generation;
  const hist = sixTurns();
  appendHistory('b_cc_drop', hist);
  const loaded = loadHistory('b_cc_drop');
  setCompactorForTests(null);
  setSummaryLlmForTests(async () => {
    throw new Error('boom');
  });
  try {
    const next = await maybeCompact('b_cc_drop', loaded, { force: true, limit: 4000 });
    assert.notEqual(next, loaded);
    assert.ok(next.length < loaded.length);
    const firstReal = next.find((it: any) => it?.type !== 'compaction');
    assert.deepEqual(firstReal, { role: 'user', content: DROPPED_NOTE });
    assert.equal(compactionRows('b_cc_drop')[0].method, 'drop');
    assert.equal(archiveRows('b_cc_drop', g).length, 5);

    seedBot('b_cc_nodrop');
    const hist2 = sixTurns();
    appendHistory('b_cc_nodrop', hist2);
    const loaded2 = loadHistory('b_cc_nodrop');
    assert.equal(await maybeCompact('b_cc_nodrop', loaded2, { limit: 4000 }), loaded2, 'same reference when the summary fails without force');
    assert.equal(compactionRows('b_cc_nodrop').length, 0);
    assert.equal(archiveRows('b_cc_nodrop', getBotRow('b_cc_nodrop').generation).length, 0);

    seedBot('b_cc_carry');
    const withCompaction = [{ type: 'compaction', encrypted_content: 'abc' }, ...sixTurns()];
    appendHistory('b_cc_carry', withCompaction);
    const next3 = await maybeCompact('b_cc_carry', loadHistory('b_cc_carry'), { force: true, limit: 4000 });
    assert.ok(next3.length < withCompaction.length);
    assert.equal(next3[0].type, 'compaction');
    assert.equal(next3[0].encrypted_content, 'abc');
    assert.deepEqual(next3[1], { role: 'user', content: DROPPED_NOTE });
  } finally {
    setCompactorForTests(null);
    setSummaryLlmForTests(null);
  }
});

test('maybeCompact: a context-overflowing summary retries once with a halved transcript', async () => {
  seedBot('b_cc_overflow');
  const hist = sixTurns();
  appendHistory('b_cc_overflow', hist);
  const loaded = loadHistory('b_cc_overflow');
  const lens: number[] = [];
  setCompactorForTests(null);
  setSummaryLlmForTests(async (transcript) => {
    lens.push(transcript.length);
    if (lens.length === 1) throw Object.assign(new Error('400 prepared prompt exceeds Engine max_context 40960'), { status: 400 });
    return 'short summary';
  });
  try {
    const next = await maybeCompact('b_cc_overflow', loaded, { force: true, limit: 4000, transcriptChars: 3000 });
    assert.notEqual(next, loaded);
    assert.ok(next.some((it: any) => String(it.content ?? '').includes('short summary')));
    assert.equal(lens.length, 2);
    assert.ok(lens[1] <= 1500 + 20);
    assert.equal(compactionRows('b_cc_overflow')[0].method, 'summary');
  } finally {
    setCompactorForTests(null);
    setSummaryLlmForTests(null);
  }
});

test('maybeCompact: a forced call on a one-item history returns the same reference', async () => {
  seedBot('b_cc_one');
  appendHistory('b_cc_one', [{ role: 'user', content: 'only one message' }]);
  const loaded = loadHistory('b_cc_one');
  setCompactorForTests(async () => [{ role: 'user', content: 'summary' }]);
  try {
    assert.equal(await maybeCompact('b_cc_one', loaded, { force: true, limit: 10 }), loaded);
  } finally {
    setCompactorForTests(null);
  }
});

test('historySize: the measured overhead (system prompt and tools) is kept after compaction and restart', async () => {
  seedBot('b_cc_overhead');
  const hist = sixTurns();
  assert.ok(estimateChars(hist) < 40_000);
  appendHistory('b_cc_overhead', hist);
  const loaded = loadHistory('b_cc_overhead');
  assert.equal(estimateChars(loaded), estimateChars(hist));
  const overhead = 40_000 - estimateChars(hist);

  noteUsage('b_cc_overhead', 10_000, loaded.length);
  assert.equal(historySize('b_cc_overhead', loaded), 40_000);

  setCompactorForTests(async () => [{ role: 'user', content: 'a short summary' }]);
  try {
    const next = await maybeCompact('b_cc_overhead', loaded, { force: true, limit: 4000 });
    assert.notEqual(next, loaded);
    const after = loadHistory('b_cc_overhead');
    assert.equal(historySize('b_cc_overhead', after), estimateChars(after) + overhead);

    forgetConversationCaches('b_cc_overhead');
    assert.equal(historySize('b_cc_overhead', after), estimateChars(after));
  } finally {
    setCompactorForTests(null);
  }
});

test('maybeCompact: a step larger than the tail budget is kept whole and the earlier steps archived', async () => {
  const step = (i: number, n: number) => [
    { type: 'function_call', call_id: `call_${i}`, name: 'bash', arguments: `{"cmd":"${'s'.repeat(n)}"}` },
    { type: 'function_call_output', call_id: `call_${i}`, output: 'r'.repeat(n) },
  ];
  const hist: any[] = [{ role: 'user', content: '[summary] ' + 'p'.repeat(1000) }];
  hist.push({ role: 'user', content: 'do the long task' });
  for (let i = 1; i <= 5; i++) hist.push(...step(i, 8000));
  hist.push(...step(6, 36_864));
  const newestCall = hist[hist.length - 2];
  const newestOut = hist[hist.length - 1];

  for (const [tag, limit] of [ ['0.6', Math.floor(81100 * 0.6)], ['0.35', Math.floor(81100 * 0.35)] ] as const) {
    const id = `b_cc_giant_${tag}`;
    seedBot(id);
    const g = getBotRow(id).generation;
    appendHistory(id, hist);
    const loaded = loadHistory(id);
    setCompactorForTests(async () => [{ role: 'user', content: 'summary of the earlier steps' }]);
    try {
      const next = await maybeCompact(id, loaded, { force: true, limit });
      assert.notEqual(next, loaded, `${tag}: new array`);
      assert.ok(next.length < loaded.length, `${tag}: smaller`);
      assert.deepEqual(next[next.length - 2], newestCall, `${tag}: newest function_call unchanged`);
      assert.deepEqual(next[next.length - 1], newestOut, `${tag}: newest output unchanged`);
      const archivedCalls = archiveRows(id, g).filter((r) => r.kind === 'tool_call').map((r) => r.call_id).sort();
      assert.deepEqual(archivedCalls, ['call_1', 'call_2', 'call_3', 'call_4', 'call_5'], `${tag}: the five earlier steps archived, the newest not`);
    } finally {
      setCompactorForTests(null);
    }
  }
});

test('maybeCompact: a non-forced no-gain sets the cooldown so the summary is not paid again', async () => {
  seedBot('b_cc_nogain');
  appendHistory('b_cc_nogain', sixTurns());
  const loaded = loadHistory('b_cc_nogain');
  const oldChars = estimateChars(loaded);
  let calls = 0;
  setCompactorForTests(async () => {
    calls++;
    return [{ role: 'user', content: 'a much longer summary than the original: ' + 'z'.repeat(oldChars * 2) }];
  });
  try {
    assert.equal(await maybeCompact('b_cc_nogain', loaded, { limit: 4000 }), loaded, 'first call returns the same reference');
    assert.equal(calls, 1, 'the hook ran once');
    assert.equal(await maybeCompact('b_cc_nogain', loaded, { limit: 4000 }), loaded, 'second call returns the same reference');
    assert.equal(calls, 1, 'the hook did not run again');
  } finally {
    setCompactorForTests(null);
  }
});
