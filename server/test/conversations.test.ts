import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import {
  appendRow,
  appendHistory,
  clearConversation,
  listRows,
  loadHistory,
  getBotRow,
  getLive,
  setLive,
} from '../src/store.js';
import { listConversations, openConversation, deleteConversation } from '../src/conversations.js';
import { hub } from '../src/lib/hub.js';
import { runInBotQueue } from '../src/agent/loop.js';
import { setVoiceCallForTest } from '../src/voice.js';

function seedBot(userId: string, botId: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, userId, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, botId, 0, t, t);
}

const msg = (role: 'user' | 'assistant', text: string, from?: unknown) =>
  from ? { type: 'message', role, text, from } : { type: 'message', role, text };

const maxCreated = (botId: string, gen: number) =>
  (db.prepare('SELECT MAX(created_at) m FROM rows WHERE bot_id=? AND generation=?').get(botId, gen) as any).m;

// ---------- 1. list ----------

test('list: two generations newest first, fallback titles, stored title, lastActivityAt', () => {
  seedBot('u_l1', 'b_l1');
  appendRow('b_l1', 'message', msg('user', '  Find me   a lamp\n under $50 '));
  appendRow('b_l1', 'message', msg('assistant', 'ok'));
  clearConversation('b_l1');
  appendRow('b_l1', 'message', msg('user', 'Hello'));

  let list = listConversations('b_l1');
  assert.equal(list.length, 2);
  assert.equal(list[0].generation, 2);
  assert.equal(list[0].current, true);
  assert.equal(list[0].messageCount, 1);
  assert.equal(list[0].fallbackTitle, 'Hello');
  assert.equal(list[0].title, null);
  assert.equal(list[1].generation, 1);
  assert.equal(list[1].current, false);
  assert.equal(list[1].messageCount, 2);
  assert.equal(list[1].fallbackTitle, 'Find me a lamp under $50');

  db.prepare('INSERT OR REPLACE INTO conversation_titles(bot_id,generation,title,created_at) VALUES (?,?,?,?)').run('b_l1', 1, 'Lamp hunt', now());
  list = listConversations('b_l1');
  const g1 = list.find((s) => s.generation === 1)!;
  assert.equal(g1.title, 'Lamp hunt');
  assert.equal(g1.fallbackTitle, 'Find me a lamp under $50');

  for (const s of list) assert.equal(s.lastActivityAt, maxCreated('b_l1', s.generation));
});

test('list: caps at 100 entries and always keeps the current generation', () => {
  seedBot('u_cap', 'b_cap');
  const base = now();
  const ins = db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)');
  db.transaction(() => {
    for (let g = 1; g <= 105; g++) ins.run('b_cap', g, 1, 0, 'message', JSON.stringify(msg('user', `gen ${g}`)), base + g);
    db.prepare('UPDATE bots SET generation = 1, next_seq = 2 WHERE id=?').run('b_cap');
  })();

  const list = listConversations('b_cap');
  assert.equal(list.length, 100);
  assert.ok(list.some((s) => s.generation === 1), 'current generation 1 must be included');
});

// ---------- 2. list title rules ----------

test('list: 120-char user message truncates fallbackTitle to 80 chars plus ellipsis', () => {
  seedBot('u_len', 'b_len');
  appendRow('b_len', 'message', msg('user', 'a'.repeat(120)));
  const s = listConversations('b_len')[0];
  assert.equal(s.fallbackTitle, `${'a'.repeat(80)}…`);
  assert.equal(s.fallbackTitle.length, 81);
});

test('list: a user message with a `from` field is skipped for the title', () => {
  seedBot('u_from', 'b_from');
  appendRow('b_from', 'message', msg('user', 'routed by routine', { kind: 'routine', id: 'r1', name: 'Daily' }));
  appendRow('b_from', 'message', msg('user', 'the human typed this'));
  const s = listConversations('b_from')[0];
  assert.equal(s.fallbackTitle, 'the human typed this');
});

test('list: a generation with only an assistant message uses that text', () => {
  seedBot('u_asst', 'b_asst');
  appendRow('b_asst', 'message', msg('assistant', 'here is your answer'));
  const s = listConversations('b_asst')[0];
  assert.equal(s.fallbackTitle, 'here is your answer');
});

test('list: an empty current generation shows New conversation with zero messages', () => {
  seedBot('u_empty', 'b_empty');
  appendRow('b_empty', 'message', msg('user', 'first'));
  clearConversation('b_empty');
  const list = listConversations('b_empty');
  const cur = list.find((s) => s.current)!;
  assert.equal(cur.fallbackTitle, 'New conversation');
  assert.equal(cur.messageCount, 0);
  assert.equal(cur.current, true);
});

test('list: an old generation holding only a non-message row is not listed', () => {
  seedBot('u_notice', 'b_notice');
  appendRow('b_notice', 'notice', { type: 'notice', text: 'just a notice' });
  clearConversation('b_notice');
  const list = listConversations('b_notice');
  assert.ok(!list.some((s) => s.generation === 1), 'a generation with no messages is not listed');
  assert.ok(list.some((s) => s.generation === 2 && s.current), 'the current generation is always listed');
});

// ---------- 3. open ----------

test('open: switches to an older generation, rewinds next_seq, emits switched', () => {
  seedBot('u_open', 'b_open');
  appendRow('b_open', 'message', msg('user', 'one'));
  appendRow('b_open', 'message', msg('assistant', 'two'));
  appendRow('b_open', 'message', msg('user', 'three'));
  appendHistory('b_open', [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }]);
  clearConversation('b_open');
  appendRow('b_open', 'message', msg('user', 'current gen two'));
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)').run(
    'b_open', 1, 5, 0, 'message', JSON.stringify(msg('user', 'gap filler')), now(),
  );

  const events: any[] = [];
  const off = hub.subscribe('u_open', (ev) => events.push(ev));
  try {
    const res = openConversation('b_open', 1);
    assert.deepEqual(res, { ok: true, value: { generation: 1 } });
    const b = getBotRow('b_open');
    assert.equal(b.generation, 1);
    assert.equal(b.next_seq, 6);

    const rows = listRows('b_open');
    assert.deepEqual(rows.map((r) => r.seq), [1, 2, 3, 5]);
    assert.ok(rows.every((r) => r.generation === 1));

    const hist = loadHistory('b_open');
    assert.equal(hist.length, 2);

    const next = appendRow('b_open', 'message', msg('user', 'after switch'));
    assert.equal(next.generation, 1);
    assert.equal(next.seq, 6);

    assert.ok(events.some((e) => e.type === 'switched' && e.botId === 'b_open' && e.generation === 1));
  } finally {
    off();
  }
});

// ---------- 4. open guards ----------

function botWithTwoGens(userId: string, botId: string) {
  seedBot(userId, botId);
  appendRow(botId, 'message', msg('user', 'old gen one'));
  clearConversation(botId);
  appendRow(botId, 'message', msg('user', 'current gen two'));
}

test('open: refuses while the bot is busy', async () => {
  botWithTwoGens('u_busy', 'b_busy');
  let release!: () => void;
  const running = runInBotQueue('b_busy', () => new Promise<void>((r) => { release = r; }));
  await Promise.resolve();
  try {
    const res = openConversation('b_busy', 1);
    assert.equal(res.ok, false);
    assert.equal((res as any).status, 409);
    assert.equal((res as any).error, 'Stop the bot before switching conversations.');
    assert.equal(getBotRow('b_busy').generation, 2);
  } finally {
    release();
    await running;
  }
});

test('open: refuses when a pending approval turn exists', () => {
  botWithTwoGens('u_pend', 'b_pend');
  db.prepare('INSERT OR REPLACE INTO pending_turns(bot_id,state) VALUES (?,?)').run('b_pend', '{}');
  const res = openConversation('b_pend', 1);
  assert.equal(res.ok, false);
  assert.equal((res as any).status, 409);
  assert.equal((res as any).error, 'Answer or dismiss the pending approval first.');
  assert.equal(getBotRow('b_pend').generation, 2);
});

test('open: refuses when live state is awaiting the user', () => {
  botWithTwoGens('u_await', 'b_await');
  setLive('b_await', { awaiting: { reason: 'approval', since: now() } });
  try {
    assert.ok(getLive('b_await').awaiting);
    const res = openConversation('b_await', 1);
    assert.equal(res.ok, false);
    assert.equal((res as any).status, 409);
    assert.equal((res as any).error, 'Answer or dismiss the pending approval first.');
    assert.equal(getBotRow('b_await').generation, 2);
  } finally {
    setLive('b_await', { awaiting: null });
  }
});

test('open: refuses during a voice call', () => {
  botWithTwoGens('u_voice', 'b_voice');
  setVoiceCallForTest('b_voice', true);
  try {
    const res = openConversation('b_voice', 1);
    assert.equal(res.ok, false);
    assert.equal((res as any).status, 409);
    assert.equal((res as any).error, 'End the voice call before switching conversations.');
    assert.equal(getBotRow('b_voice').generation, 2);
  } finally {
    setVoiceCallForTest('b_voice', false);
  }
});

test('open: refuses when the current generation has a pending question card', () => {
  botWithTwoGens('u_q', 'b_q');
  appendRow('b_q', 'card', { type: 'card', card: 'question', question: 'Pick one', options: [], status: 'pending' } as any);
  const res = openConversation('b_q', 1);
  assert.equal(res.ok, false);
  assert.equal((res as any).status, 409);
  assert.equal((res as any).error, 'Answer the open question first.');
  assert.equal(getBotRow('b_q').generation, 2);
});

test('open: opening the current generation is a no-op with no switched event', () => {
  botWithTwoGens('u_cur', 'b_cur');
  const events: any[] = [];
  const off = hub.subscribe('u_cur', (ev) => events.push(ev));
  try {
    const res = openConversation('b_cur', 2);
    assert.deepEqual(res, { ok: true, value: { generation: 2 } });
    assert.ok(!events.some((e) => e.type === 'switched'));
  } finally {
    off();
  }
});

test('open: a generation with no message row is 404', () => {
  botWithTwoGens('u_404', 'b_404');
  const res = openConversation('b_404', 99);
  assert.equal(res.ok, false);
  assert.equal((res as any).status, 404);
});

test('open: a generation that exists only for another bot is 404', () => {
  seedBot('u_other', 'b_other');
  appendRow('b_other', 'message', msg('user', 'other bot gen one'));
  seedBot('u_mine', 'b_mine');
  clearConversation('b_mine'); // current generation 2, no generation-1 rows for this bot
  appendRow('b_mine', 'message', msg('user', 'current gen two'));
  const res = openConversation('b_mine', 1);
  assert.equal(res.ok, false);
  assert.equal((res as any).status, 404);
});

test('open: a generation whose only rows are a notice is 404', () => {
  seedBot('u_nt', 'b_nt');
  appendRow('b_nt', 'notice', { type: 'notice', text: 'only a notice' });
  clearConversation('b_nt');
  const res = openConversation('b_nt', 1);
  assert.equal(res.ok, false);
  assert.equal((res as any).status, 404);
});

// ---------- 5. unique new generation ----------

test('clearConversation after open never reuses an existing generation', () => {
  botWithTwoGens('u_uniq', 'b_uniq');
  appendHistory('b_uniq', [{ role: 'user', content: 'gen two item' }]);
  const open = openConversation('b_uniq', 1);
  assert.equal(open.ok, true);
  clearConversation('b_uniq');
  assert.equal(getBotRow('b_uniq').generation, 3);

  const gen2Rows = (db.prepare('SELECT seq FROM rows WHERE bot_id=? AND generation=2').all('b_uniq') as any[]).map((r) => r.seq);
  assert.ok(gen2Rows.length > 0, 'generation 2 rows must survive');
  const gen2Llm = (db.prepare('SELECT idx FROM llm_items WHERE bot_id=? AND generation=2').all('b_uniq') as any[]).map((r) => r.idx);
  assert.equal(gen2Llm.length, 1);

  const curRows = listRows('b_uniq');
  assert.equal(curRows.length, 0, 'generation 3 must not show generation 2 rows');
});

// ---------- 6. delete ----------

test('delete: removes rows, llm_items, compactions and titles for a non-current generation', () => {
  botWithTwoGens('u_del', 'b_del');
  appendHistory('b_del', [{ role: 'user', content: 'gen one item' }]);
  db.prepare('INSERT INTO compactions(bot_id,generation,method,items_before,items_after,chars_before,chars_after,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('b_del', 1, 'summarize', 5, 2, 100, 40, now());
  db.prepare('INSERT OR REPLACE INTO conversation_titles(bot_id,generation,title,created_at) VALUES (?,?,?,?)').run('b_del', 1, 'Old title', now());

  const res = deleteConversation('b_del', 1);
  assert.deepEqual(res, { ok: true, value: null });

  assert.equal(db.prepare('SELECT COUNT(*) c FROM rows WHERE bot_id=? AND generation=1').get('b_del')!.c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM llm_items WHERE bot_id=? AND generation=1').get('b_del')!.c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM compactions WHERE bot_id=? AND generation=1').get('b_del')!.c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM conversation_titles WHERE bot_id=? AND generation=1').get('b_del')!.c, 0);

  assert.ok(db.prepare('SELECT 1 x FROM rows WHERE bot_id=? AND generation=2').get('b_del'));
  assert.ok(!listConversations('b_del').some((s) => s.generation === 1));
});

test('delete: refuses to delete the current generation, even when empty', () => {
  seedBot('u_delcur', 'b_delcur');
  appendRow('b_delcur', 'message', msg('user', 'something'));
  clearConversation('b_delcur'); // current generation 2 is empty
  const res = deleteConversation('b_delcur', 2);
  assert.equal(res.ok, false);
  assert.equal((res as any).status, 409);
  assert.equal((res as any).error, "Can't delete the open conversation.");
  assert.ok(db.prepare('SELECT 1 x FROM rows WHERE bot_id=? AND generation=1').get('b_delcur'));
});

test('delete: a generation with no rows and no llm_items is 404', () => {
  botWithTwoGens('u_del404', 'b_del404');
  const res = deleteConversation('b_del404', 99);
  assert.equal(res.ok, false);
  assert.equal((res as any).status, 404);
});

test('delete: a non-current generation with only a notice row can be deleted', () => {
  seedBot('u_delnotice', 'b_delnotice');
  appendRow('b_delnotice', 'notice', { type: 'notice', text: 'only a notice' });
  clearConversation('b_delnotice');
  const res = deleteConversation('b_delnotice', 1);
  assert.deepEqual(res, { ok: true, value: null });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM rows WHERE bot_id=? AND generation=1').get('b_delnotice')!.c, 0);
});

test('delete: a non-current generation with only llm_items can be deleted', () => {
  seedBot('u_delllm', 'b_delllm');
  appendRow('b_delllm', 'message', msg('user', 'gen one'));
  appendHistory('b_delllm', [{ role: 'user', content: 'item' }]);
  clearConversation('b_delllm');
  db.prepare('DELETE FROM rows WHERE bot_id=? AND generation=1').run('b_delllm');
  assert.ok(db.prepare('SELECT 1 x FROM llm_items WHERE bot_id=? AND generation=1').get('b_delllm'));
  const res = deleteConversation('b_delllm', 1);
  assert.deepEqual(res, { ok: true, value: null });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM llm_items WHERE bot_id=? AND generation=1').get('b_delllm')!.c, 0);
});
