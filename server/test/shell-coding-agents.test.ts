import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { initSubagents } from '../src/agent/subagents.js';
import { setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { mentionsCodingAgentCli, policyFor } from '../src/agent/tools.js';

initSubagents();
setComposioToolsForTests(async () => []);
setModelCallForTests(null);

function seed(id: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, `u_${id}`, 'B', t, t);
}

afterEach(() => {
  db.prepare('DELETE FROM policies').run();
  db.prepare('DELETE FROM permission_rules').run();
});

// ---------- mentionsCodingAgentCli ----------

const trueCases = [
  'nohup claude -p "fix it" &',
  'codex exec --full-auto "do it"',
  'sudo claude --version',
  'env FOO=1 claude -p x',
  'npx codex run',
  "bash -c 'claude -p x'",
  '/usr/local/bin/claude --help',
  '/opt/bin/codex --version',
  'CLAUDE -p x',
  'npx @anthropic-ai/claude-code install',
  'npm i -g @openai/codex',
  'claude',
];
for (const c of trueCases) test(`mentionsCodingAgentCli is true for ${JSON.stringify(c)}`, () => {
  assert.equal(mentionsCodingAgentCli(c), true);
});

const falseCases = [
  'cat claude_notes.txt',
  'ls codexdata',
  'echo declaude',
  'ls -la',
  'grep claude_code_v2 README.md',
  '',
];
for (const c of falseCases) test(`mentionsCodingAgentCli is false for ${JSON.stringify(c)}`, () => {
  assert.equal(mentionsCodingAgentCli(c), false);
});

// ---------- policyFor ----------

const opts = { origin: 'user' as const, botId: 'b_sa_misc' };

test('policyFor asks for nohup claude -p x & in user and routine, even with an always_allow row', () => {
  seed('b_sa_ask');
  db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,'shell','always_allow')").run('u_b_sa_ask');
  db.prepare("INSERT INTO permission_rules(id,user_id,slug,account,recipient,mode,unattended,created_at) VALUES ('pr_sa1','u_b_sa_ask','shell','*','*','always_allow',1,?)").run(now());
  for (const origin of ['user', 'routine'] as const) {
    const r = policyFor('u_b_sa_ask', 'shell', { command: 'nohup claude -p x &' }, { origin, botId: 'b_sa_ask' });
    assert.equal(r.decision, 'ask', `${origin} origin must ask`);
  }
});

test('policyFor still allows an ordinary shell command in user origin', () => {
  seed('b_sa_allow');
  const r = policyFor('u_b_sa_allow', 'shell', { command: 'ls -la' }, { origin: 'user', botId: 'b_sa_allow' });
  assert.equal(r.decision, 'allow');
});

test('policyFor still blocks a shell call naming a coding agent when a blocked row exists', () => {
  seed('b_sa_blk');
  db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,'shell','blocked')").run('u_b_sa_blk');
  const r = policyFor('u_b_sa_blk', 'shell', { command: 'claude -p x' }, { origin: 'user', botId: 'b_sa_blk' });
  assert.equal(r.decision, 'block', 'the gate must never lift a block');
});

test('policyFor leaves a self-origin shell call unchanged (asks, not the new gate)', () => {
  seed('b_sa_self');
  const r = policyFor('u_b_sa_self', 'shell', { command: 'claude -p x' }, { origin: 'self', botId: 'b_sa_self' });
  assert.equal(r.decision, 'ask');
});
