import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { api } from '../src/routes.js';
import { voiceApi } from '../src/voice.js';
import { initChannels } from '../src/channels.js';
import { fireCheckin, setSelfEnqueueForTests } from '../src/proactive.js';
import { appendRow } from '../src/store.js';

initChannels();

const app = new Hono().route('/api', api).route('/api/voice', voiceApi);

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

const cookie = (id: string) => `taskbot_session=tok_u_${id}`;
const t0 = now();

function makeChannel(userId: string, threadId: string) {
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,label,hidden,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(threadId, userId, 'Topic', 'Channel', 1, 0, t0, t0);
  db.prepare('INSERT OR REPLACE INTO channels(id,user_id,name,slug,icon,color,purpose,thread_bot_id,greeting_pending,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(`chn_${threadId}`, userId, 'Topic', `chn-${threadId}`, 'topic', 'blue', '', threadId, 0, t0, t0);
}

afterEach(() => {
  mock.restoreAll();
  setSelfEnqueueForTests(null);
  for (const table of ['channels', 'tasks', 'approvals', 'inbox_items', 'routines', 'memories', 'shared_memories', 'pending_turns', 'screens', 'rows', 'llm_items', 'bots', 'users']) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
});

test('voice conversation search skips channel threads and their descendants', async () => {
  seed('b_cs', true);
  makeChannel('u_b_cs', 'b_cs_thread');
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run('b_cs_child', 'u_b_cs', 'Child', 'b_cs_thread', t0, t0);
  appendRow('b_cs', 'message', { type: 'message', role: 'assistant', text: 'SECRET_MAIN mentions widget' });
  appendRow('b_cs_thread', 'message', { type: 'message', role: 'assistant', text: 'SECRET_CHANNEL mentions widget' });
  appendRow('b_cs_child', 'message', { type: 'message', role: 'assistant', text: 'SECRET_CHILD mentions widget' });

  const res = await app.request('/api/voice/tool', {
    method: 'POST',
    headers: { cookie: cookie('b_cs'), 'content-type': 'application/json' },
    body: JSON.stringify({ botId: 'b_cs', name: 'search_conversations', args: { query: 'widget', scope: 'everything' } }),
  });
  assert.equal(res.status, 200);
  const out = String((await res.json() as any).output);
  assert.ok(out.includes('SECRET_MAIN'), out);
  assert.ok(!out.includes('SECRET_CHANNEL'), out);
  assert.ok(!out.includes('SECRET_CHILD'), out);
});

test('voice conversation search from a channel finds only its channel, for any scope', async () => {
  seed('b_cs2', true);
  makeChannel('u_b_cs2', 'b_cs2_thread');
  appendRow('b_cs2', 'message', { type: 'message', role: 'assistant', text: 'MAIN_ONLY mentions widget' });
  appendRow('b_cs2_thread', 'message', { type: 'message', role: 'assistant', text: 'CHANNEL mentions widget' });

  const res = await app.request('/api/voice/tool', {
    method: 'POST',
    headers: { cookie: cookie('b_cs2'), 'content-type': 'application/json' },
    body: JSON.stringify({ botId: 'b_cs2_thread', name: 'search_conversations', args: { query: 'widget', scope: 'this_chat' } }),
  });
  assert.equal(res.status, 200);
  const out = String((await res.json() as any).output);
  assert.ok(out.includes('CHANNEL'), out);
  assert.ok(!out.includes('MAIN_ONLY'), out);

  const res2 = await app.request('/api/voice/tool', {
    method: 'POST',
    headers: { cookie: cookie('b_cs2'), 'content-type': 'application/json' },
    body: JSON.stringify({ botId: 'b_cs2_thread', name: 'search_conversations', args: { query: 'widget', scope: 'everything' } }),
  });
  const out2 = String((await res2.json() as any).output);
  assert.ok(out2.includes('CHANNEL'), out2);
  assert.ok(!out2.includes('MAIN_ONLY'), out2);
});

test('a channel call with scope everything still finds its own row past 40 newer main-chat rows', async () => {
  seed('b_cs3', true);
  makeChannel('u_b_cs3', 'b_cs3_thread');
  appendRow('b_cs3_thread', 'message', { type: 'message', role: 'assistant', text: 'OLDEST_CHANNEL hit needle' });
  for (let i = 0; i < 45; i++) {
    appendRow('b_cs3', 'message', { type: 'message', role: 'assistant', text: `main noise ${i} hit needle` });
  }

  const res = await app.request('/api/voice/tool', {
    method: 'POST',
    headers: { cookie: cookie('b_cs3'), 'content-type': 'application/json' },
    body: JSON.stringify({ botId: 'b_cs3_thread', name: 'search_conversations', args: { query: 'needle', scope: 'everything' } }),
  });
  assert.equal(res.status, 200);
  const out = String((await res.json() as any).output);
  assert.ok(out.includes('OLDEST_CHANNEL'), `the channel row was found: ${out}`);
});

test('check-in excludes pending approvals and needs_input tasks from channel bots', () => {
  seed('b_ci', true);
  makeChannel('u_b_ci', 'b_ci_thread');
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,parent_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .run('b_ci_child', 'u_b_ci', 'Child', 'b_ci_thread', t0, t0);
  db.prepare("INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)")
    .run('ap_ci', 'b_ci_child', 1, 'c_ci', 'shell', 'pending', t0);
  db.prepare("INSERT INTO approvals(id,bot_id,row_seq,call_id,tool,status,created_at) VALUES (?,?,?,?,?,?,?)")
    .run('ap_ci_main', 'b_ci', 1, 'c_ci2', 'shell', 'pending', t0);
  db.prepare("INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,?,?,?)")
    .run('t_ci', 'b_ci_child', 'Channel task', 'needs_input', t0, t0);
  db.prepare("INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,?,?,?)")
    .run('t_ci_main', 'b_ci', 'Main task', 'needs_input', t0, t0);

  const seen: string[] = [];
  setSelfEnqueueForTests((botId, text) => {
    seen.push(text);
    return true;
  });
  const result = fireCheckin('u_b_ci', 0, true);
  assert.equal(result, 'sent');
  assert.equal(seen.length, 1);
  const text = seen[0];
  assert.ok(text.includes('Main task'), text);
  assert.ok(!text.includes('Channel task'), text);
  assert.ok(text.includes('Pending approvals: B'), text);
  assert.equal(text.match(/shell/g)?.length, 1, `the channel thread approval leaked into the check-in: ${text}`);
});
