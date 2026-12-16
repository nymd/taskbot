import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { toolMap, type ToolCtx } from '../src/agent/tools.js';
import { parseWhen } from '../src/agent/history-search.js';
import { env } from '../src/env.js';
import { setBriefingSettings } from '../src/briefings.js';

const addUser = (userId: string) => {
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, userId.toUpperCase(), now());
};

const proposeDue = async (userId: string, dueAt: string) => {
  const ctx = { userId, botId: `${userId}-bot`, depth: 0, origin: 'user', enqueueBotMessage: () => {} } as unknown as ToolCtx;
  const r = await toolMap.get('track_commitment')!.impl({ direction: 'by_user', summary: `due ${userId}`, due_at: dueAt }, ctx);
  assert.ok(String(r.output).startsWith('Proposed.'), String(r.output));
  const row = db.prepare('SELECT due_at FROM commitments WHERE user_id=? AND summary=?').get(userId, `due ${userId}`) as any;
  return row.due_at as number | null;
};

test('track_commitment reads a due date in the timezone of the user, not the server', async () => {
  addUser('u_tz_toronto');
  setBriefingSettings('u_tz_toronto', { timezone: 'America/Toronto' });
  // 2026-11-03 is after the November DST change, so Toronto is UTC-5 and 14:00 local is 19:00Z.
  const stored = await proposeDue('u_tz_toronto', '2026-11-03T14:00');
  assert.equal(stored, Date.parse('2026-11-03T19:00:00.000Z'));
  assert.notEqual(stored, parseWhen('2026-11-03T14:00', env.desktopTimezone));
});

test('track_commitment falls back to the server timezone when the user has no briefing settings', async () => {
  addUser('u_tz_none');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM briefing_settings WHERE user_id=?').get('u_tz_none') as any).n, 0);
  assert.equal(await proposeDue('u_tz_none', '2026-11-03T14:00'), parseWhen('2026-11-03T14:00', env.desktopTimezone));
});