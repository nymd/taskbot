import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { getLive, setLive } from '../src/store.js';
import { systemPrompt } from '../src/agent/prompt.js';
import { memoriesForPrompt } from '../src/agent/memory.js';
import { MAX_SUBAGENTS, createSubagent, initSubagents } from '../src/agent/subagents.js';
import { TOOLS } from '../src/agent/tools.js';
import type { ToolCtx } from '../src/agent/tools.js';

initSubagents();

const t0 = now();
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u-sp', 'sp@example.test', 'SP', t0);
for (const [id, name, hidden] of [['sp-bot', 'Main Bot', 0], ['sp-visible', 'Helper Bot', 0], ['sp-hidden', 'Hidden Bot', 1]] as const) {
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at,parent_bot_id,hidden) VALUES (?,?,?,?,?,NULL,?)').run(id, 'u-sp', name, t0, t0, hidden);
}

const composioSaved = env.composioKey;
env.composioKey = '';
test.after(() => {
  env.composioKey = composioSaved;
  for (const id of db.prepare("SELECT id FROM bots WHERE parent_bot_id=?").all('sp-bot') as any[]) setLive(id, { isRunning: false });
});

test('systemPrompt is stable between calls and drops Current time', async () => {
  const a = await systemPrompt('u-sp', 'sp-bot');
  const b = await systemPrompt('u-sp', 'sp-bot');
  assert.equal(a, b);
  assert.ok(!a.includes('Current time:'));
  assert.ok(a.includes('- Work in parallel.'));
  assert.ok(a.includes('Never fetch web pages with curl, wget or python in the shell'));
  assert.match(a.split('\n').at(-1)!, /^Current date: \d{4}-\d{2}-\d{2}T\d{2}:00 UTC/);
});

test('style rules ask for occasional progress on long tasks', async () => {
  const a = await systemPrompt('u-sp', 'sp-bot');
  assert.ok(a.includes('about every 5 or 6 steps'));
  assert.ok(!a.includes("Don't narrate tool use step by step; report outcomes."));
});

test('memoriesForPrompt scores only human messages', () => {
  const insert = (id: string, at: number) => db.prepare("INSERT INTO memories(id,bot_id,text,created_at) VALUES (?,?,?,?)").run(id, 'sp-bot', id === 'sp-mem-human' ? 'prefers zephyr zulu zebra summaries' : 'zephyr zulu zebra zulu', at);
  try {
    insert('sp-mem-bot', t0);
    insert('sp-mem-human', t0 + 1);
    const rows = (botId: string, seq: number, body: object, at: number) =>
      db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)")
        .run(botId, 1, seq, 0, 'message', JSON.stringify(body), at);
    rows('sp-bot', 1, { type: 'message', role: 'user', text: 'please send a zephyr zulu zebra summary' }, t0 + 2);
    rows('sp-bot', 2, { type: 'message', role: 'user', text: 'more zephyr zulu zulu zulu zulu', from: { kind: 'bot', id: 'sp-visible', name: 'Helper Bot' } }, t0 + 3);
    const r = memoriesForPrompt('sp-bot', 40);
    assert.deepEqual(r.lines, ['- prefers zephyr zulu zebra summaries']);
  } finally {
    db.prepare("DELETE FROM rows WHERE bot_id='sp-bot' AND kind='message'").run();
    db.prepare("DELETE FROM memories WHERE bot_id='sp-bot'").run();
  }
});

test('createSubagent evicts the oldest idle subagent at the cap', () => {
  const sub = (i: number) => createSubagent('sp-bot', `goal ${i}`, `sub ${i}`);
  const ids = [sub(1), sub(2), sub(3), sub(4)].map((s) => s.id);
  const ts = [1000, 2000, 3000, 4000];
  ids.forEach((id, i) => db.prepare('UPDATE bots SET created_at=? WHERE id=?').run(ts[i], id));
  try {
    const fifth = createSubagent('sp-bot', 'goal 5', 'sub 5');
    const remaining = (db.prepare('SELECT id FROM bots WHERE parent_bot_id=? AND hidden=1 ORDER BY created_at, rowid').all('sp-bot') as any[]).map((r) => r.id);
    assert.equal(remaining.length, MAX_SUBAGENTS);
    assert.ok(!remaining.includes(ids[0]));
    assert.ok(remaining.includes(fifth.id));
  } finally {
    for (const r of db.prepare('SELECT id FROM bots WHERE parent_bot_id=?').all('sp-bot') as any[]) {
      db.prepare('DELETE FROM bots WHERE id=?').run(r.id);
      setLive(r.id, { isRunning: false });
    }
  }
});

test('createSubagent refuses when every subagent is running', () => {
  const subs = [1, 2, 3, 4].map((i) => createSubagent('sp-bot', `goal ${i}`, `sub ${i}`).id);
  try {
    for (const id of subs) setLive(id, { isRunning: true });
    assert.throws(() => createSubagent('sp-bot', 'goal 5'), /subagents running; wait for one to finish or stop one first/);
    assert.equal(getLive(subs[0]).isRunning, true);
  } finally {
    for (const r of db.prepare('SELECT id FROM bots WHERE parent_bot_id=?').all('sp-bot') as any[]) {
      db.prepare('DELETE FROM bots WHERE id=?').run(r.id);
      setLive(r.id, { isRunning: false });
    }
  }
});

test('createSubagent never evicts a subagent waiting on approval or a pending turn', () => {
  const ids = [1, 2, 3, 4].map((i) => createSubagent('sp-bot', `goal ${i}`, `sub ${i}`).id);
  const ts = [1000, 2000, 3000, 4000];
  ids.forEach((id, i) => db.prepare('UPDATE bots SET created_at=? WHERE id=?').run(ts[i], id));
  db.prepare("INSERT INTO pending_turns(bot_id,state) VALUES (?, '{}')").run(ids[0]);
  setLive(ids[1], { isRunning: false, awaiting: { reason: 'x', since: 1 } });
  try {
    const fifth = createSubagent('sp-bot', 'goal 5', 'sub 5');
    const remaining = (db.prepare('SELECT id FROM bots WHERE parent_bot_id=? AND hidden=1 ORDER BY created_at, rowid').all('sp-bot') as any[]).map((r) => r.id);
    assert.equal(remaining.length, MAX_SUBAGENTS);
    assert.ok(remaining.includes(ids[0]));
    assert.ok(remaining.includes(ids[1]));
    assert.ok(!remaining.includes(ids[2]));
    assert.ok(remaining.includes(fifth.id));
  } finally {
    for (const id of ids) db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
    for (const r of db.prepare('SELECT id FROM bots WHERE parent_bot_id=?').all('sp-bot') as any[]) {
      db.prepare('DELETE FROM bots WHERE id=?').run(r.id);
      setLive(r.id, { isRunning: false, awaiting: null });
    }
  }
});

test('createSubagent refuses when every subagent is waiting', () => {
  const ids = [1, 2, 3, 4].map((i) => createSubagent('sp-bot', `goal ${i}`, `sub ${i}`).id);
  try {
    for (const id of ids.slice(0, 2)) db.prepare("INSERT INTO pending_turns(bot_id,state) VALUES (?, '{}')").run(id);
    for (const id of ids.slice(2)) setLive(id, { isRunning: false, awaiting: { reason: 'x', since: 1 } });
    assert.throws(() => createSubagent('sp-bot', 'goal 5'), /subagents running; wait for one to finish or stop one first/);
    assert.equal((db.prepare('SELECT COUNT(*) n FROM bots WHERE parent_bot_id=? AND hidden=1').get('sp-bot') as any).n, MAX_SUBAGENTS);
  } finally {
    for (const id of ids) db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
    for (const r of db.prepare('SELECT id FROM bots WHERE parent_bot_id=?').all('sp-bot') as any[]) {
      db.prepare('DELETE FROM bots WHERE id=?').run(r.id);
      setLive(r.id, { isRunning: false, awaiting: null });
    }
  }
});

test('memoriesForPrompt counts voice user messages like human ones', () => {
  try {
    db.prepare("INSERT INTO memories(id,bot_id,text,created_at) VALUES (?,?,?,?)").run('sp-mem-voice', 'sp-bot', 'prefers zephyr zulu zebra summaries', t0);
    db.prepare("INSERT INTO memories(id,bot_id,text,created_at) VALUES (?,?,?,?)").run('sp-mem-other', 'sp-bot', 'likes mango smoothies', t0 + 1);
    db.prepare("INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)")
      .run('sp-bot', 1, 1, 0, 'message', JSON.stringify({ type: 'message', role: 'user', text: 'please send a zephyr zulu zebra summary', from: { kind: 'voice', id: 'c1', name: 'Voice call' } }), t0 + 2);
    const r = memoriesForPrompt('sp-bot', 40);
    assert.deepEqual(r.lines, ['- prefers zephyr zulu zebra summaries']);
  } finally {
    db.prepare("DELETE FROM rows WHERE bot_id='sp-bot' AND kind='message'").run();
    db.prepare("DELETE FROM memories WHERE bot_id='sp-bot'").run();
  }
});

test('send_to_bot asks for bot_name without throwing and lists only visible bots', async () => {
  const tool = TOOLS.find((t) => t.name === 'send_to_bot')!;
  const ctx = { userId: 'u-sp', botId: 'sp-bot', depth: 0, enqueueBotMessage: () => {} } as unknown as ToolCtx;
  const res = await tool.impl({ message: 'x' }, ctx);
  assert.ok(String(res.output).startsWith('bot_name is required. Team:'));
  assert.ok(String(res.output).includes('Helper Bot'));
  assert.ok(!String(res.output).includes('Hidden Bot'));
});

test('spawn_subagent description mentions the rolling cap', () => {
  const d = TOOLS.find((t) => t.name === 'spawn_subagent')!.description!;
  assert.ok(d.includes(`Up to ${MAX_SUBAGENTS} at a time`));
  assert.ok(!d.includes('Max 4'));
});
