import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { initChannels } from '../src/channels.js';
import { fireCheckin, setSelfEnqueueForTests } from '../src/proactive.js';
import { appendRow } from '../src/store.js';

initChannels();

const t0 = now();

function seed(id: string, primary = false): string {
  const t = now();
  const userId = `u_${id}`;
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${id}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,instructions,effort,avatar_shape,avatar_color,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(id, userId, 'B', '', 'medium', 'star', 'red', primary ? 1 : 0, t, t);
  db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(id);
  return `taskbot_session=tok_${userId}`;
}

function makeChannel(userId: string, threadId: string) {
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,label,hidden,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(threadId, userId, 'Topic', 'Channel', 1, 0, t0, t0);
  db.prepare('INSERT OR REPLACE INTO channels(id,user_id,name,slug,icon,color,purpose,thread_bot_id,greeting_pending,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(`chn_${threadId}`, userId, 'Topic', `chn-${threadId}`, 'topic', 'blue', '', threadId, 0, t0, t0);
}

afterEach(() => {
  setSelfEnqueueForTests(null);
  for (const table of ['channels', 'tasks', 'approvals', 'inbox_items', 'routines', 'memories', 'shared_memories', 'pending_turns', 'screens', 'rows', 'llm_items', 'bots', 'users']) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
});

test('a recent user message only in a channel does not postpone the main check-in', () => {
  seed('b_ck1', true);
  makeChannel('u_b_ck1', 'b_ck1_thread');
  appendRow('b_ck1_thread', 'message', { type: 'message', role: 'user', text: 'chatting in a channel' });

  const sent: string[] = [];
  setSelfEnqueueForTests((botId) => {
    sent.push(botId);
    return true;
  });
  assert.equal(fireCheckin('u_b_ck1'), 'sent');
  assert.equal(sent.length, 1);
});

test('a recent user message in a channel thread helper does not postpone the main check-in', () => {
  seed('b_ck2', true);
  makeChannel('u_b_ck2', 'b_ck2_thread');
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run('b_ck2_child', 'u_b_ck2', 'Child', 'b_ck2_thread', t0, t0);
  appendRow('b_ck2_child', 'message', { type: 'message', role: 'user', text: 'chatting below a channel thread' });

  const sent: string[] = [];
  setSelfEnqueueForTests((botId) => {
    sent.push(botId);
    return true;
  });
  assert.equal(fireCheckin('u_b_ck2'), 'sent');
  assert.equal(sent.length, 1);
});

test('a recent user message to a main bot still skips the main check-in', () => {
  seed('b_ck3', true);
  appendRow('b_ck3', 'message', { type: 'message', role: 'user', text: 'chatting in the main chat' });

  const sent: string[] = [];
  setSelfEnqueueForTests((botId) => {
    sent.push(botId);
    return true;
  });
  assert.equal(fireCheckin('u_b_ck3'), 'skipped');
  assert.equal(sent.length, 0);
});