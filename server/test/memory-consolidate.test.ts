import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { getBotRow } from '../src/store.js';
import { consolidateBot, setConsolidateLlmForTests } from '../src/agent/memory.js';

function seedBot(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

function seedMessage(botId: string, seq: number, text: string, at: number) {
  const gen = getBotRow(botId).generation;
  db.prepare('INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(botId, gen, seq, seq, 'message', JSON.stringify({ type: 'message', role: 'user', text }), at);
}

test('consolidateBot: fenced JSON answer adds a learned memory', async () => {
  const id = 'b_con1';
  seedBot(id);
  const t = now();
  seedMessage(id, 1, 'I actually like tea, not coffee.', t - 2000);
  seedMessage(id, 2, 'Also, I work at Acme Corp.', t - 1000);
  setConsolidateLlmForTests(async () => 'Sure!\n```json\n{"memories":[{"text":"User likes tea"}]}\n```');
  try {
    const res = await consolidateBot(id, { upTo: t });
    assert.deepEqual(res.added, ['User likes tea']);
    assert.equal(res.skipped, 0);
    const mems = db.prepare("SELECT text, source FROM memories WHERE bot_id=? ORDER BY created_at").all(id) as any[];
    assert.equal(mems.length, 1);
    assert.equal(mems[0].text, 'User likes tea');
    assert.equal(mems[0].source, 'learned');
  } finally {
    setConsolidateLlmForTests(null);
  }
});

test('consolidateBot: prose answer logs a warning, adds nothing, and marks bad json', async () => {
  const id = 'b_con2';
  seedBot(id);
  const t = now();
  seedMessage(id, 1, 'Tell me a joke.', t - 2000);
  seedMessage(id, 2, 'Another one.', t - 1000);
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (msg: unknown) => { warns.push(String(msg)); };
  setConsolidateLlmForTests(async () => 'I could not find anything.');
  try {
    const res = await consolidateBot(id, { upTo: t });
    assert.deepEqual(res.added, []);
    assert.ok(warns.some((w) => w.includes('returned no usable JSON') && w.includes(id)), `expected a warning, got ${JSON.stringify(warns)}`);
    assert.equal((db.prepare('SELECT COUNT(*) n FROM memories WHERE bot_id=?').get(id) as any).n, 0);
    const job = db.prepare('SELECT last_result FROM memory_jobs WHERE bot_id=?').get(id) as any;
    assert.ok(job, 'memory_jobs row missing');
    assert.match(job.last_result, /"error":"bad json"/);
    assert.equal(JSON.parse(job.last_result).added, 0);
  } finally {
    setConsolidateLlmForTests(null);
    console.warn = origWarn;
  }
});
