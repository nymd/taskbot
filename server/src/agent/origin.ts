import { db, now } from '../db.js';
import { isAllowedUser } from '../lib/auth.js';

export type Origin = 'user' | 'routine' | 'self';

export type SelfEnqueueFn = (botId: string, text: string, opts?: { manual?: boolean }) => boolean;

let selfEnqueue: SelfEnqueueFn | null = null;

export function setSelfEnqueue(fn: SelfEnqueueFn | null): void {
  selfEnqueue = fn;
}

export function enqueueSelf(botId: string, text: string, opts?: { manual?: boolean }): boolean {
  if (!selfEnqueue) return false;
  const userId = (db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as any)?.user_id;
  if (userId && !isAllowedUser(userId)) return false;
  return selfEnqueue(botId, text, opts);
}

db.exec(`CREATE TABLE IF NOT EXISTS autonomy_settings (
  user_id TEXT PRIMARY KEY,
  paused INTEGER NOT NULL DEFAULT 0
)`);

// Migration: a full pause stops all execution, not only the user's own work.
if (!db.prepare("SELECT 1 FROM pragma_table_info('autonomy_settings') WHERE name='paused_all'").get()) {
  db.exec('ALTER TABLE autonomy_settings ADD COLUMN paused_all INTEGER NOT NULL DEFAULT 0');
}

export function isFullyPaused(userId: string): boolean {
  return !!(db.prepare('SELECT paused_all FROM autonomy_settings WHERE user_id=?').get(userId) as any)?.paused_all;
}

export function setFullPause(userId: string, paused: boolean): void {
  db.prepare('INSERT INTO autonomy_settings(user_id,paused,paused_all) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET paused=excluded.paused, paused_all=excluded.paused_all')
    .run(userId, paused ? 1 : 0, paused ? 1 : 0);
}

export function isPaused(userId: string): boolean {
  const r = db.prepare('SELECT paused, paused_all FROM autonomy_settings WHERE user_id=?').get(userId) as any;
  return !!(r?.paused || r?.paused_all);
}

export function setPaused(userId: string, paused: boolean): void {
  db.prepare('INSERT INTO autonomy_settings(user_id,paused) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET paused=excluded.paused')
    .run(userId, paused ? 1 : 0);
}

/** The origin a trigger implies; `system`/`bot` carry their own, otherwise the running turn's origin is kept. */
export function resolveOrigin(t: { type: string; origin?: Origin }, lastOrigin: Origin): Origin {
  switch (t.type) {
    case 'user': return 'user';
    case 'routine': return 'routine';
    case 'system':
    case 'bot': return t.origin ?? lastOrigin;
    case 'resume': return lastOrigin;
    default: return lastOrigin;
  }
}

db.exec(`CREATE TABLE IF NOT EXISTS autonomy_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  tool TEXT NOT NULL,
  decision TEXT NOT NULL,
  at INTEGER NOT NULL
)`);

let lastPruneAt = 0;

/** One activity row per tool-call decision for non-user origins; rows older than 30 days are pruned at most hourly. */
export function recordActivity(userId: string, botId: string, origin: Origin, tool: string, decision: string): void {
  const t = now();
  db.prepare('INSERT INTO autonomy_activity(user_id,bot_id,origin,tool,decision,at) VALUES (?,?,?,?,?,?)').run(userId, botId, origin, tool, decision, t);
  if (t - lastPruneAt >= 3600_000) {
    lastPruneAt = t;
    db.prepare('DELETE FROM autonomy_activity WHERE at < ?').run(t - 30 * 24 * 3600_000);
  }
}
