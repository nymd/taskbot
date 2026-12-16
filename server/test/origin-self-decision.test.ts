import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { policyFor, selfDecision } from '../src/agent/tools.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

function seed(id: string, hidden = 0) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(`u_${id}`, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,hidden) VALUES (?,?,?,?,?,?)')
    .run(id, `u_${id}`, 'B', t, t, hidden);
}

test('selfDecision: risky built-ins ask, subagent control blocks, reads allow', () => {
  seed('b_sd1');
  for (const t of ['shell', 'computer_click', 'open_browser', 'save_file', 'remember', 'create_objective', 'create_routine']) {
    assert.equal(selfDecision('b_sd1', t, {}), 'ask', t);
  }
  for (const t of ['spawn_subagent', 'message_subagent', 'stop_subagent']) {
    assert.equal(selfDecision('b_sd1', t, {}), 'block', t);
  }
  assert.equal(selfDecision('b_sd1', 'read_webpage', {}), 'allow');
  assert.equal(selfDecision('b_sd1', 'recall', {}), 'allow');
  assert.equal(selfDecision('b_sd1', 'COMPOSIO_SEARCH_TOOLS', {}), 'allow');
  assert.equal(selfDecision('b_sd1', 'COMPOSIO_GET_TOOL_SCHEMAS', {}), 'allow');
  // A tool that is not a built-in, a COMPOSIO_* meta-tool, or an allowlisted read asks.
  assert.equal(selfDecision('b_sd1', 'GMAIL_SEND_EMAIL', {}), 'ask');
});

test('selfDecision multi-execute: only one clean list of strictly read-only slugs is safe', () => {
  seed('b_sd2');
  assert.equal(selfDecision('b_sd2', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [] }), 'ask');
  assert.equal(selfDecision('b_sd2', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: '' }, { tool_slug: 'GMAIL_FETCH_EMAILS' }] }), 'ask');
  assert.equal(
    selfDecision('b_sd2', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }], actions: [{ tool_slug: 'GMAIL_SEND_EMAIL' }] }),
    'ask',
  );
  assert.equal(selfDecision('b_sd2', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }] }), 'ask');
  assert.equal(selfDecision('b_sd2', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ slug: 'GMAIL_GET_MESSAGE' }, { name: '' }] }), 'ask');
  // A single list of strictly read-only slugs runs without asking.
  assert.equal(selfDecision('b_sd2', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }] }), 'allow');
});
test('selfDecision: a blocked policy blocks; an always_allow policy never allows', () => {
  seed('b_sd3');
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run('u_b_sd3', 'GMAIL_SEND_EMAIL', 'blocked');
  assert.equal(selfDecision('b_sd3', 'GMAIL_SEND_EMAIL', {}), 'block');
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run('u_b_sd3', 'GMAIL_FETCH_EMAILS', 'always_allow');
  assert.equal(selfDecision('b_sd3', 'GMAIL_FETCH_EMAILS', {}), 'ask');
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run('u_b_sd3', 'GMAIL_FETCH_EMAILS', 'blocked');
  assert.equal(
    selfDecision('b_sd3', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }] }),
    'block',
  );
  db.prepare('DELETE FROM policies WHERE user_id=?').run('u_b_sd3');
});

test('policyFor self: always_allow on GMAIL_SEND_EMAIL still asks, and names send in the title', () => {
  seed('b_sd4');
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run('u_b_sd4', 'GMAIL_SEND_EMAIL', 'always_allow');
  const self = policyFor('u_b_sd4', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }, { tool_slug: 'GMAIL_SEND_EMAIL' }] }, { origin: 'self', botId: 'b_sd4' });
  assert.equal(self.decision, 'ask');
  assert.ok(self.title.includes('GMAIL_SEND_EMAIL'), self.title);
  assert.ok(!self.title.includes('GMAIL_FETCH_EMAILS'), self.title);
  assert.equal(self.keys.length, 0, 'self approvals store no policy keys');
  const user = policyFor('u_b_sd4', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }, { tool_slug: 'GMAIL_SEND_EMAIL' }] }, { origin: 'user', botId: 'b_sd4' });
  assert.equal(user.decision, 'allow', 'the same batch on Always allow stays allowed for user turns');
  db.prepare('DELETE FROM policies WHERE user_id=?').run('u_b_sd4');
});

test('policyFor self: an ask on a hidden bot becomes a block', () => {
  seed('b_sd5', 1);
  const r = policyFor('u_b_sd5', 'shell', { command: 'ls' }, { origin: 'self', botId: 'b_sd5' });
  assert.equal(r.decision, 'block');
  const allow = policyFor('u_b_sd5', 'read_webpage', {}, { origin: 'self', botId: 'b_sd5' });
  assert.equal(allow.decision, 'allow');
});

test('policyFor without an origin argument behaves as before', () => {
  seed('b_sd6');
  assert.equal(policyFor('u_b_sd6', 'read_webpage', {}).decision, 'allow');
});
