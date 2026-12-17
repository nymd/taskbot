import { Cron } from 'croner';
import { db, now } from './db.js';
import { env } from './env.js';
import { appendRow } from './store.js';

/**
 * Guardrails for routines: every run is a full bot turn on the shared local GPU, so the number of
 * routines per bot / per user, how often they may fire, and how many run per day are all capped.
 * Owns its own tables; imports nothing from routines.ts or triggers.ts (no cycles).
 */

db.exec(`
CREATE TABLE IF NOT EXISTS routine_runs(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, routine_id TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS routine_event_buffer(id INTEGER PRIMARY KEY AUTOINCREMENT, routine_id TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS routine_runs_user_at ON routine_runs(user_id, at);
`);

const DAY_MS = 24 * 60 * 60 * 1000;

/** Smallest gap in minutes between consecutive runs among the next 50; null for event schedules or <2 runs. */
export function minGapMinutes(schedule: string, timezone: string): number | null {
  if (schedule.startsWith('event:')) return null;
  let runs: Date[];
  try {
    runs = new Cron(schedule, { paused: true, timezone: timezone || 'UTC' }).nextRuns(50);
  } catch {
    return null;
  }
  if (runs.length < 2) return null;
  let min = Infinity;
  for (let i = 1; i < runs.length; i++) min = Math.min(min, runs[i].getTime() - runs[i - 1].getTime());
  if (!Number.isFinite(min)) return null;
  return min / 60_000;
}

/** First limit message that applies to this schedule / owner, or null when everything fits. */
export function routineLimitError(
  userId: string,
  botId: string,
  schedule: string,
  timezone: string,
  opts: { excludeRoutineId?: string; checkCounts: boolean },
): string | null {
  if (env.routineMinIntervalMin > 0 && !schedule.startsWith('event:')) {
    const gap = minGapMinutes(schedule, timezone);
    if (gap !== null && gap < env.routineMinIntervalMin) return `Routines can run at most every ${env.routineMinIntervalMin} minutes.`;
  }
  if (!opts.checkCounts) return null;
  const exclude = opts.excludeRoutineId ?? '';
  if (env.routineMaxPerBot > 0) {
    const n = (db.prepare('SELECT COUNT(*) n FROM routines WHERE bot_id=? AND enabled=1 AND id<>?').get(botId, exclude) as any).n;
    if (n >= env.routineMaxPerBot) return `This bot already has ${n} active routines (the limit).`;
  }
  if (env.routineMaxPerUser > 0) {
    const n = (db.prepare('SELECT COUNT(*) n FROM routines WHERE enabled=1 AND id<>? AND bot_id IN (SELECT id FROM bots WHERE user_id=?)').get(exclude, userId) as any).n;
    if (n >= env.routineMaxPerUser) return `You already have ${n} active routines across your bots (the limit).`;
  }
  return null;
}

export function runsInLastDay(userId: string): number {
  return (db.prepare('SELECT COUNT(*) n FROM routine_runs WHERE user_id=? AND at>=?').get(userId, now() - DAY_MS) as any).n;
}

/** Remember a run and prune anything older than 48 h. */
export function recordRun(userId: string, routineId: string) {
  db.prepare('INSERT INTO routine_runs(user_id,routine_id,at) VALUES (?,?,?)').run(userId, routineId, now());
  db.prepare('DELETE FROM routine_runs WHERE user_id=? AND at<?').run(userId, now() - 2 * DAY_MS);
}

// ---------- in-flight tracking ----------

const inFlight = new Map<string, Promise<void>>();

export function markInFlight(routineId: string, p: Promise<void>) {
  inFlight.set(routineId, p);
  const clear = () => { if (inFlight.get(routineId) === p) inFlight.delete(routineId); };
  p.then(clear, clear);
}

export const isInFlight = (routineId: string) => inFlight.has(routineId);

export type StartGate = { ok: true } | { ok: false; reason: string };

/**
 * True when the bot's pending turn is a self approval: taskbot's own work parks such a row unattended,
 * so it must not hold up a routine. User and routine approvals keep blocking as before. A row whose
 * stored state cannot be read keeps blocking, as before.
 */
function pendingSelfApproval(botId: string): boolean {
  const rows = db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').all(botId) as any[];
  return rows.length > 0 && rows.every((r) => {
    try { return (JSON.parse(r.state) as { origin?: string }).origin === 'self'; } catch { return false; }
  });
}

export function canStartRun(botId: string, routineId: string, userId: string, manual: boolean): StartGate {
  if (isInFlight(routineId)) return { ok: false, reason: 'already running' };
  if (db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId) && !pendingSelfApproval(botId)) return { ok: false, reason: 'waiting for an approval' };
  if (!manual && env.routineMaxRunsPerDay > 0 && runsInLastDay(userId) >= env.routineMaxRunsPerDay) {
    return { ok: false, reason: `daily limit of ${env.routineMaxRunsPerDay} runs reached` };
  }
  return { ok: true };
}

// ---------- skip notes (at most one per routine per UTC day) ----------

const skipDays = new Map<string, string>();

export function noteSkip(botId: string, routineId: string, name: string, reason: string) {
  const day = new Date(now()).toISOString().slice(0, 10);
  if (skipDays.get(routineId) === day) return;
  skipDays.set(routineId, day);
  appendRow(botId, 'event', { type: 'event', event: 'routine-updated', text: `Routine skipped: ${name} (${reason})`, ref: routineId });
}

// ---------- buffered events ----------

export function bufferEvent(routineId: string, payload: string) {
  db.prepare('INSERT INTO routine_event_buffer(routine_id,payload,at) VALUES (?,?,?)').run(routineId, payload, now());
}

/** Oldest first; deletes the rows it returns. */
export function takeBuffered(routineId: string): string[] {
  const rows = db.prepare('SELECT payload FROM routine_event_buffer WHERE routine_id=? ORDER BY at, id').all(routineId) as any[];
  db.prepare('DELETE FROM routine_event_buffer WHERE routine_id=?').run(routineId);
  return rows.map((r) => r.payload);
}

export function clearBuffer(routineId: string) {
  db.prepare('DELETE FROM routine_event_buffer WHERE routine_id=?').run(routineId);
}

export const bufferedRoutineIds = (): string[] => (db.prepare('SELECT DISTINCT routine_id FROM routine_event_buffer').all() as any[]).map((r) => r.routine_id);
