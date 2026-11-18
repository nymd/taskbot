import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { env } from '../src/env.js';
import { TOOLS, type ToolCtx } from '../src/agent/tools.js';
import { systemPrompt } from '../src/agent/prompt.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

const t = Date.now();
db.prepare("DELETE FROM rows WHERE bot_id='b_ht1'").run();
db.prepare("DELETE FROM history_archive WHERE bot_id='b_ht1'").run();
db.prepare("DELETE FROM bots WHERE id='b_ht1'").run();
db.prepare("DELETE FROM users WHERE id='u_ht1'").run();
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_ht1', 'u_ht1@example.test', 'U', t);
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b_ht1', 'u_ht1', 'B', t, t);
db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
  .run('b_ht1', 1, 1, 1, 'message', JSON.stringify({ type: 'message', role: 'user', text: 'the staging cluster is down' }), t);
const archiveInfo = db
  .prepare('INSERT INTO history_archive(bot_id,generation,ord,kind,name,call_id,text,at,archived_at) VALUES (?,?,?,?,?,?,?,?,?)')
  .run('b_ht1', 1, 0, 'tool_result', 'read_webpage', 'call_1', 'Pricing: $49 per seat https://example.com/pricing', t, t);
const archiveId = Number(archiveInfo.lastInsertRowid);
// A message at exactly 2026-11-03 20:00 America/Vancouver local, to check the date-only `before` includes that day.
db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
  .run('b_ht1', 1, 2, 2, 'message', JSON.stringify({ type: 'message', role: 'user', text: 'staging cluster still down' }), Date.UTC(2026, 10, 3, 4, 0, 0));

const ctx = { userId: 'u_ht1', botId: 'b_ht1', depth: 0, enqueueBotMessage: () => {} } as unknown as ToolCtx;
const searchTool = TOOLS.find((x) => x.name === 'search_history')!;
const readTool = TOOLS.find((x) => x.name === 'read_history')!;

const savedTz = env.desktopTimezone;
before(() => { env.desktopTimezone = 'America/Vancouver'; });
after(() => { env.desktopTimezone = savedTz; });

test('search_history returns formatted hits', async () => {
  const r = await searchTool.impl({ query: 'staging seat' }, ctx);
  const j = JSON.parse(String(r.output));
  assert.ok(Array.isArray(j.hits) && j.hits.length > 0, 'hits present');
  const chat = j.hits.find((h: any) => h.ref === 'c:1:1')!;
  assert.equal(chat.who, 'user');
  assert.equal(chat.conversation, 'current');
  assert.match(chat.at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.ok(chat.snippet.includes('staging'));
  const arc = j.hits.find((h: any) => h.ref === `a:${archiveId}`)!;
  assert.equal(arc.who, 'tool read_webpage result');
  assert.equal(arc.conversation, 'current');
});

test('search_history no match -> note', async () => {
  const r = await searchTool.impl({ query: 'zzznotfoundzzz' }, ctx);
  const j = JSON.parse(String(r.output));
  assert.deepEqual(j.hits, []);
  assert.ok(j.note, 'note present');
});

test('search_history bad date -> parseWhen message', async () => {
  const r = await searchTool.impl({ query: 'staging', after: 'yesterday' }, ctx);
  assert.equal(String(r.output), 'Use a date like 2026-11-03 or 2026-11-03T14:00');
});

test('search_history no query and no time -> message', async () => {
  const r = await searchTool.impl({}, ctx);
  assert.equal(String(r.output), 'Give words to search for, or a time range.');
});

test('search_history after as a number does not throw a TypeError', async () => {
  const r = await searchTool.impl({ query: 'staging', after: 20261103 }, ctx);
  assert.equal(String(r.output), 'Use a date like 2026-11-03 or 2026-11-03T14:00');
});

test('search_history limit as a non-number falls back to the default of 10', async () => {
  const r = await searchTool.impl({ query: 'staging', limit: 'abc' }, ctx);
  const j = JSON.parse(String(r.output));
  assert.ok(Array.isArray(j.hits) && j.hits.length > 0 && j.hits.length <= 10, 'up to 10 hits');
});

test('search_history before date-only includes that whole day', async () => {
  const r = await searchTool.impl({ query: 'staging', before: '2026-11-03' }, ctx);
  const j = JSON.parse(String(r.output));
  assert.ok(j.hits.some((h: any) => h.ref === 'c:1:2'), 'the 2026-11-03 message is included');
});

test('read_history around a ref -> entries with a hit', async () => {
  const s = JSON.parse(String((await searchTool.impl({ query: 'staging' }, ctx)).output));
  const ref = s.hits[0].ref;
  const r = await readTool.impl({ ref }, ctx);
  const j = JSON.parse(String(r.output));
  assert.ok(Array.isArray(j.entries) && j.entries.length > 0);
  assert.ok(j.entries.some((e: any) => e.hit === true && e.ref === ref));
});

test('read_history around 0 -> one page with next_offset', async () => {
  const r = await readTool.impl({ ref: `a:${archiveId}`, around: 0 }, ctx);
  const j = JSON.parse(String(r.output));
  assert.equal(j.ref, `a:${archiveId}`);
  assert.equal(j.offset, 0);
  assert.equal(j.total, 'Pricing: $49 per seat https://example.com/pricing'.length);
  assert.equal(j.text, 'Pricing: $49 per seat https://example.com/pricing');
  assert.equal('next_offset' in j, true);
  assert.equal(j.next_offset, null);
});

test('read_history unknown ref -> Unknown ref.', async () => {
  const r = await readTool.impl({ ref: 'nope:1:1' }, ctx);
  assert.equal(String(r.output), 'Unknown ref.');
  const r2 = await readTool.impl({ ref: `a:999999`, around: 0 }, ctx);
  assert.equal(String(r2.output), 'Unknown ref.');
});

test('system prompt contains the history bullet', async () => {
  const p = await systemPrompt('u_ht1', 'b_ht1');
  assert.ok(p.includes('- Older parts of long conversations are compacted out of your context but kept. When the user refers to something you no longer see, or you need an exact detail (a number, link, name, earlier tool result), call search_history, then read_history around the best hit before answering.'));
});
