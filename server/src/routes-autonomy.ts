import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { db } from './db.js';
import { getLive } from './store.js';
import { interrupt } from './agent/loop.js';
import { isPaused, setPaused } from './agent/origin.js';
import type { AutonomyActivity } from './types.js';

/** /api/autonomy: the pause switch for self-initiated work and its activity feed. */
export const autonomyApi = new Hono<AuthVars>();
autonomyApi.use('*', requireUser);

autonomyApi.get('/', (c) => c.json({ paused: isPaused(c.get('user').id) }));

autonomyApi.put('/', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (typeof body?.paused !== 'boolean') return c.json({ error: 'paused must be a boolean' }, 400);
  const userId = c.get('user').id;
  setPaused(userId, body.paused);
  // Pause interrupts only the running self-origin turns of this user; interrupting an idle bot would
  // also clear a pending captcha wait it is not running.
  if (body.paused) {
    const bots = db.prepare("SELECT id FROM bots WHERE user_id=? AND turn_origin='self'").all(userId) as any[];
    for (const b of bots) {
      if (getLive(b.id).isRunning) interrupt(b.id);
    }
  }
  return c.json({ paused: body.paused });
});

autonomyApi.get('/activity', (c) => {
  const limit = Math.min(Math.max(Math.trunc(Number(c.req.query('limit') ?? 100)) || 100, 1), 500);
  const rows = (db.prepare(
    'SELECT a.id, a.bot_id, a.origin, a.tool, a.decision, a.at, COALESCE(b.name, ?) AS bot_name FROM autonomy_activity a LEFT JOIN bots b ON b.id=a.bot_id WHERE a.user_id=? ORDER BY a.at DESC, a.id DESC LIMIT ?',
  ).all('Removed Bot', c.get('user').id, limit) as any[]);
  const activity: AutonomyActivity[] = rows.map((r) => ({ id: r.id, botId: r.bot_id, botName: r.bot_name, origin: r.origin, tool: r.tool, decision: r.decision, at: r.at }));
  return c.json({ activity });
});
