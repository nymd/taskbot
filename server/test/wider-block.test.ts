import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { policyFor } from '../src/agent/tools.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

function freshUser(tag: string): { userId: string; botId: string } {
  const userId = `uw_${tag}`;
  const botId = `bw_${tag}`;
  const t = now();
  db.prepare('INSERT OR REPLACE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'U', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(botId, userId, 'B', t, t);
  db.prepare('DELETE FROM permission_rules WHERE user_id=?').run(userId);
  db.prepare('DELETE FROM policies WHERE user_id=?').run(userId);
  return { userId, botId };
}

// An always_allow rule lifts the base ask so the wider blocked-row re-check in policyFor runs.
function allowRule(userId: string) {
  const id = `pw_${userId}_${Math.random().toString(36).slice(2)}`;
  db.prepare('INSERT INTO permission_rules(id,user_id,slug,account,recipient,mode,unattended,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, userId, 'GMAIL_SEND_EMAIL', '*', 'alice@x.test', 'always_allow', 0, now());
}

after(() => {
  db.prepare("DELETE FROM permission_rules WHERE user_id LIKE 'uw_%'").run();
  db.prepare("DELETE FROM policies WHERE user_id LIKE 'uw_%'").run();
});

const call = (account?: string) => ({
  tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', ...(account ? { account } : {}), arguments: { recipient_email: 'alice@x.test' } }],
});

test('a blocked row for a slug that only looks similar does not block: _ is escaped in the LIKE', () => {
  const u = freshUser('nearmiss');
  allowRule(u.userId);
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(u.userId, 'GMAILXSEND_EMAIL@work', 'blocked');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', call('work'), { origin: 'user', botId: u.botId });
  assert.equal(r.decision, 'allow');
});

test('a blocked GMAIL_SEND_EMAIL@work row blocks a call with account work', () => {
  const u = freshUser('exact');
  allowRule(u.userId);
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(u.userId, 'GMAIL_SEND_EMAIL@work', 'blocked');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', call('work'), { origin: 'user', botId: u.botId });
  assert.equal(r.decision, 'block');
});

test('the same blocked row also blocks a call addressed by connected-account id', () => {
  const u = freshUser('ca');
  allowRule(u.userId);
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(u.userId, 'GMAIL_SEND_EMAIL@work', 'blocked');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', call('ca_123'), { origin: 'user', botId: u.botId });
  assert.equal(r.decision, 'block');
});