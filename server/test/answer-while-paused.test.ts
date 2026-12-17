import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { db, now } from '../src/db.js';
import { api } from '../src/routes.js';
import { appendRow } from '../src/store.js';
import { setComposioToolsForTests, setModelCallForTests } from '../src/agent/loop.js';
import { setPaused } from '../src/agent/origin.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();
setComposioToolsForTests(async () => []);

const app = new Hono().route('/api', api);

function login(userId: string): string {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(`tok_${userId}`, userId, t, t + 30 * 24 * 3600 * 1000);
  return `taskbot_session=tok_${userId}`;
}

function seed(id: string, userId = `u_${id}`) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'R', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, 'B', t, t);
}

const msg = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });

async function answer(cookie: string, botId: string, seq: number, text: string) {
  return app.request(`/api/bots/${botId}/cards/${seq}/answer`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ answer: text }),
  });
}

const cardRow = (botId: string, seq: number) => db.prepare('SELECT body FROM rows WHERE bot_id=? AND seq=?').get(botId, seq) as any;
const messageCount = (botId: string) => (db.prepare("SELECT COUNT(*) c FROM rows WHERE bot_id=? AND kind='message'").get(botId) as any).c;

afterEach(() => {
  setModelCallForTests(null);
  const users = db.prepare('SELECT id FROM users').all() as any[];
  for (const u of users) setPaused(u.id, false);
});

test('answering a self question card while paused is refused and the card stays pending', async () => {
  const cookie = login('u_awp_a');
  seed('b_awp_a', 'u_awp_a');
  const seq = appendRow('b_awp_a', 'card', { type: 'card', card: 'question', question: 'Which one?', options: ['a', 'b'], status: 'pending', origin: 'self' }).seq;
  setModelCallForTests(async () => ({ output: [msg('done')] }));
  setPaused('u_awp_a', true);
  const before = messageCount('b_awp_a');
  const res = await answer(cookie, 'b_awp_a', seq, 'the second one');
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /paused/i);
  assert.equal(JSON.parse(cardRow('b_awp_a', seq).body).status, 'pending');
  assert.equal(messageCount('b_awp_a'), before, 'no message row is appended');
});

test('after unpausing, the same self card can be answered normally', async () => {
  const cookie = login('u_awp_b');
  seed('b_awp_b', 'u_awp_b');
  const seq = appendRow('b_awp_b', 'card', { type: 'card', card: 'question', question: 'Which one?', options: ['a', 'b'], status: 'pending', origin: 'self' }).seq;
  setModelCallForTests(async () => ({ output: [msg('done')] }));
  setPaused('u_awp_b', true);
  assert.equal((await answer(cookie, 'b_awp_b', seq, 'x')).status, 409);
  setPaused('u_awp_b', false);
  const res = await answer(cookie, 'b_awp_b', seq, 'the second one');
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(cardRow('b_awp_b', seq).body).status, 'answered');
});

test('answering a user question card while paused works as usual', async () => {
  const cookie = login('u_awp_c');
  seed('b_awp_c', 'u_awp_c');
  const seq = appendRow('b_awp_c', 'card', { type: 'card', card: 'question', question: 'Which one?', options: ['a', 'b'], status: 'pending', origin: 'user' }).seq;
  setModelCallForTests(async () => ({ output: [msg('done')] }));
  setPaused('u_awp_c', true);
  const res = await answer(cookie, 'b_awp_c', seq, 'the second one');
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(cardRow('b_awp_c', seq).body).status, 'answered');
});