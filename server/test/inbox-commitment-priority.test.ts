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

const dismissals = (userId: string, source: string) =>
  ((db.prepare('SELECT dismissals FROM inbox_sources WHERE user_id=? AND source=?').get(userId, source) as any)?.dismissals ?? 0);

test.beforeEach(() => {
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM inbox_settings').run();
  db.prepare('DELETE FROM inbox_sources').run();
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

test('three dismissed commitment reminders do not demote the fourth', async () => {
  for (let i = 0; i < 3; i++) {
    const r = fileItem('u_ib', { kind: 'commitment', title: `Due: pay invoice ${i}`, source: 'commitment', dedupeKey: `commitment:c${i}:due` });
    await dismiss(r.item);
  }
  assert.equal(dismissals('u_ib', 'commitment'), 3);

  const fourth = fileItem('u_ib', { kind: 'commitment', title: 'Due: send the report', source: 'commitment', dedupeKey: 'commitment:c3:due' });
  assert.equal(fourth.created, true);
  assert.equal(fourth.item.priority, 'normal');
});

test('three dismissed scan findings demote the fourth', async () => {
  for (let i = 0; i < 3; i++) {
    const r = fileItem('u_ib', { kind: 'finding', title: `Scan ${i}`, source: 'scan', dedupeKey: `scan-${i}` });
    await dismiss(r.item);
  }
  assert.equal(dismissals('u_ib', 'scan'), 3);

  const fourth = fileItem('u_ib', { kind: 'finding', title: 'Scan 3', source: 'scan', dedupeKey: 'scan-3' });
  assert.equal(fourth.created, true);
  assert.equal(fourth.item.priority, 'low');
});