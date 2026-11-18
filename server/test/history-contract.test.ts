import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now, rebuildRowsFtsIfStale } from '../src/db.js';

function makeBot(id: string) {
  const t = now();
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

function insertRow(botId: string, generation: number, seq: number, kind: string, body: any) {
  const t = now();
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)').run(
    botId,
    generation,
    seq,
    seq,
    kind,
    JSON.stringify(body),
    t
  );
}

const ftsRows = (match: string) =>
  db.prepare("SELECT rowid, text, bot_id, generation, seq FROM rows_fts WHERE rows_fts MATCH ?").all(match) as any[];

test('history archive tables, index, FTS tables and triggers exist', () => {
  const cols = (db.prepare('PRAGMA table_info(history_archive)').all() as any[]).map((c) => c.name);
  for (const col of ['id', 'bot_id', 'generation', 'ord', 'kind', 'name', 'call_id', 'text', 'at', 'archived_at']) {
    assert.ok(cols.includes(col), `history_archive.${col}`);
  }
  const llmCols = (db.prepare('PRAGMA table_info(llm_items)').all() as any[]).map((c) => c.name);
  assert.ok(llmCols.includes('created_at'));

  const master = db.prepare("SELECT type, name FROM sqlite_master WHERE name IN (?,?,?,?,?,?,?,?)").all(
    'history_archive_pos',
    'history_archive_fts',
    'rows_fts',
    'history_archive_ai',
    'history_archive_ad',
    'rows_fts_ai',
    'rows_fts_au',
    'rows_fts_ad'
  ) as any[];
  const byName = new Map(master.map((r) => [r.name, r.type]));
  assert.equal(byName.get('history_archive_pos'), 'index');
  assert.equal(byName.get('history_archive_fts'), 'table');
  assert.equal(byName.get('rows_fts'), 'table');
  for (const trig of ['history_archive_ai', 'history_archive_ad', 'rows_fts_ai', 'rows_fts_au', 'rows_fts_ad']) {
    assert.equal(byName.get(trig), 'trigger', trig);
  }
});

test('final chat messages are indexed by the rows_fts triggers', () => {
  makeBot('b_hc1');
  insertRow('b_hc1', 3, 1, 'message', { type: 'message', role: 'user', text: 'deploy the staging cluster' });
  const hits = ftsRows('"stag"*');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].bot_id, 'b_hc1');
  assert.equal(hits[0].generation, 3);
  assert.equal(hits[0].seq, 1);
  assert.match(hits[0].text, /deploy the staging cluster/);
});

test('streaming messages are not indexed until finalized, and deletes remove them', () => {
  makeBot('b_hc2');
  insertRow('b_hc2', 1, 1, 'message', { type: 'message', role: 'assistant', text: 'half a thought about zebras', streaming: true });
  assert.equal(ftsRows('"zebra*"').length, 0);

  db.prepare("UPDATE rows SET body=? WHERE bot_id='b_hc2' AND generation=1 AND seq=1").run(
    JSON.stringify({ type: 'message', role: 'assistant', text: 'a finished thought about wombats', streaming: false })
  );
  const hits = ftsRows('"wombat*"');
  assert.equal(hits.length, 1);
  assert.equal(ftsRows('"zebra*"').length, 0);
  assert.equal((db.prepare("SELECT count(*) AS n FROM rows_fts WHERE rowid=(SELECT rowid FROM rows WHERE bot_id='b_hc2' AND generation=1 AND seq=1)").get() as any).n, 1);

  db.prepare("DELETE FROM rows WHERE bot_id='b_hc2' AND generation=1 AND seq=1").run();
  assert.equal(ftsRows('"wombat*"').length, 0);
});

test('tool-call rows are not indexed', () => {
  makeBot('b_hc3');
  insertRow('b_hc3', 1, 1, 'tool-call', { type: 'tool-call', name: 'shell', args: 'grep for escalators', text: 'escalator maintenance' });
  assert.equal(ftsRows('"escalator*"').length, 0);
});

test('history_archive rows are indexed and removed by its triggers', () => {
  makeBot('b_hc4');
  const t = now();
  const info = db
    .prepare('INSERT INTO history_archive(bot_id,generation,ord,kind,name,call_id,text,at,archived_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('b_hc4', 2, 0, 'user', '', null, 'reboot the postgres replica', t, t);
  const found = db
    .prepare('SELECT ha.bot_id, ha.generation, ha.ord FROM history_archive_fts f JOIN history_archive ha ON ha.id=f.rowid WHERE history_archive_fts MATCH ?')
    .all('"replica*"') as any[];
  assert.equal(found.length, 1);
  assert.equal(found[0].bot_id, 'b_hc4');
  assert.equal(found[0].generation, 2);
  assert.equal(found[0].ord, 0);

  db.prepare('DELETE FROM history_archive WHERE id=?').run(info.lastInsertRowid);
  assert.equal((db.prepare("SELECT count(*) AS n FROM history_archive_fts WHERE history_archive_fts MATCH '\"replica*\"'").get() as any).n, 0);
});

test('rebuildRowsFtsIfStale rebuilds a wiped index once and then reports it fresh', () => {
  makeBot('b_hc5');
  insertRow('b_hc5', 7, 1, 'message', { type: 'message', role: 'user', text: 'order fifty orange widgets' });
  insertRow('b_hc5', 7, 2, 'message', { type: 'message', role: 'assistant', text: 'ordering fifty orange widgets now' });
  insertRow('b_hc5', 7, 3, 'message', { type: 'message', role: 'assistant', text: 'still streaming about pineapples', streaming: true });
  insertRow('b_hc5', 7, 4, 'tool-call', { type: 'tool-call', name: 'shop', text: 'widgets' });

  db.exec('DELETE FROM rows_fts');
  assert.equal(ftsRows('"widget*"').length, 0);

  assert.equal(rebuildRowsFtsIfStale(), true);
  const hits = ftsRows('"widget*"');
  assert.equal(hits.length, 2);
  assert.equal(ftsRows('"pineapple*"').length, 0);
  assert.equal((db.prepare("SELECT count(*) AS n FROM rows_fts WHERE bot_id='b_hc5' AND generation=7").get() as any).n, 2);
  assert.equal(rebuildRowsFtsIfStale(), false);
});
