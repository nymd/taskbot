import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { fileItem, inboxApi, setInboxClockForTests, setNotifyForTests } from '../src/inbox.js';

const DAY = 24 * 3600_000;
const START = Date.parse('2026-03-05T10:00:00.000Z');

let t = START;
const pushed: string[] = [];

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_ib', 'u_ib@example.test', 'U', START);
db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run('tok_u_ib', 'u_ib', now(), now() + 30 * DAY);

const cookie = 'taskbot_session=tok_u_ib';

setInboxClockForTests(() => t);
setNotifyForTests(async (userId) => { pushed.push(userId); });

const rows = (userId: string) => (db.prepare('SELECT * FROM inbox_items WHERE user_id=?').all(userId) as any[]);
const dismissals = (userId: string, source: string) =>
  ((db.prepare('SELECT dismissals FROM inbox_sources WHERE user_id=? AND source=?').get(userId, source) as any)?.dismissals ?? 0);

test.beforeEach(() => {
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM inbox_settings').run();
  db.prepare('DELETE FROM inbox_sources').run();
  // The 09:00-18:00 window of inbox.test.ts; every timestamp below is 10:00 UTC, inside it.
  db.prepare('INSERT INTO inbox_settings(user_id,work_start,work_end,timezone) VALUES (?,?,?,?)').run('u_ib', '09:00', '18:00', 'UTC');
  t = START;
  pushed.length = 0;
});

test.after(() => {
  setInboxClockForTests(null);
  setNotifyForTests(null);
});

/** Dismiss an item through the API: that is what counts the source. */
async function dismiss(item: { id: string }): Promise<void> {
  const res = await inboxApi.request(`/${item.id}`, { method: 'PATCH', headers: { cookie }, body: JSON.stringify({ status: 'dismissed' }) });
  assert.equal(res.status, 200);
}

test('a dismissed matter that turns urgent files again and pushes once', async () => {
  const first = fileItem('u_ib', { kind: 'finding', title: 'Invoice from Acme', source: 'acme', dedupeKey: 'acme-inv', dueAt: t + 2 * DAY });
  assert.equal(first.created, true);
  await dismiss(first.item);

  t = START + 2 * DAY; // inside the seven-day window
  const urgent = fileItem('u_ib', { kind: 'finding', title: 'Invoice from Acme due today', source: 'acme', dedupeKey: 'acme-inv', priority: 'urgent', dueAt: t });
  assert.equal(urgent.created, true, 'the escalation is a new item');
  assert.notEqual(urgent.item.id, first.item.id);
  assert.equal(urgent.item.priority, 'urgent');
  assert.equal(urgent.item.status, 'open');
  assert.equal(urgent.item.dueAt, t);
  assert.equal(rows('u_ib').length, 2);
  assert.equal(pushed.join(), 'u_ib', 'exactly one push');
});

test('an urgent dismissed matter stays quiet for an urgent filing', async () => {
  const first = fileItem('u_ib', { kind: 'problem', title: 'Server down', source: 'acme', dedupeKey: 'down', priority: 'urgent' });
  assert.equal(pushed.join(), 'u_ib');
  await dismiss(first.item);

  t = START + DAY;
  const again = fileItem('u_ib', { kind: 'problem', title: 'Server down again', source: 'acme', dedupeKey: 'down', priority: 'urgent' });
  assert.equal(again.created, false, 'urgent over a dismissed urgent row stays suppressed');
  assert.equal(again.item.id, first.item.id);
  assert.equal(rows('u_ib').length, 1);
  assert.equal(pushed.length, 1, 'no second push');
});

test('a dismissed matter filed the same way stays quiet', async () => {
  const first = fileItem('u_ib', { kind: 'finding', title: 'Invoice from Acme', source: 'acme', dedupeKey: 'acme-inv' });
  await dismiss(first.item);

  t = START + 2 * DAY;
  const again = fileItem('u_ib', { kind: 'finding', title: 'Invoice from Acme', source: 'acme', dedupeKey: 'acme-inv' });
  assert.equal(again.created, false);
  assert.equal(again.item.id, first.item.id);
  assert.equal(rows('u_ib').length, 1);
});

test('an urgent escalation is not demoted by a silenced source', async () => {
  for (let i = 0; i < 3; i++) {
    const noise = fileItem('u_ib', { kind: 'finding', title: `Noise ${i}`, source: 'acme', dedupeKey: `noise-${i}` });
    await dismiss(noise.item);
  }
  assert.equal(dismissals('u_ib', 'acme'), 3);

  const matter = fileItem('u_ib', { kind: 'finding', title: 'Invoice from Acme', source: 'acme', dedupeKey: 'acme-inv' });
  assert.equal(matter.item.priority, 'low', 'the silenced source demotes an ordinary filing');
  await dismiss(matter.item);
  assert.equal(dismissals('u_ib', 'acme'), 4);

  t = START + DAY;
  const urgent = fileItem('u_ib', { kind: 'finding', title: 'Invoice from Acme due today', source: 'acme', dedupeKey: 'acme-inv', priority: 'urgent' });
  assert.equal(urgent.created, true);
  assert.equal(urgent.item.priority, 'urgent', 'the escalation keeps the urgency the caller asked for');
  assert.equal(urgent.item.status, 'open');
  assert.equal(pushed.join(), 'u_ib');
});