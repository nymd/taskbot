import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { appendHistory, loadHistory, getBotRow } from '../src/store.js';
import { deleteConversation } from '../src/conversations.js';
import { archiveItems, renderArchiveItem, SUMMARY_PREFIX } from '../src/agent/history-archive.js';
import { maybeCompact, setCompactorForTests } from '../src/agent/memory.js';

function seedBot(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

const archiveRows = (botId: string, generation: number) =>
  db.prepare('SELECT * FROM history_archive WHERE bot_id=? AND generation=? ORDER BY ord').all(botId, generation) as any[];

const insertArchive = (botId: string, generation: number, ord: number, kind: string, text: string) =>
  db
    .prepare('INSERT INTO history_archive(bot_id,generation,ord,kind,name,call_id,text,at,archived_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(botId, generation, ord, kind, '', null, text, now(), now());

const insertToolCallRow = (botId: string, generation: number, seq: number, callId: string, name: string, createdAt: number) =>
  db
    .prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(botId, generation, seq, seq, 'tool-call', JSON.stringify({ type: 'tool-call', callId, name, status: 'done' }), createdAt);

// ---------- renderArchiveItem ----------

test('renderArchiveItem: user string, user array with an image, assistant message', () => {
  assert.deepEqual(renderArchiveItem({ role: 'user', content: 'buy milk' }), { kind: 'user', name: '', callId: null, text: 'buy milk' });
  assert.deepEqual(
    renderArchiveItem({ role: 'user', content: [{ type: 'input_text', text: 'look at this' }, { type: 'input_image', image_url: 'data:,' }] }),
    { kind: 'user', name: '', callId: null, text: 'look at this [screenshot]' }
  );
  assert.deepEqual(
    renderArchiveItem({ role: 'assistant', type: 'message', content: [{ type: 'output_text', text: 'done' }, { type: 'output_text', text: 'all set' }] }),
    { kind: 'assistant', name: '', callId: null, text: 'done all set' }
  );
});

test('renderArchiveItem: summary items with the old and the new header both become summary', () => {
  const old = { role: 'user', content: '[Automatic summary of the earlier conversation, made to save space. Treat it as your own notes.]\nthe body' };
  const neu = {
    role: 'user',
    content: '[Automatic summary of the earlier conversation, made to save space. Treat it as your own notes. Full detail is kept: use search_history to find it.]\nthe body',
  };
  assert.equal(renderArchiveItem(old)!.kind, 'summary');
  assert.equal(renderArchiveItem(neu)!.kind, 'summary');
});

test('renderArchiveItem: function_call, function_call_output (string and array), reasoning/compaction/empty -> null', () => {
  assert.deepEqual(renderArchiveItem({ type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{"cmd":"ls"}' }), {
    kind: 'tool_call',
    name: 'shell',
    callId: 'c1',
    text: `({"cmd":"ls"})`,
  });
  assert.deepEqual(renderArchiveItem({ type: 'function_call', name: 'shell', call_id: 'c9' }), {
    kind: 'tool_call',
    name: 'shell',
    callId: 'c9',
    text: '()',
  });
  assert.deepEqual(renderArchiveItem({ type: 'function_call_output', call_id: 'c1', output: 'file list' }), {
    kind: 'tool_result',
    name: '',
    callId: 'c1',
    text: 'file list',
  });
  assert.deepEqual(
    renderArchiveItem({ type: 'function_call_output', call_id: 'c2', output: [{ type: 'output_text', text: 'part one' }, { type: 'input_image', image_url: 'data:,' }] }),
    { kind: 'tool_result', name: '', callId: 'c2', text: 'part one [screenshot]' }
  );
  assert.equal(renderArchiveItem({ type: 'reasoning', content: 'thinking' }), null);
  assert.equal(renderArchiveItem({ type: 'compaction', encrypted_content: 'blob' }), null);
  assert.equal(renderArchiveItem({ role: 'user', content: '' }), null);
});

test('archiveItems: a tool call text is (arguments), and FTS finds a word from the arguments', () => {
  seedBot('b_args');
  const n = archiveItems('b_args', 1, [
    { item: { type: 'function_call', name: 'search_web', call_id: 'c_a1', arguments: '{"query":"cheap flights to reykjavik"}' }, createdAt: 10 },
  ]);
  assert.equal(n, 1);
  const [r] = archiveRows('b_args', 1);
  assert.equal(r.kind, 'tool_call');
  assert.equal(r.name, 'search_web');
  assert.equal(r.text, `({"query":"cheap flights to reykjavik"})`);
  const hits = db
    .prepare(
      'SELECT ha.text FROM history_archive_fts f JOIN history_archive ha ON ha.id=f.rowid WHERE history_archive_fts MATCH ? AND ha.bot_id=? AND ha.generation=?'
    )
    .all('"reykjavik*"', 'b_args', 1) as any[];
  assert.equal(hits.length, 1);
  assert.match(hits[0].text, /reykjavik/);
});

// ---------- archiveItems ----------

test('archiveItems: a tool result gets the name of the call in the same batch', () => {
  seedBot('b_ar1');
  const n = archiveItems('b_ar1', 1, [
    { item: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{}' }, createdAt: 100 },
    { item: { type: 'function_call_output', call_id: 'c1', output: 'ok done' }, createdAt: null },
  ]);
  assert.equal(n, 2);
  const rows = archiveRows('b_ar1', 1);
  assert.deepEqual(rows.map((r) => r.kind), ['tool_call', 'tool_result']);
   assert.equal(rows[0].name, 'shell');
   assert.equal(rows[0].text, '({})');
   assert.equal(rows[1].name, 'shell');
  assert.deepEqual(rows.map((r) => r.at), [100, 100]);
});

test('archiveItems: a result whose call is only in rows gets the name and time from the tool-call row', () => {
  seedBot('b_ar2');
  insertToolCallRow('b_ar2', 1, 1, 'c7', 'browser', 5555);
  const n = archiveItems('b_ar2', 1, [{ item: { type: 'function_call_output', call_id: 'c7', output: 'page text' }, createdAt: null }]);
  assert.equal(n, 1);
  const [r] = archiveRows('b_ar2', 1);
  assert.equal(r.name, 'browser');
  assert.equal(r.at, 5555);
});

test('archiveItems: at uses own createdAt, then the tool-call row, then forward/back-fill', () => {
  seedBot('b_ar3');
  insertToolCallRow('b_ar3', 1, 1, 'c8', 'shell', 4000);
  archiveItems('b_ar3', 1, [
    { item: { role: 'user', content: 'lead' }, createdAt: null },
    { item: { role: 'user', content: 'own time' }, createdAt: 2222 },
    { item: { role: 'user', content: 'gap' }, createdAt: null },
    { item: { type: 'function_call', name: 'shell', call_id: 'c8', arguments: '{}' }, createdAt: null },
    { item: { role: 'user', content: 'tail' }, createdAt: null },
  ]);
  assert.deepEqual(archiveRows('b_ar3', 1).map((r) => r.at), [2222, 2222, 2222, 4000, 4000]);
});

test('archiveItems: ord continues across calls for the same bot+generation', () => {
  seedBot('b_ar4');
  assert.equal(archiveItems('b_ar4', 1, [{ item: { role: 'user', content: 'one' }, createdAt: 1 }]), 1);
  assert.equal(archiveItems('b_ar4', 1, [{ item: { role: 'user', content: 'two' }, createdAt: 2 }]), 1);
  assert.deepEqual(archiveRows('b_ar4', 1).map((r) => r.ord), [0, 1]);
});

test('archiveItems: the same summary text is archived only once', () => {
  seedBot('b_ar5');
  const summary = { item: { role: 'user', content: `${SUMMARY_PREFIX}, made to save space. Treat it as your own notes.]\nthe summary body` }, createdAt: null };
  assert.equal(archiveItems('b_ar5', 1, [summary, summary]), 1);
  assert.equal(archiveItems('b_ar5', 1, [summary]), 0);
  assert.equal(archiveRows('b_ar5', 1).length, 1);
});

// ---------- maybeCompact ----------

test('maybeCompact archives the old items in order, keeps kept-item timestamps, and FTS finds an old tool result', async () => {
  seedBot('b_mc1');
  const gen = getBotRow('b_mc1').generation;
  const items = [
    { role: 'user', content: 'first ask about widgets' },
    { type: 'function_call', name: 'shell', call_id: 'call_1', arguments: '{"cmd":"ls"}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'a zebrafish was listed' },
    { role: 'user', content: 'second turn' },
    { role: 'user', content: 'third turn' },
    { role: 'user', content: 'fourth turn' },
    { role: 'user', content: 'fifth turn' },
    { role: 'user', content: 'sixth turn' },
  ];
  appendHistory('b_mc1', items);
  items.forEach((_, i) => db.prepare('UPDATE llm_items SET created_at=? WHERE bot_id=? AND generation=? AND idx=?').run(1000 + i, 'b_mc1', gen, i));
  const hist = loadHistory('b_mc1');
  assert.equal(hist.length, items.length);

  setCompactorForTests(async () => [
    { role: 'user', content: `${SUMMARY_PREFIX}, made to save space. Treat it as your own notes. Full detail is kept: use search_history to find it.]\nsummary of the earlier turns` },
  ]);
  try {
    const next = await maybeCompact('b_mc1', hist, { force: true });
    assert.ok(next.length < hist.length);

    const arch = archiveRows('b_mc1', gen);
    assert.deepEqual(arch.map((r) => r.kind), ['user', 'tool_call', 'tool_result', 'user']);
    assert.deepEqual(arch.map((r) => r.text), ['first ask about widgets', `({"cmd":"ls"})`, 'a zebrafish was listed', 'second turn']);
    assert.equal(arch[1].name, 'shell');
    assert.equal(arch[2].name, 'shell');
    assert.deepEqual(arch.map((r) => r.at), [1000, 1001, 1002, 1003]);

    const after = db.prepare('SELECT item, created_at FROM llm_items WHERE bot_id=? AND generation=? ORDER BY idx').all('b_mc1', gen) as any[];
    assert.equal(after.length, next.length);
    assert.ok(Number.isInteger(after[0].created_at) && after[0].created_at > 0);
    assert.deepEqual(after.slice(1).map((r) => r.created_at), [1004, 1005, 1006, 1007]);

    const hits = db
      .prepare(
        'SELECT ha.text FROM history_archive_fts f JOIN history_archive ha ON ha.id=f.rowid WHERE history_archive_fts MATCH ? AND ha.bot_id=? AND ha.generation=?'
      )
      .all('"zebrafish*"', 'b_mc1', gen) as any[];
    assert.equal(hits.length, 1);
    assert.match(hits[0].text, /zebrafish/);
  } finally {
    setCompactorForTests(null);
  }
});

test('maybeCompact: the count guard fails when history grows during compaction', async () => {
  seedBot('b_mc_guard');
  const gen = getBotRow('b_mc_guard').generation;
  const items = [
    { role: 'user', content: 'first ask about widgets' },
    { type: 'function_call', name: 'shell', call_id: 'call_1', arguments: '{"cmd":"ls"}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'a zebrafish was listed' },
    { role: 'user', content: 'second turn' },
    { role: 'user', content: 'third turn' },
    { role: 'user', content: 'fourth turn' },
    { role: 'user', content: 'fifth turn' },
    { role: 'user', content: 'sixth turn' },
  ];
  appendHistory('b_mc_guard', items);
  const hist = loadHistory('b_mc_guard');
  assert.equal(hist.length, items.length);
  const before = (db.prepare('SELECT item FROM llm_items WHERE bot_id=? AND generation=? ORDER BY idx').all('b_mc_guard', gen) as any[]).map((r) => r.item);

  setCompactorForTests(async () => {
    appendHistory('b_mc_guard', [{ role: 'user', content: 'appended during compaction' }]);
    return [{ role: 'user', content: `${SUMMARY_PREFIX}, made to save space.]\nsummary of the earlier turns` }];
  });
  try {
    const next = await maybeCompact('b_mc_guard', hist, { force: true });
    assert.equal(next.length, items.length, 'returns the original items, not the compacted form');
    assert.ok(!next.some((it: any) => String(it.content ?? '').includes('summary of the earlier turns')), 'no summary in the returned history');
    assert.equal(archiveRows('b_mc_guard', gen).length, 0, 'nothing archived');
    const after = (db.prepare('SELECT item FROM llm_items WHERE bot_id=? AND generation=? ORDER BY idx').all('b_mc_guard', gen) as any[]).map((r) => r.item);
    assert.deepEqual(after.slice(0, items.length), before, 'llm_items not rewritten by maybeCompact');
    assert.ok(!after.some((it) => String(it).includes('summary of the earlier turns')), 'the compacted summary was never written');
  } finally {
    setCompactorForTests(null);
  }
});

// ---------- appendHistory ----------

test('appendHistory sets created_at on llm_items', () => {
  seedBot('b_ah1');
  const gen = getBotRow('b_ah1').generation;
  appendHistory('b_ah1', [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }]);
  const rows = db.prepare('SELECT created_at FROM llm_items WHERE bot_id=? AND generation=? ORDER BY idx').all('b_ah1', gen) as any[];
  assert.equal(rows.length, 2);
  for (const r of rows) assert.ok(Number.isInteger(r.created_at) && r.created_at > 0);
});

// ---------- deleteConversation ----------

test('deleteConversation removes the archive rows of a non-open generation, and an archive-only generation is deletable', () => {
  seedBot('b_dc1');
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)').run(
    'b_dc1',
    2,
    1,
    1,
    'message',
    JSON.stringify({ type: 'message', role: 'user', text: 'an old plankton question' }),
    now()
  );
  insertArchive('b_dc1', 2, 0, 'user', 'an old plankton question');
  const res = deleteConversation('b_dc1', 2);
  assert.equal(res.ok, true);
  assert.equal(archiveRows('b_dc1', 2).length, 0);

  insertArchive('b_dc1', 3, 0, 'tool_result', 'a lone narwhal result');
  const res2 = deleteConversation('b_dc1', 3);
  assert.equal(res2.ok, true);
  assert.equal(archiveRows('b_dc1', 3).length, 0);
  const fts = db.prepare("SELECT count(*) AS n FROM history_archive_fts WHERE history_archive_fts MATCH '\"narwhal*\"'").get() as any;
  assert.equal(fts.n, 0);
});
