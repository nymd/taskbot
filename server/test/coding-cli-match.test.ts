import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { initSubagents } from '../src/agent/subagents.js';
import { setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { mentionsCodingAgentCli, policyFor } from '../src/agent/tools.js';

initSubagents();
setComposioToolsForTests(async () => []);
setModelCallForTests(null);

const trueCases = [
  'claude -p x',
  '/usr/local/bin/claude',
  'npx @openai/codex',
  "cl'a'ude -p x",
  'c\\laude',
  'co""dex exec',
  'bash -c "claude -p hi"',
  '~/.claude/local/claude -p x',
  'ls ~/.claude; claude',
  "eval $'\\n'claude -p x",
  'echo hi"claude"',
];
for (const c of trueCases) test(`mentionsCodingAgentCli is true for ${JSON.stringify(c)}`, () => {
  assert.equal(mentionsCodingAgentCli(c), true);
});

const falseCases = [
  'cat ~/.claude/settings.json',
  'ls /root/.codex',
  'ls -la .claude/',
  'cat claude_notes.txt',
  'echo codexdata',
  'ls',
];
for (const c of falseCases) test(`mentionsCodingAgentCli is false for ${JSON.stringify(c)}`, () => {
  assert.equal(mentionsCodingAgentCli(c), false);
});

test('policyFor asks for cl\'a\'ude -p x in routine origin', () => {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_b3_cli', 'b3_cli@example.test', 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b3_cli', 'u_b3_cli', 'B', t, t);
  const r = policyFor('u_b3_cli', 'shell', { command: "cl'a'ude -p x" }, { origin: 'routine', botId: 'b3_cli' });
  assert.equal(r.decision, 'ask');
  db.prepare('DELETE FROM policies').run();
  db.prepare('DELETE FROM permission_rules').run();
});
