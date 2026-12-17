import { Cron } from 'croner';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { db, now } from './db.js';
import { isAllowedUser, requireUser, type AuthVars } from './lib/auth.js';
import { newId } from './lib/ids.js';
import { sameOriginOnly } from './lib/same-origin.js';
import { isFullyPaused } from './agent/origin.js';
import { fileItem, resolveByKey } from './inbox.js';
import { runRoutine } from './routines.js';
import type { CatchUpMode, MissedRun } from './types.js';

/** A beat gap of at most this is normal jitter; a larger gap means the server was asleep or blocked. */
const CRON_LATE_MS = 3 * 60_000;
const MISSED_LOOKBACK_MS = 7 * 24 * 3600 * 1000;
const MAX_FIRES = 1000;
const LIST_LIMIT = 100;
const MODE_BODY_MAX = 4096;
const BEAT_INTERVAL_MS = 60_000;

const MODES: CatchUpMode[] = ['skip', 'once', 'ask'];
const BAD_BODY = { error: 'invalid body' } as const;
const modeBodyLimit = bodyLimit({ maxSize: MODE_BODY_MAX, onError: (c) => c.json({ error: 'body too large' }, 413) });

db.exec(`CREATE TABLE IF NOT EXISTS heartbeat (
  id INTEGER PRIMARY KEY CHECK (id=1),
  at INTEGER NOT NULL
)`);

db.exec(`CREATE TABLE IF NOT EXISTS missed_runs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  count INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','ran','skipped')),
  reason TEXT NOT NULL CHECK (reason IN ('offline','paused')),
  created_at INTEGER NOT NULL
)`);
db.prepare('CREATE INDEX IF NOT EXISTS missed_runs_user ON missed_runs(user_id, last_at)').run();

db.exec(`CREATE TABLE IF NOT EXISTS routine_catch_up (
  routine_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('skip','once','ask'))
)`);

const toMissed = (r: any): MissedRun => ({
  id: r.id,
  kind: r.kind,
  refId: r.ref_id,
  name: r.name,
  firstAt: r.first_at,
  lastAt: r.last_at,
  count: r.count,
  status: r.status,
  reason: r.reason,
});

/** The user's pending paused rows whose routine still exists, newest first — what a resume preview shows. */
export function listPausedMissed(userId: string): MissedRun[] {
  const rows = db.prepare(
    "SELECT m.* FROM missed_runs m JOIN routines r ON r.id=m.ref_id WHERE m.user_id=? AND m.reason='paused' AND m.status='pending' ORDER BY m.last_at DESC, m.rowid DESC",
  ).all(userId) as any[];
  return rows.map(toMissed);
}

/** Cron fires in (from, to], skipping fires at or before `coveredAt` (already run or already recorded as missed); capped. */
function firesBetween(schedule: string, timezone: string, from: number, to: number, coveredAt: number | null): number[] {
  const job = new Cron(schedule, { paused: true, timezone: timezone || 'UTC' });
  const out: number[] = [];
  for (const d of job.nextRuns(MAX_FIRES + 1, new Date(from))) {
    const t = d.getTime();
    if (t > to) break;
    if (coveredAt != null && t <= coveredAt) continue;
    out.push(t);
    if (out.length >= MAX_FIRES) break;
  }
  return out;
}

type OfflineRow = { rowId: string; userId: string; refId: string; botId: string; name: string; firstAt: number; lastAt: number; count: number };

/** Records a missed fire for a paused user, merging into their pending paused row when there is one. */
function addPausedMiss(userId: string, refId: string, name: string, firstAt: number, lastAt: number, count: number, at: number): void {
  const existing = db.prepare(
    "SELECT id, first_at, last_at, count, created_at FROM missed_runs WHERE ref_id=? AND reason='paused' AND status='pending'",
  ).get(refId) as any;
  if (existing) {
    db.prepare('UPDATE missed_runs SET first_at=?, last_at=?, count=?, created_at=? WHERE id=?')
      .run(Math.min(existing.first_at, firstAt), Math.max(existing.last_at, lastAt), existing.count + count, Math.max(existing.created_at, at), existing.id);
    return;
  }
  db.prepare('INSERT INTO missed_runs(id,user_id,kind,ref_id,name,first_at,last_at,count,status,reason,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(newId('msr'), userId, 'routine', refId, name, firstAt, lastAt, count, 'pending', 'paused', at);
}

/** One run a paused user lost; `routines.ts` calls this instead of recording the run. */
export function recordPausedMissed(r: { id: string; user_id: string; name: string }, at: number = now()): void {
  addPausedMiss(r.user_id, r.id, r.name, at, at, 1, at);
}

/**
 * Records what the gap between two beats missed, per enabled cron routine, and moves the heartbeat.
 * A paused user's routines record `paused` rows (no catch-up mode applies); everyone else's record
 * `offline` rows that come back for mode handling. One bad schedule must not sink the whole beat.
 */
function detectMissed(prevAt: number, at: number): OfflineRow[] {
  const routines = db.prepare(
    "SELECT r.id, r.bot_id, r.name, r.schedule, r.timezone, r.last_run_at, b.user_id FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.enabled=1 AND r.schedule NOT LIKE 'event:%'",
  ).all() as any[];
  const offline: OfflineRow[] = [];
  const tx = db.transaction(() => {
    for (const r of routines) {
      try {
        const userId: string = r.user_id;
        const paused = isFullyPaused(userId);
        if (!paused && !isAllowedUser(userId)) continue;
        const from = Math.max(prevAt - CRON_LATE_MS, at - MISSED_LOOKBACK_MS);
        const to = at - CRON_LATE_MS;
        // Fires already accounted for: everything up to last_run_at, plus whatever this routine's
        // missed rows already cover. A paused cron fire records a paused row without moving
        // last_run_at, so without this the next detection would count it again — possibly as an
        // offline row that `once` then runs.
        const recordedAt = (db.prepare('SELECT MAX(last_at) AS m FROM missed_runs WHERE ref_id=?').get(r.id) as any)?.m ?? null;
        let coveredAt: number | null = r.last_run_at ?? null;
        if (recordedAt != null && (coveredAt == null || recordedAt > coveredAt)) coveredAt = recordedAt;
        const fires = firesBetween(r.schedule, r.timezone, from, to, coveredAt);
        if (!fires.length) continue;
        const firstAt = fires[0];
        const lastAt = fires[fires.length - 1];
        if (paused) {
          addPausedMiss(userId, r.id, r.name, firstAt, lastAt, fires.length, at);
          continue;
        }
        const rowId = newId('msr');
        db.prepare('INSERT INTO missed_runs(id,user_id,kind,ref_id,name,first_at,last_at,count,status,reason,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
          .run(rowId, userId, 'routine', r.id, r.name, firstAt, lastAt, fires.length, 'pending', 'offline', at);
        offline.push({ rowId, userId, refId: r.id, botId: r.bot_id, name: r.name, firstAt, lastAt, count: fires.length });
      } catch (e) {
        console.warn('[missed] detection failed for a routine:', e instanceof Error ? e.message : e);
      }
    }
    db.prepare('UPDATE heartbeat SET at=? WHERE id=1').run(at);
  });
  tx();
  return offline;
}

/** The routine's catch-up mode: 'ask' unless the user chose otherwise. */
function catchUpMode(routineId: string): CatchUpMode {
  const row = db.prepare('SELECT mode FROM routine_catch_up WHERE routine_id=?').get(routineId) as any;
  return MODES.includes(row?.mode) ? row.mode : 'ask';
}

function fileMissedInbox(row: OfflineRow): void {
  const iso = (t: number) => new Date(t).toISOString();
  fileItem(row.userId, {
    botId: row.botId,
    kind: 'decision',
    priority: 'normal',
    title: `Missed routine: ${row.name}`,
    body: `${row.count} ${row.count === 1 ? 'run was' : 'runs were'} missed between ${iso(row.firstAt)} and ${iso(row.lastAt)}. Open Missed runs to skip it, run it once, or change its catch-up mode.`,
    source: 'missed',
    dedupeKey: `missed:${row.rowId}`,
  });
}

function applyCatchUpMode(row: OfflineRow): void {
  const mode = catchUpMode(row.refId);
  if (mode === 'skip') {
    db.prepare("UPDATE missed_runs SET status='skipped' WHERE id=?").run(row.rowId);
    return;
  }
  if (mode === 'once') {
    const res = runRoutine(row.refId);
    if (res.ok) {
      db.prepare("UPDATE missed_runs SET status='ran' WHERE id=?").run(row.rowId);
      return;
    }
    // A refused run goes back to pending; the ask item below lets the user decide later.
  }
  fileMissedInbox(row);
}

/** Moves the heartbeat to `at` and records whatever the gap missed. Gaps of 3 minutes or less are jitter. */
export function beat(at: number = now()): void {
  const prev = db.prepare('SELECT at FROM heartbeat WHERE id=1').get() as any;
  if (!prev) {
    db.prepare('INSERT INTO heartbeat(id,at) VALUES (1,?)').run(at);
    return;
  }
  if (at - prev.at <= CRON_LATE_MS) {
    db.prepare('UPDATE heartbeat SET at=? WHERE id=1').run(at);
    return;
  }
  for (const row of detectMissed(prev.at as number, at)) {
    try {
      applyCatchUpMode(row);
    } catch (e) {
      // One bad row must not drop the rest; the row stays pending for the user, and nothing is
      // filed for it here (filing twice would need the dedupe key, which the normal path owns).
      console.warn('[missed] catch-up failed for', row.rowId, e instanceof Error ? e.message : e);
    }
  }
}

let missedWorkStarted = false;

/** Starts the heartbeat: one beat now, then every minute. Idempotent. */
export function startMissedWork(): void {
  if (missedWorkStarted) return;
  missedWorkStarted = true;
  const tick = () => {
    try {
      beat();
    } catch (e) {
      console.warn('[missed] beat failed:', e instanceof Error ? e.message : e);
    }
  };
  tick();
  const timer = setInterval(tick, BEAT_INTERVAL_MS);
  timer.unref();
}

// ---------- routes ----------

export const missedApi = new Hono<AuthVars>();
missedApi.use('*', requireUser);
missedApi.use('*', sameOriginOnly);

const ownMissed = (userId: string, id: string) =>
  (db.prepare('SELECT * FROM missed_runs WHERE id=? AND user_id=?').get(id, userId) as any) ?? null;

missedApi.get('/', (c) => {
  const userId = c.get('user').id;
  const rows = db.prepare('SELECT m.* FROM missed_runs m JOIN routines r ON r.id=m.ref_id WHERE m.user_id=? ORDER BY m.last_at DESC, m.rowid DESC LIMIT ?').all(userId, LIST_LIMIT) as any[];
  const routines = db.prepare(
    "SELECT r.id, COALESCE(rc.mode,'ask') AS mode FROM routines r JOIN bots b ON b.id=r.bot_id LEFT JOIN routine_catch_up rc ON rc.routine_id=r.id WHERE b.user_id=?",
  ).all(userId) as any[];
  const modes: Record<string, string> = {};
  for (const r of routines) modes[r.id] = r.mode;
  return c.json({ items: rows.map(toMissed), modes });
});

missedApi.post('/:id/run', (c) => {
  const userId = c.get('user').id;
  const id = c.req.param('id');
  const row = ownMissed(userId, id);
  if (!row) return c.json({ error: 'not found' }, 404);
  if (isFullyPaused(userId)) return c.json({ error: 'paused' }, 409);
  const claimed = db.prepare("UPDATE missed_runs SET status='ran' WHERE id=? AND user_id=? AND status='pending'").run(id, userId);
  if (claimed.changes === 0) return c.json({ error: 'not pending' }, 409);
  const owns = db.prepare('SELECT 1 AS x FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(row.ref_id, userId);
  const res = owns ? runRoutine(row.ref_id, { manual: true }) : { ok: false as const, reason: 'no such routine' };
  if (!res.ok) {
    db.prepare("UPDATE missed_runs SET status='pending' WHERE id=?").run(id);
    return c.json({ error: res.reason }, 409);
  }
  resolveByKey(userId, `missed:${id}`);
  return c.json({ ok: true });
});

missedApi.post('/:id/skip', (c) => {
  const userId = c.get('user').id;
  const id = c.req.param('id');
  const row = ownMissed(userId, id);
  if (!row) return c.json({ error: 'not found' }, 404);
  const claimed = db.prepare("UPDATE missed_runs SET status='skipped' WHERE id=? AND user_id=? AND status='pending'").run(id, userId);
  if (claimed.changes === 0) return c.json({ error: 'not pending' }, 409);
  resolveByKey(userId, `missed:${id}`);
  return c.json({ ok: true });
});

missedApi.put('/routines/:id', modeBodyLimit, async (c) => {
  const userId = c.get('user').id;
  const routineId = c.req.param('id');
  const owned = db.prepare('SELECT 1 AS x FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(routineId, userId);
  if (!owned) return c.json({ error: 'not found' }, 404);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(BAD_BODY, 400);
  }
  const mode = (body as any)?.mode;
  if (!MODES.includes(mode)) return c.json({ error: 'invalid mode' }, 400);
  db.prepare('INSERT INTO routine_catch_up(routine_id,mode) VALUES (?,?) ON CONFLICT(routine_id) DO UPDATE SET mode=excluded.mode').run(routineId, mode);
  return c.json({ ok: true });
});