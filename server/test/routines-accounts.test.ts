import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { disableRoutinesForAccounts } from '../src/triggers.js';

test('disableRoutinesForAccounts pauses bound routines and notifies the bot', () => {
  assert.equal(disableRoutinesForAccounts([]), 0); // runs migrate(), adding trigger_account
  const t = now();
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('u1', 'u1@example.test', 'U', t);
  db.prepare('INSERT INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run('b1', 'u1', 'B', t, t);
  const ins = db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,enabled,created_at,trigger_account) VALUES (?,?,?,?,?,1,?,?)');
  ins.run('r1', 'b1', 'Watch inbox', 'p1', 'event:GMAIL_NEW_GMAIL_MESSAGE', t, 'ca_1');
  ins.run('r2', 'b1', 'Watch calendar', 'p2', 'event:GOOGLE_CALENDAR_EVENT_CREATED', t, 'ca_2');

  assert.equal(disableRoutinesForAccounts(['ca_1']), 1);
  assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get('r1') as any).enabled, 0);
  assert.equal((db.prepare('SELECT enabled FROM routines WHERE id=?').get('r2') as any).enabled, 1);

  const events = db.prepare("SELECT body FROM rows WHERE bot_id='b1' AND kind='event'").all() as any[];
  assert.equal(events.length, 1);
  const body = JSON.parse(events[0].body);
  assert.equal(body.type, 'event');
  assert.equal(body.event, 'routine-updated');
  assert.equal(body.text, 'Routine paused: Watch inbox (its app account was disconnected)');
  assert.equal(body.ref, 'r1');

  assert.equal(disableRoutinesForAccounts(['ca_1']), 0); // already disabled
});
