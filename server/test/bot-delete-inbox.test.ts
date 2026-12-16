import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { hub } from '../src/lib/hub.js';
import type { ServerEvent } from '../src/types.js';
import { api } from '../src/routes.js';
import { fileItem, setInboxClockForTests, setNotifyForTests } from '../src/inbox.js';

const DAY = 24 * 3600_000;
const START = Date.parse('2026-03-05T10:00:00.000Z');

let t = START;

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_bdi', 'u_bdi@example.test', 'U', START);
db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_bdi2', 'u_bdi2@example.test', 'U2', START);
for (const [userId, tok] of [['u_bdi', 'tok_bdi'], ['u_bdi2', 'tok_bdi2']]) {
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(tok, userId, now(), now() + 30 * DAY);
}
const cookie = (userId: string) => `grokbot_session=${userId === 'u_bdi' ? 'tok_bdi' : 'tok_bdi2'}`;

const insertBot = (id: string, userId: string) => {
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, userId, `Bot ${id}`, START, START);
};
insertBot('bot_a', 'u_bdi');
insertBot('bot_b', 'u_bdi');
insertBot('bot_c', 'u_bdi2');

setInboxClockForTests(() => t);
setNotifyForTests(async () => {});

const events: ServerEvent[] = [];
const off = hub.subscribe('u_bdi', (ev) => events.push(ev));

const rowOf = (id: string) => db.prepare('SELECT * FROM inbox_items WHERE id=?').get(id) as any;
const statusOf = (id: string) => rowOf(id).status;

const del = (botId: string, userId: string) =>
  api.request(`/bots/${botId}`, { method: 'DELETE', headers: { cookie: cookie(userId) } });

test.beforeEach(() => {
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare("DELETE FROM bots WHERE id IN ('bot_a','bot_b','bot_c')").run();
  insertBot('bot_a', 'u_bdi');
  insertBot('bot_b', 'u_bdi');
  insertBot('bot_c', 'u_bdi2');
  t = START;
  events.length = 0;
});

test.after(() => {
  off();
  setInboxClockForTests(null);
  setNotifyForTests(null);
});

test('deleting a bot closes its open and snoozed inbox items', async () => {
  const open = fileItem('u_bdi', { botId: 'bot_a', kind: 'problem', title: 'Open one', dedupeKey: 'open-a' });
  const snoozed = fileItem('u_bdi', { botId: 'bot_a', kind: 'finding', title: 'Snoozed one', dedupeKey: 'snooz-a' });
  db.prepare("UPDATE inbox_items SET status='snoozed', snoozed_until=? WHERE id=?").run(t + DAY, snoozed.item.id);
  const other = fileItem('u_bdi', { botId: 'bot_b', kind: 'problem', title: 'Bot B stays', dedupeKey: 'open-b' });
  const none = fileItem('u_bdi', { kind: 'problem', title: 'No bot', dedupeKey: 'no-bot' });

  assert.equal((await del('bot_a', 'u_bdi')).status, 200);

  assert.equal(statusOf(open.item.id), 'done');
  assert.equal(statusOf(snoozed.item.id), 'done');
  assert.equal(statusOf(other.item.id), 'open');
  assert.equal(statusOf(none.item.id), 'open');
  assert.ok(events.some((e) => e.type === 'inbox'), 'an inbox event is emitted');
});

test('another user deleting the bot gets 404 and changes nothing', async () => {
  const mine = fileItem('u_bdi2', { botId: 'bot_a', kind: 'problem', title: 'Not mine', dedupeKey: 'other-a' });

  assert.equal((await del('bot_a', 'u_bdi2')).status, 404);

  assert.equal(statusOf(mine.item.id), 'open');
  assert.equal(db.prepare('SELECT 1 FROM bots WHERE id=?').get('bot_a') ? 1 : 0, 1);
});