import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { appendHistory, appendRow, loadHistory } from '../src/store.js';
import { initSubagents } from '../src/agent/subagents.js';
import { initRooms } from '../src/agent/rooms.js';
import { setFullPause, setPaused } from '../src/agent/origin.js';
import { sweepConversationTitles, setTitleGenerator } from '../src/conversation-titles.js';
import { consolidateBot, maybeCompact, setConsolidateLlmForTests, setSummaryLlmForTests } from '../src/agent/memory.js';
import { delegationsTick, setRunnerForTests, type Runner } from '../src/delegations.js';
import { ComputerError } from '../src/computer-types.js';

// The title sweep filters on bots.hidden / bots.kind; make sure those columns exist.
initSubagents();
initRooms();

const AT = Date.parse('2026-06-01T00:00:00.000Z');

function seedUser(userId: string): void {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, userId, t);
}

function seedBot(botId: string, userId: string): void {
  const t = now();
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(botId, userId, botId, 0, t, t);
}

function seedGen(botId: string, generation: number, msgs: { role: 'user' | 'assistant'; text: string }[], at: number): void {
  db.prepare('UPDATE bots SET generation=?, next_seq=1 WHERE id=?').run(generation, botId);
  for (const m of msgs) appendRow(botId, 'message', { type: 'message', role: m.role, text: m.text });
  db.prepare('UPDATE rows SET created_at=? WHERE bot_id=? AND generation=?').run(at, botId, generation);
}

const getTitle = (botId: string, generation: number): string | null =>
  (db.prepare('SELECT title FROM conversation_titles WHERE bot_id=? AND generation=?').get(botId, generation) as any)?.title ?? null;

function seedMemoryMessages(botId: string, at: number): void {
  const gen = (db.prepare('SELECT generation FROM bots WHERE id=?').get(botId) as any).generation;
  db.prepare(`INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(botId, gen, 1, 1, 'message', JSON.stringify({ type: 'message', role: 'user', text: 'I actually like tea, not coffee.' }), at);
  db.prepare(`INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(botId, gen, 2, 2, 'message', JSON.stringify({ type: 'message', role: 'user', text: 'Also, I work at Acme Corp.' }), at);
}

function seedRow(id: string, userId: string): void {
  db.prepare(
    `INSERT INTO delegations(id,user_id,bot_id,origin,executor,project,brief,status,result,started_at,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, userId, null, 'user', 'codex', '', 'brief', 'running', '', AT, AT, AT);
}

const row = (id: string) => db.prepare('SELECT * FROM delegations WHERE id=?').get(id) as any;
const inboxItems = (id: string) => db.prepare('SELECT * FROM inbox_items WHERE dedupe_key=?').all(`delegation:${id}`) as any[];

interface Call { userId: string; command: string }
let calls: Call[];
let handler: (call: Call) => { output: string; exit_code: number } | Promise<{ output: string; exit_code: number }>;

const recordRunner: Runner = async (userId, command) => {
  const call: Call = { userId, command };
  calls.push(call);
  return handler(call);
};

const pollCalls = () => calls.filter((c) => c.command.includes('tail -c 20000'));
const killCalls = () => calls.filter((c) => c.command.includes('/cancel'));

beforeEach(() => {
  calls = [];
  handler = () => ({ output: '0\n---\ndone', exit_code: 0 });
  setRunnerForTests(recordRunner);
  db.prepare('DELETE FROM delegations').run();
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM conversation_titles').run();
  db.prepare('DELETE FROM rows').run();
  db.prepare('DELETE FROM memories').run();
  db.prepare('DELETE FROM memory_jobs').run();
  db.prepare('DELETE FROM autonomy_settings').run();
});

afterEach(() => {
  setRunnerForTests(null);
  setTitleGenerator(null);
  setConsolidateLlmForTests(null);
  setSummaryLlmForTests(null);
});

// ---------- titles ----------

test('titles: a fully paused user is not titled and does not use up the candidate limit', async () => {
  const at = now();
  const calls: string[] = [];
  setTitleGenerator(async (input) => { calls.push(input); return 'Titled'; });

  for (let i = 0; i < 20; i++) {
    seedUser(`u_fp_t${i}`);
    seedBot(`b_fp_t${i}`, `u_fp_t${i}`);
    seedGen(`b_fp_t${i}`, 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }], at - 3_600_000 - i * 1000);
    setFullPause(`u_fp_t${i}`, true);
  }
  seedUser('u_fp_live');
  seedBot('b_fp_live', 'u_fp_live');
  seedGen('b_fp_live', 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }], at - 60_000);

  await sweepConversationTitles(at);
  assert.equal(getTitle('b_fp_live', 1), 'Titled', 'the unpaused user is still titled');
  assert.equal(calls.length, 1, 'the paused users cost no model call');
  for (let i = 0; i < 20; i++) assert.equal(getTitle(`b_fp_t${i}`, 1), null);
});

test('titles: setPaused alone changes nothing; a resume titles the conversation', async () => {
  const at = now();
  setTitleGenerator(async () => 'Titled');
  seedUser('u_fp_p');
  seedBot('b_fp_p', 'u_fp_p');
  seedGen('b_fp_p', 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }], at - 60_000);

  setPaused('u_fp_p', true);
  await sweepConversationTitles(at);
  assert.equal(getTitle('b_fp_p', 1), 'Titled', 'the self-work pause does not hold titles');

  setFullPause('u_fp_p', true);
  const b2 = 'b_fp_p2';
  seedBot(b2, 'u_fp_p');
  seedGen(b2, 1, [{ role: 'user', text: 'a' }, { role: 'assistant', text: 'b' }, { role: 'user', text: 'c' }], at - 60_000);
  await sweepConversationTitles(at);
  assert.equal(getTitle(b2, 1), null, 'a full pause holds the title');

  setFullPause('u_fp_p', false);
  await sweepConversationTitles(at);
  assert.equal(getTitle(b2, 1), 'Titled', 'after resume the title is made');
});

// ---------- memory ----------

test('consolidateBot: a fully paused user is left alone and consolidated after resume', async () => {
  const t = now();
  seedUser('u_fp_m');
  seedBot('b_fp_m', 'u_fp_m');
  seedMemoryMessages('b_fp_m', t - 2000);
  seedUser('u_fp_m2');
  seedBot('b_fp_m2', 'u_fp_m2');
  seedMemoryMessages('b_fp_m2', t - 2000);
  let llmCalls = 0;
  setConsolidateLlmForTests(async () => { llmCalls++; return '{"memories":[{"text":"User likes tea"}]}'; });

  setFullPause('u_fp_m', true);
  const res = await consolidateBot('b_fp_m', { upTo: t });
  assert.deepEqual(res, { added: [], skipped: 0, considered: 0 });
  assert.equal(llmCalls, 0, 'a paused user makes no model call');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM memory_jobs WHERE bot_id=?').get('b_fp_m') as any).n, 0, 'no memory_jobs row is written');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM memories WHERE bot_id=?').get('b_fp_m') as any).n, 0);

  const other = await consolidateBot('b_fp_m2', { upTo: t });
  assert.deepEqual(other.added, ['User likes tea'], 'another user is consolidated while the first is paused');
  assert.equal(llmCalls, 1, 'the other user still costs a model call');

  setPaused('u_fp_m', true);
  setFullPause('u_fp_m', false);
  const after = await consolidateBot('b_fp_m', { upTo: t });
  assert.deepEqual(after.added, ['User likes tea'], 'the messages are consolidated after resume');
  assert.equal(llmCalls, 2);
});

test('maybeCompact: a fully paused user keeps its history, even with force', async () => {
  seedUser('u_fp_c');
  seedBot('b_fp_c', 'u_fp_c');
  seedUser('u_fp_c2');
  seedBot('b_fp_c2', 'u_fp_c2');
  const items = Array.from({ length: 6 }, (_, i) => ({ role: 'user', content: `turn ${i + 1}: ` + 'x'.repeat(2000) }));
  appendHistory('b_fp_c', items);
  const loaded = loadHistory('b_fp_c');
  appendHistory('b_fp_c2', items);
  const otherLoaded = loadHistory('b_fp_c2');
  let summaryCalls = 0;
  setSummaryLlmForTests(async () => { summaryCalls++; return 'a summary'; });

  setFullPause('u_fp_c', true);
  assert.equal(await maybeCompact('b_fp_c', loaded, { limit: 4000 }), loaded, 'a paused history is untouched');
  assert.equal(await maybeCompact('b_fp_c', loaded, { force: true, limit: 4000 }), loaded, 'force does not compact a paused history');
  assert.equal(summaryCalls, 0, 'no model call for a paused user');

  const other = await maybeCompact('b_fp_c2', otherLoaded, { limit: 4000 });
  assert.notEqual(other, otherLoaded, 'another user is compacted while the first is paused');
  assert.equal(summaryCalls, 1, 'the other user still costs a model call');

  setPaused('u_fp_c', true);
  setFullPause('u_fp_c', false);
  const next = await maybeCompact('b_fp_c', loaded, { limit: 4000 });
  assert.notEqual(next, loaded, 'after resume the history is compacted');
  assert.equal(summaryCalls, 2);
});

// ---------- delegations ----------

test('delegationsTick: a paused user run is killed, not left running; another user still polls', async () => {
  seedUser('u_fp_d');
  seedRow('d_fp_paused', 'u_fp_d');
  setFullPause('u_fp_d', true);
  seedUser('u_fp_d2');
  seedRow('d_fp_live', 'u_fp_d2');
  handler = (call) => (call.command.includes('/cancel') ? { output: '', exit_code: 0 } : call.userId === 'u_fp_d' ? { output: 'none\n---\n', exit_code: 0 } : { output: '0\n---\ndone', exit_code: 0 });

  await delegationsTick(AT);

  const paused = row('d_fp_paused');
  assert.equal(paused.status, 'failed');
  assert.equal(paused.result, 'cancelled by pause');
  assert.equal(killCalls().length, 1, 'the paused run is killed');
  assert.equal(pollCalls().length, 2, 'the paused run is only read for its exit file');
  assert.equal(row('d_fp_live').status, 'review', 'the unpaused user run is polled to a result');
  assert.equal(inboxItems('d_fp_paused').length, 1, 'the paused kill files the usual item');
  assert.equal(inboxItems('d_fp_paused')[0].title, 'codex run failed');
});

test('delegationsTick: a resume during the poll spares the run', async () => {
  seedUser('u_fp_v');
  seedRow('d_fp_v', 'u_fp_v');
  setFullPause('u_fp_v', true);
  handler = (call) => {
    if (call.command.includes('/cancel')) return { output: '', exit_code: 0 };
    setFullPause('u_fp_v', false);
    return { output: 'none\n---\n', exit_code: 0 };
  };

  await delegationsTick(AT);

  assert.equal(row('d_fp_v').status, 'running', 'the run the user resumed is left running');
  assert.equal(row('d_fp_v').result, '');
  assert.equal(killCalls().length, 0, 'the resume is seen before the kill decision');
  assert.equal(inboxItems('d_fp_v').length, 0);
});

test('delegationsTick: a paused run that already exited is recorded, not killed', async () => {
  seedUser('u_fp_x');
  seedRow('d_fp_x', 'u_fp_x');
  setFullPause('u_fp_x', true);
  handler = (call) => (call.command.includes('/cancel') ? { output: '', exit_code: 0 } : { output: '3\n---\nthe build broke', exit_code: 0 });

  await delegationsTick(AT);

  assert.equal(row('d_fp_x').status, 'failed');
  assert.equal(row('d_fp_x').result, 'the build broke');
  assert.equal(killCalls().length, 0, 'a finished run is not killed');
  assert.equal(inboxItems('d_fp_x')[0].title, 'codex run failed');
});

test('delegationsTick: a failed kill leaves the paused run for the next tick', async () => {
  seedUser('u_fp_k');
  seedRow('d_fp_k', 'u_fp_k');
  setFullPause('u_fp_k', true);
  let attempt = 0;
  handler = (call) => {
    if (!call.command.includes('/cancel')) return { output: 'none\n---\n', exit_code: 0 };
    attempt++;
    return { output: '', exit_code: attempt > 1 ? 0 : 1 };
  };

  await delegationsTick(AT);
  assert.equal(row('d_fp_k').status, 'running', 'a failed kill leaves the row running');
  assert.equal(killCalls().length, 1);
  assert.equal(inboxItems('d_fp_k').length, 0);

  await delegationsTick(AT);
  assert.equal(row('d_fp_k').status, 'failed');
  assert.equal(row('d_fp_k').result, 'cancelled by pause');
  assert.equal(inboxItems('d_fp_k').length, 1);
});

test('delegationsTick: a paused run whose computer is gone fails as gone', async () => {
  seedUser('u_fp_g');
  seedRow('d_fp_g', 'u_fp_g');
  setFullPause('u_fp_g', true);
  handler = (call) => {
    if (call.command.includes('/cancel')) throw new ComputerError(404, 'not_found', 'no computer');
    return { output: 'none\n---\n', exit_code: 0 };
  };

  await delegationsTick(AT);
  assert.equal(row('d_fp_g').status, 'failed');
  assert.equal(row('d_fp_g').result, 'the computer this ran on no longer exists');
  assert.equal(inboxItems('d_fp_g').length, 1);
});

test('delegationsTick: setPaused alone still polls a running row', async () => {
  seedUser('u_fp_s');
  seedRow('d_fp_s', 'u_fp_s');
  setPaused('u_fp_s', true);

  await delegationsTick(AT);
  assert.equal(row('d_fp_s').status, 'review', 'the self-work pause does not stop a delegated run');
  assert.equal(pollCalls().length, 1);
  assert.equal(killCalls().length, 0);
});

test('delegationsTick: a call that arrives while ticking makes one more pass', async () => {
  seedUser('u_fp_r');
  seedRow('d_fp_r1', 'u_fp_r');
  let inserted = false;
  handler = () => {
    if (!inserted) { inserted = true; seedRow('d_fp_r2', 'u_fp_r'); void delegationsTick(AT); }
    return { output: '0\n---\ndone', exit_code: 0 };
  };

  await delegationsTick(AT);
  assert.equal(row('d_fp_r1').status, 'review');
  assert.equal(row('d_fp_r2').status, 'review', 'the row inserted mid-pass is handled by the extra pass');
});