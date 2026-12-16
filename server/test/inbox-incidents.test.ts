import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { fileItem, setInboxClockForTests, setNotifyForTests } from '../src/inbox.js';

const DAY = 24 * 3600_000;
const START = Date.parse('2026-03-05T10:00:00.000Z');

let t = START;

db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u_inc', 'u_inc@example.test', 'U', START);

setInboxClockForTests(() => t);
setNotifyForTests(async () => {});

const rows = (userId: string) => (db.prepare('SELECT * FROM inbox_items WHERE user_id=?').all(userId) as any[]);

test.beforeEach(() => {
  db.prepare('DELETE FROM inbox_items').run();
  db.prepare('DELETE FROM inbox_settings').run();
  db.prepare('DELETE FROM inbox_sources').run();
  t = START;
});

test.after(() => {
  setInboxClockForTests(null);
  setNotifyForTests(null);
});

test('a dismissed reliability notice does not hide the next incident', () => {
  const first = fileItem('u_inc', { kind: 'problem', title: 'Stalled', source: 'reliability', dedupeKey: 'stall:bot' });
  assert.equal(first.created, true);
  db.prepare("UPDATE inbox_items SET status='dismissed' WHERE id=?").run(first.item.id);

  // A week later, still inside the suppression window for ordinary sources, but a new incident is filed.
  t = START + 6 * DAY;
  const again = fileItem('u_inc', { kind: 'problem', title: 'Stalled again', source: 'reliability', dedupeKey: 'stall:bot' });
  assert.equal(again.created, true, 'a new reliability incident is inserted even after a recent dismissal');
  assert.notEqual(again.item.id, first.item.id);
  assert.equal(again.item.status, 'open');
  assert.equal(rows('u_inc').length, 2);
});

test('a dismissed connection notice does not hide the next incident', () => {
  const first = fileItem('u_inc', { kind: 'problem', title: 'Reconnect', source: 'connection', dedupeKey: 'account:x' });
  assert.equal(first.created, true);
  db.prepare("UPDATE inbox_items SET status='dismissed' WHERE id=?").run(first.item.id);

  t = START + 6 * DAY;
  const again = fileItem('u_inc', { kind: 'problem', title: 'Reconnect again', source: 'connection', dedupeKey: 'account:x' });
  assert.equal(again.created, true, 'a new connection incident is inserted even after a recent dismissal');
  assert.notEqual(again.item.id, first.item.id);
  assert.equal(again.item.status, 'open');
  assert.equal(rows('u_inc').length, 2);
});

test('an ordinary source still stays quiet about a recent dismissal', () => {
  const first = fileItem('u_inc', { kind: 'finding', title: 'Newsletter', source: 'scan', dedupeKey: 'n' });
  assert.equal(first.created, true);
  db.prepare("UPDATE inbox_items SET status='dismissed' WHERE id=?").run(first.item.id);

  t = START + 6 * DAY;
  const again = fileItem('u_inc', { kind: 'finding', title: 'Newsletter again', source: 'scan', dedupeKey: 'n' });
  assert.equal(again.created, false, 'a non-incident source keeps the 7-day suppression');
  assert.equal(again.item.id, first.item.id);
  assert.equal(rows('u_inc').length, 1);
});

test('a reliability notice filed twice while open stays one row', () => {
  const first = fileItem('u_inc', { kind: 'problem', title: 'Stalled', source: 'reliability', dedupeKey: 'stall:bot' });
  assert.equal(first.created, true);
  t = START + 3600_000;
  const second = fileItem('u_inc', { kind: 'problem', title: 'Stalled', source: 'reliability', dedupeKey: 'stall:bot' });
  assert.equal(second.created, false, 'the open/snoozed update-in-place path is unchanged');
  assert.equal(second.item.id, first.item.id);
  assert.equal(rows('u_inc').length, 1);
});
