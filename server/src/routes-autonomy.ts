import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import { sameOriginOnly } from './lib/same-origin.js';
import { db } from './db.js';
import { getLive } from './store.js';
import { expireApprovals, interrupt, interruptForPause, listHeld, pendingApprovals, releaseHeld } from './agent/loop.js';
import { isFullyPaused, isPaused, setFullPause, setPaused } from './agent/origin.js';
import { listPausedMissed } from './missed.js';
import { delegationsTick } from './delegations.js';
import { kickMeetings } from './meetings/pipeline.js';
import { resumeDirtyDocs } from './meetings/refresh.js';
import type { AutonomyActivity } from './types.js';

/** /api/autonomy: the pause switch for self-initiated work and its activity feed. */
export const autonomyApi = new Hono<AuthVars>();
autonomyApi.use('*', requireUser);
autonomyApi.use('*', sameOriginOnly);

autonomyApi.get('/', (c) => c.json({ paused: isPaused(c.get('user').id), fullyPaused: isFullyPaused(c.get('user').id) }));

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

/** The full pause: every execution action of this user stops until they resume. A second pause is a
 *  no-op. Triggers already in a bot's in-memory queue are held when they reach the pause gate of
 *  their turn; one still sitting in that queue when the process dies is lost unless it was held. */
autonomyApi.post('/full-pause', (c) => {
  const userId = c.get('user').id;
  if (isFullyPaused(userId)) return c.json({ fullyPaused: true });
  setFullPause(userId, true);
  // Running turns are stopped and their triggers become `interrupted` holds; idle bots keep their
  // pending captcha waits.
  interruptForPause(userId);
  // Delegations of a paused user are cancelled by the next tick; the tick must not block the response.
  void delegationsTick().catch((e) => console.warn('[autonomy] delegations tick failed:', e?.message));
  return c.json({ fullyPaused: true });
});

/** What a resume would run: the held triggers, the approvals that expired during the pause and the
 *  missed runs a resume would catch up on. Empty while the user is not fully paused. */
autonomyApi.get('/resume-preview', (c) => {
  const userId = c.get('user').id;
  if (!isFullyPaused(userId)) return c.json({ held: [], expired: [], missed: [] });
  return c.json({ held: listHeld(userId), expired: pendingApprovals(userId), missed: listPausedMissed(userId) });
});

/** End the full pause. Every held trigger must be named as run or discard, then the expired approvals
 *  close, the pause lifts and the chosen turns run. */
autonomyApi.post('/resume', async (c) => {
  const body = await c.req.json().catch(() => null);
  const run = Array.isArray(body?.run) ? body.run : null;
  const discard = Array.isArray(body?.discard) ? body.discard : null;
  if (!run || !discard || !run.every((x: unknown) => typeof x === 'string') || !discard.every((x: unknown) => typeof x === 'string')) {
    return c.json({ error: 'run and discard must be lists of ids' }, 400);
  }
  const userId = c.get('user').id;
  if (!isFullyPaused(userId)) return c.json({ error: 'Taskbot is not paused.' }, 409);
  const runIds = new Set(run);
  const discardIds = new Set(discard);
  const uncovered = () => listHeld(userId).some((h) => !runIds.has(h.id) && !discardIds.has(h.id));
  if (uncovered()) return c.json({ error: 'Every held turn must be run or discarded.' }, 409);
  // An approval may have parked more turns while this request validates: expire every pending
  // approval first, then re-check both conditions before anything is released.
  await expireApprovals([...new Set(pendingApprovals(userId).map((a) => a.botId))]);
  if (uncovered()) return c.json({ error: 'Every held turn must be run or discarded.' }, 409);
  if (!isFullyPaused(userId)) return c.json({ error: 'Taskbot is not paused.' }, 409);
  // No await between the checks above and the release: the pause lifts and the held turns are
  // claimed synchronously, so a concurrent resume can never release the same hold twice.
  setFullPause(userId, false);
  void releaseHeld(userId, run, discard).catch((e) => console.warn('[autonomy] release failed:', e?.message));
  kickMeetings();
  resumeDirtyDocs();
  return c.json({ fullyPaused: false });
});

autonomyApi.get('/activity', (c) => {
  const limit = Math.min(Math.max(Math.trunc(Number(c.req.query('limit') ?? 100)) || 100, 1), 500);
  const rows = (db.prepare(
    'SELECT a.id, a.bot_id, a.origin, a.tool, a.decision, a.at, COALESCE(b.name, ?) AS bot_name FROM autonomy_activity a LEFT JOIN bots b ON b.id=a.bot_id WHERE a.user_id=? ORDER BY a.at DESC, a.id DESC LIMIT ?',
  ).all('Removed Bot', c.get('user').id, limit) as any[]);
  const activity: AutonomyActivity[] = rows.map((r) => ({ id: r.id, botId: r.bot_id, botName: r.bot_name, origin: r.origin, tool: r.tool, decision: r.decision, at: r.at }));
  return c.json({ activity });
});