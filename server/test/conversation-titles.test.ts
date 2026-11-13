import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { appendRow } from '../src/store.js';
import { runInBotQueue } from '../src/agent/loop.js';
import { initSubagents } from '../src/agent/subagents.js';
import { initRooms } from '../src/agent/rooms.js';
import { sweepConversationTitles, setTitleGenerator, cleanTitle } from '../src/conversation-titles.js';
import { listConversations } from '../src/conversations.js';

// The sweep filters on bots.hidden / bots.kind; make sure those columns exist.
initSubagents();
initRooms();

function seedUser(userId: string, botId: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, botId, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, botId, 0, t, t);
}

/** Switch the bot to `generation` and append the given messages as that generation's rows. */
function seedGen(botId: string, generation: number, msgs: { role: 'user' | 'assistant'; text: string }[]) {
  db.prepare('UPDATE bots SET generation=?, next_seq=1 WHERE id=?').run(generation, botId);
  for (const m of msgs) appendRow(botId, 'message', { type: 'message', role: m.role, text: m.text });
  db.prepare('UPDATE rows SET created_at=? WHERE bot_id=? AND generation=?').run(now(), botId, generation);
}

const setAge = (botId: string, generation: number, at: number) =>
  db.prepare('UPDATE rows SET created_at=? WHERE bot_id=? AND generation=?').run(at, botId, generation);

const getTitle = (botId: string, generation: number): string | null =>
  (db.prepare('SELECT title FROM conversation_titles WHERE bot_id=? AND generation=?').get(botId, generation) as any)?.title ?? null;

afterEach(() => {
  setTitleGenerator(null);
  db.prepare('DELETE FROM conversation_titles').run();
  db.prepare('DELETE FROM rows').run();
});

test('qualifies at 3 messages, titles once, not again', async () => {
  const b = 'b_t1';
  seedUser('u_t1', b);
  const at = now();
  const calls: string[] = [];
  setTitleGenerator(async (input) => { calls.push(input); return 'Trip to Lisbon'; });

  seedGen(b, 1, [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'yo' }]);
  setAge(b, 1, at - 60_000);
  await sweepConversationTitles(at);
  assert.equal(calls.length, 0, 'two messages must not qualify');
  assert.equal(getTitle(b, 1), null);

  appendRow(b, 'message', { type: 'message', role: 'user', text: 'plan a trip' });
  setAge(b, 1, at - 60_000);
  await sweepConversationTitles(at);
  assert.equal(calls.length, 1, 'three messages must qualify');
  assert.equal(getTitle(b, 1), 'Trip to Lisbon');

  await sweepConversationTitles(at);
  assert.equal(calls.length, 1, 'a titled conversation must not be retitled');
});

test('input is the first 6 messages, each cut to 400 chars', async () => {
  const b = 'b_t2';
  seedUser('u_t2', b);
  const at = now();
  let received = '';
  setTitleGenerator(async (input) => { received = input; return 'Title'; });

  const long = 'x'.repeat(600);
  seedGen(b, 1, [
    { role: 'user', text: 'one' },
    { role: 'assistant', text: 'two' },
    { role: 'user', text: long },
    { role: 'assistant', text: 'four' },
    { role: 'user', text: 'five' },
    { role: 'assistant', text: 'six' },
    { role: 'user', text: 'seven' },
    { role: 'assistant', text: 'eight' },
  ]);
  setAge(b, 1, at - 60_000);
  await sweepConversationTitles(at);

  const lines = received.split('\n');
  assert.equal(lines.length, 6, 'only the first 6 messages are sent');
  assert.equal(lines[0], 'user: one');
  assert.equal(lines[1], 'assistant: two');
  assert.equal(lines[2], `user: ${'x'.repeat(400)}`, 'text cut to 400 chars');
  assert.equal(lines[5], 'assistant: six');
});

test('busy bot is skipped until released; recent bot is skipped', async () => {
  const b = 'b_t3';
  seedUser('u_t3', b);
  const at = now();
  const calls: string[] = [];
  setTitleGenerator(async (input) => { calls.push(input); return 'Done'; });
  seedGen(b, 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }]);
  setAge(b, 1, at - 60_000);

  let release!: () => void;
  const held = runInBotQueue(b, () => new Promise<void>((r) => { release = r; }));
  try {
    await sweepConversationTitles(at);
    assert.equal(calls.length, 0, 'a busy bot must be skipped');
  } finally {
    release();
    await held;
    await new Promise((r) => setTimeout(r, 0));
  }
  await sweepConversationTitles(at);
  assert.equal(calls.length, 1, 'after release the bot is titled');

  // recency: newest row 5s before `at` is skipped; 10s or more after it is titled.
  const b2 = 'b_t3b';
  seedUser('u_t3b', b2);
  seedGen(b2, 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }]);
  setAge(b2, 1, at - 5_000);
  await sweepConversationTitles(at);
  assert.equal(getTitle(b2, 1), null, 'a conversation active 5s ago is too recent');
  await sweepConversationTitles(at + 10_000);
  assert.equal(getTitle(b2, 1), 'Done', 'a conversation idle 10s or more is titled');
});

test('failure backs off for 10 minutes; empty reply is a failure', async () => {
  const b = 'b_t4';
  seedUser('u_t4', b);
  const at = now();
  let calls = 0;
  setTitleGenerator(async () => { calls++; throw new Error('boom'); });
  seedGen(b, 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }]);
  setAge(b, 1, at - 60_000);

  await sweepConversationTitles(at);
  assert.equal(calls, 1);
  assert.equal(getTitle(b, 1), null, 'a thrown generator stores nothing');

  setTitleGenerator(async () => { calls++; return 'Works'; });
  await sweepConversationTitles(at + 9 * 60_000);
  assert.equal(calls, 1, 'within the backoff window the generator is not called');

  await sweepConversationTitles(at + 11 * 60_000);
  assert.equal(calls, 2, 'after the backoff window the generator runs again');
  assert.equal(getTitle(b, 1), 'Works');

  // empty reply counts as a failure
  const b2 = 'b_t4b';
  seedUser('u_t4b', b2);
  setTitleGenerator(async () => '   ');
  seedGen(b2, 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }]);
  setAge(b2, 1, at - 60_000);
  await sweepConversationTitles(at);
  assert.equal(getTitle(b2, 1), null, 'an empty cleaned title stores nothing');
});

test('titles oldest first, at most one per sweep', async () => {
  const order: string[] = [];
  setTitleGenerator(async (input) => { order.push(input.split('\n')[0]); return 'T'; });

  // three qualifying generations across two bots, distinct last activity
  seedUser('u_t5', 'b_t5a');
  seedUser('u_t5', 'b_t5b');
  const at = now();
  seedGen('b_t5a', 1, [{ role: 'user', text: 'oldest' }, { role: 'assistant', text: 'x' }, { role: 'user', text: 'x' }]);
  seedGen('b_t5b', 1, [{ role: 'user', text: 'middle' }, { role: 'assistant', text: 'x' }, { role: 'user', text: 'x' }]);
  seedGen('b_t5a', 2, [{ role: 'user', text: 'newest' }, { role: 'assistant', text: 'x' }, { role: 'user', text: 'x' }]);
  setAge('b_t5a', 1, at - 300_000);
  setAge('b_t5b', 1, at - 200_000);
  setAge('b_t5a', 2, at - 100_000);

  await sweepConversationTitles(at);
  assert.equal(order.length, 1, 'a sweep titles at most one conversation');
  assert.equal(order[0], 'user: oldest', 'the oldest conversation is titled first');

  await sweepConversationTitles(at);
  await sweepConversationTitles(at);
  assert.deepEqual(order, ['user: oldest', 'user: middle', 'user: newest'], 'oldest conversation first across sweeps');

  // 7 qualifying generations: a single sweep still titles only one
  const b = 'b_t5c';
  seedUser('u_t5c', b);
  for (let g = 1; g <= 7; g++) {
    seedGen(b, g, [{ role: 'user', text: `m${g}` }, { role: 'assistant', text: 'x' }, { role: 'user', text: 'x' }]);
    setAge(b, g, at - 1_000_000 + g * 1000);
  }
  await sweepConversationTitles(at);
  const titled = (db.prepare('SELECT COUNT(*) n FROM conversation_titles WHERE bot_id=?').get(b) as any).n;
  assert.equal(titled, 1, 'a sweep titles at most one conversation');
});

test('cleanTitle', () => {
  assert.equal(cleanTitle('"Plan a trip to Lisbon."\nextra'), 'Plan a trip to Lisbon');
  assert.equal(cleanTitle('Title: Fix my   router'), 'Fix my router');
  assert.equal(cleanTitle('x'.repeat(100)).length, 80);
  assert.equal(cleanTitle(''), '');
  assert.equal(cleanTitle('   \n'), '');
});

test('the stored title is returned by listConversations', async () => {
  const b = 'b_t7';
  seedUser('u_t7', b);
  const at = now();
  setTitleGenerator(async () => 'Fix my router');
  seedGen(b, 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }]);
  setAge(b, 1, at - 60_000);
  await sweepConversationTitles(at);

  const convs = listConversations(b);
  const gen1 = convs.find((c) => c.generation === 1);
  assert.ok(gen1, 'generation 1 is listed');
  assert.equal(gen1!.title, 'Fix my router');
});

test('a generation recreated during the model call is not titled', async () => {
  const b = 'b_t8';
  seedUser('u_t8', b);
  const at = now();
  setTitleGenerator(async () => {
    // the conversation is cleared and rebuilt under the same generation number mid-call
    db.prepare('DELETE FROM rows WHERE bot_id=? AND generation=1').run(b);
    db.prepare('UPDATE bots SET generation=1, next_seq=1 WHERE id=?').run(b);
    appendRow(b, 'message', { type: 'message', role: 'user', text: 'fresh a' });
    appendRow(b, 'message', { type: 'message', role: 'assistant', text: 'fresh b' });
    appendRow(b, 'message', { type: 'message', role: 'user', text: 'fresh c' });
    return 'Stale title';
  });
  seedGen(b, 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }]);
  setAge(b, 1, at - 60_000);
  await sweepConversationTitles(at);
  assert.equal(getTitle(b, 1), null, 'a title for a recreated generation is not stored');
});

test('hidden subagents and rooms are never titled', async () => {
  const at = now();
  setTitleGenerator(async () => 'T');

  seedUser('u_t9', 'b_t9h');
  db.prepare('UPDATE bots SET hidden=1 WHERE id=?').run('b_t9h');
  seedGen('b_t9h', 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }]);
  setAge('b_t9h', 1, at - 60_000);

  seedUser('u_t9', 'b_t9r');
  db.prepare("UPDATE bots SET kind='room' WHERE id=?").run('b_t9r');
  seedGen('b_t9r', 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }]);
  setAge('b_t9r', 1, at - 60_000);

  await sweepConversationTitles(at);
  assert.equal(getTitle('b_t9h', 1), null, 'a hidden subagent is not titled');
  assert.equal(getTitle('b_t9r', 1), null, 'a room is not titled');
});

test('any busy bot skips the whole tick', async () => {
  const at = now();
  setTitleGenerator(async () => 'T');
  seedUser('u_t10', 'b_t10');
  seedGen('b_t10', 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }]);
  setAge('b_t10', 1, at - 60_000);

  seedUser('u_t10b', 'b_t10b');
  let release!: () => void;
  const held = runInBotQueue('b_t10b', () => new Promise<void>((r) => { release = r; }));
  try {
    await sweepConversationTitles(at);
    assert.equal(getTitle('b_t10', 1), null, 'a busy bot elsewhere skips the whole tick');
  } finally {
    release();
    await held;
    await new Promise((r) => setTimeout(r, 0));
  }
  await sweepConversationTitles(at);
  assert.equal(getTitle('b_t10', 1), 'T', 'once no bot is busy the tick runs');
});
