import { Hono } from 'hono';
import { db, now } from './db.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import './p2-schema.js';

/** The default daily cap on background (self-origin) turns. */
export const DEFAULT_PER_DAY = 100;
const DAY_MS = 24 * 3600_000;

/** The user's daily cap on self-origin turns; 100 when unset. */
export function getPerDay(userId: string): number {
  const r = db.prepare('SELECT per_day FROM self_budget_settings WHERE user_id=?').get(userId) as { per_day: number } | undefined;
  return r ? r.per_day : DEFAULT_PER_DAY;
}

/** Set the daily cap; throws on anything but an integer in 0..10000. */
export function setPerDay(userId: string, n: number): void {
  if (!Number.isInteger(n) || n < 0 || n > 10000) throw new Error('perDay must be an integer in 0..10000');
  db.prepare('INSERT INTO self_budget_settings(user_id,per_day) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET per_day=excluded.per_day')
    .run(userId, n);
}

/** Self turns started by this user in the last 24 hours (the cap's window). */
export function usedToday(userId: string, at: number = now()): number {
  return (db.prepare('SELECT count(*) AS n FROM self_turn_log WHERE user_id=? AND at > ?').get(userId, at - DAY_MS) as { n: number }).n;
}

/**
 * Admit one background turn at time `at`: in one transaction, count the user's turns in the last 24 h
 * and, below the cap, log this one and return true; at or above the cap return false without logging.
 * Rows older than 48 h are deleted. `at` is a parameter so tests can fix the clock.
 */
export function admitSelfTurn(userId: string, at: number): boolean {
  const admit = db.transaction((): boolean => {
    db.prepare('DELETE FROM self_turn_log WHERE user_id=? AND at < ?').run(userId, at - 2 * DAY_MS);
    if (usedToday(userId, at) >= getPerDay(userId)) return false;
    db.prepare('INSERT INTO self_turn_log(user_id,at) VALUES (?,?)').run(userId, at);
    return true;
  });
  return admit();
}

/** /api/autonomy-budget: the daily cap on background turns. */
export const selfBudgetApi = new Hono<AuthVars>();
selfBudgetApi.use('*', requireUser);

selfBudgetApi.get('/', (c) => {
  const userId = c.get('user').id;
  return c.json({ perDay: getPerDay(userId), usedToday: usedToday(userId) });
});

selfBudgetApi.put('/', async (c) => {
  const userId = c.get('user').id;
  let body: any;
  try { body = await c.req.json(); } catch { body = null; }
  const n = body?.perDay;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 10000) {
    return c.json({ error: 'perDay must be an integer in 0..10000' }, 400);
  }
  setPerDay(userId, n);
  return c.json({ perDay: n, usedToday: usedToday(userId) });
});