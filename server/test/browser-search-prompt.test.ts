import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { systemPrompt } from '../src/agent/prompt.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

const t0 = now();
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u-bs', 'bs@example.test', 'BS', t0);
db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at,parent_bot_id,hidden) VALUES (?,?,?,?,?,NULL,?)').run('bs-bot', 'u-bs', 'BS Bot', t0, t0, 0);

const composioSaved = env.composioKey;
env.composioKey = '';
test.after(() => {
  env.composioKey = composioSaved;
});

test('systemPrompt prefers search_web/read_webpage over clicking through pages', async () => {
  const a = await systemPrompt('u-bs', 'bs-bot');
  const b = await systemPrompt('u-bs', 'bs-bot');
  assert.equal(a, b);
  assert.ok(a.includes('Prefer search_web and read_webpage to clicking through pages'));
  assert.ok(a.includes('retry through your own browser where available'));
  const lines = a.split('\n');
  const preferIdx = lines.findIndex((l) => l.startsWith('- Prefer search_web and read_webpage'));
  const parallelIdx = lines.findIndex((l) => l.startsWith('- Work in parallel'));
  assert.ok(preferIdx !== -1 && parallelIdx !== -1);
  assert.ok(preferIdx < parallelIdx);
});
