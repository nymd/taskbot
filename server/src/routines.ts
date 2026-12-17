import { Cron } from 'croner';
import { db, now } from './db.js';
import { env } from './env.js';
import { isAllowedUser } from './lib/auth.js';
import { isFullyPaused } from './agent/origin.js';
import { appendRow } from './store.js';
import type { Routine } from './types.js';
import { isEventSchedule, setEventRoutineEnabled } from './triggers.js';
import { recordPausedMissed } from './missed.js';
import {
  bufferedRoutineIds,
  bufferEvent,
  canStartRun,
  clearBuffer,
  isInFlight,
  markInFlight,
  minGapMinutes,
  noteSkip,
  recordRun,
  takeBuffered,
  type StartGate,
} from './routine-limits.js';

const MAX_BUFFERED_EVENTS = 20;
const MAX_EVENT_TEXT = 8000;
const FLUSH_FLOOR_MS = 1000;
/** Re-buffering because an approval is pending: don't churn the queue every second. */
const APPROVAL_RETRY_FLOOR_MS = 30_000;
/** A cron callback arriving later than this past its scheduled time means the machine was asleep or
 *  blocked; missed-run detection owns those fires instead. */
const CRON_LATE_MS = 3 * 60_000;

const jobs = new Map<string, Cron>();
const flushTimers = new Map<string, NodeJS.Timeout>();
const expectedFireMs = new Map<string, number>();
let enqueueFn: ((botId: string, t: any) => Promise<void>) | null = null;
let lastFlushDelayMs = -1;

/** Test hook: the delay (ms) passed to the most recent `setTimeout` by `scheduleFlush`. */
export function lastFlushDelay(): number {
  return lastFlushDelayMs;
}

export function initRoutines(enqueue: (botId: string, t: any) => Promise<void>) {
  enqueueFn = enqueue;
  const all = db.prepare("SELECT * FROM routines WHERE enabled=1 AND schedule NOT LIKE 'event:%'").all() as any[];
  for (const r of all) {
    if (env.routineMinIntervalMin > 0) {
      const gap = minGapMinutes(r.schedule, r.timezone);
      if (gap !== null && gap < env.routineMinIntervalMin) {
        db.prepare('UPDATE routines SET enabled=0 WHERE id=?').run(r.id);
        appendRow(r.bot_id, 'event', {
          type: 'event',
          event: 'routine-updated',
          text: `Routine paused: ${r.name} (runs more often than every ${env.routineMinIntervalMin} minutes; change its schedule to turn it back on)`,
          ref: r.id,
        });
        console.log(`[routines] paused ${r.id} (${r.name}): every ${gap} min is below the ${env.routineMinIntervalMin} min minimum`);
        continue;
      }
    }
    scheduleRoutine({ id: r.id, botId: r.bot_id, name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone } as Routine);
  }
  for (const id of bufferedRoutineIds()) scheduleFlush(id);
  console.log(`[routines] scheduled ${jobs.size}`);
}

export function scheduleRoutine(r: Pick<Routine, 'id' | 'botId' | 'name' | 'prompt' | 'schedule' | 'timezone'>) {
  if (isEventSchedule(r.schedule)) { void setEventRoutineEnabled(r.id, true); return; }
  unscheduleRoutine(r.id);
  try {
    const job = new Cron(r.schedule, { timezone: r.timezone || 'UTC', protect: true }, () => { handleCronFire(r.id); });
    jobs.set(r.id, job);
    expectedFireMs.set(r.id, nextFireMs(r.id) ?? -1);
  } catch (e) {
    console.warn('[routines] bad schedule', r.id, r.schedule, (e as Error).message);
  }
}

export function unscheduleRoutine(id: string) {
  const row = db.prepare('SELECT schedule FROM routines WHERE id=?').get(id) as any;
  if (row && isEventSchedule(row.schedule)) void setEventRoutineEnabled(id, false);
  jobs.get(id)?.stop();
  jobs.delete(id);
  expectedFireMs.delete(id);
  const timer = flushTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    flushTimers.delete(id);
  }
  clearBuffer(id);
}

/** The job's next scheduled fire, or null when there is no job. */
function nextFireMs(id: string): number | null {
  const job = jobs.get(id);
  if (!job) return null;
  try {
    return job.nextRun()?.getTime() ?? null;
  } catch {
    return null;
  }
}

/**
 * One cron fire: refresh the expected fire time, then run — unless the callback arrived more than
 * 3 minutes after the scheduled time (the machine was asleep or blocked), which missed-run detection
 * records instead. Returns whether the fire was late.
 */
export function handleCronFire(routineId: string, at: number = now()): boolean {
  const expected = expectedFireMs.get(routineId);
  expectedFireMs.set(routineId, nextFireMs(routineId) ?? -1);
  if (expected == null || at - expected <= CRON_LATE_MS) {
    runRoutine(routineId);
    return false;
  }
  return true;
}

/** Test hook: drives one cron fire for `routineId` at wall-clock time `at`. */
export const cronFireForTests = (routineId: string, at: number): boolean => handleCronFire(routineId, at);

/** Start one routine run, unless a guardrail says no. Never throws; the caller shows `reason`. */
export function runRoutine(id: string, opts: { manual?: boolean; prompt?: string } = {}): StartGate {
  const r = db.prepare('SELECT r.*, b.user_id FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=?').get(id) as any;
  if (!r || !enqueueFn) return { ok: false, reason: 'no such routine' };
  if (!isAllowedUser(r.user_id)) return { ok: false, reason: 'user not allowed' };
  if (isFullyPaused(r.user_id)) {
    // A lost scheduled or manual run is recorded as missed; event runs have no fire to miss.
    if (!(isEventSchedule(r.schedule) && !opts.manual)) recordPausedMissed(r, now());
    return { ok: false, reason: 'paused' };
  }
  const gate = canStartRun(r.bot_id, id, r.user_id, !!opts.manual);
  if (!gate.ok) {
    if (!opts.manual) noteSkip(r.bot_id, id, r.name, gate.reason);
    return gate;
  }
  db.prepare('UPDATE routines SET last_run_at=? WHERE id=?').run(now(), id);
  appendRow(r.bot_id, 'event', { type: 'event', event: 'routine-run', text: `Running routine: ${r.name}`, ref: id });
  recordRun(r.user_id, id); // every started run counts toward the daily cap, event runs included
  const p = enqueueFn(r.bot_id, { type: 'routine', routineId: id, name: r.name, prompt: opts.prompt ?? r.prompt });
  markInFlight(id, p);
  p.then(() => scheduleFlush(id), () => scheduleFlush(id));
  return { ok: true };
}

/** An app event for an event routine: run now, or buffer it and flush once the current run ends. */
export function handleRoutineEvent(routineId: string, prompt: string, payload: string): void {
  const r = db.prepare('SELECT last_run_at FROM routines WHERE id=?').get(routineId) as any;
  if (!r) return;
  const windowMs = env.routineEventWindowSec * 1000;
  const recent = windowMs > 0 && r.last_run_at != null && Date.now() - r.last_run_at < windowMs;
  if (isInFlight(routineId) || recent) {
    bufferEvent(routineId, payload);
    scheduleFlush(routineId);
    return;
  }
  const res = runRoutine(routineId, { prompt });
  if (!res.ok && (res.reason === 'waiting for an approval' || res.reason === 'paused')) {
    bufferEvent(routineId, payload);
    scheduleFlush(routineId, APPROVAL_RETRY_FLOOR_MS);
  }
}

/** One timer per routine, firing at `last_run_at + window` (never sooner than `minMs` from now). */
function scheduleFlush(routineId: string, minMs: number = FLUSH_FLOOR_MS) {
  if (flushTimers.has(routineId)) return;
  const r = db.prepare('SELECT last_run_at FROM routines WHERE id=?').get(routineId) as any;
  const due = r?.last_run_at != null ? r.last_run_at + env.routineEventWindowSec * 1000 : Date.now();
  const delay = Math.max(minMs, due - Date.now());
  lastFlushDelayMs = delay;
  const timer = setTimeout(() => {
    flushTimers.delete(routineId);
    flushRoutine(routineId);
  }, delay);
  timer.unref();
  flushTimers.set(routineId, timer);
}

function flushRoutine(routineId: string) {
  if (isInFlight(routineId)) return; // the run's settle handler re-schedules
  const payloads = takeBuffered(routineId);
  if (!payloads.length) return;
  const r = db.prepare('SELECT * FROM routines WHERE id=?').get(routineId) as any;
  if (!r || !r.enabled) {
    clearBuffer(routineId);
    return;
  }
  const res = runRoutine(routineId, { prompt: flushPrompt(r, payloads) });
  if (!res.ok && (res.reason === 'already running' || res.reason === 'waiting for an approval' || res.reason === 'paused')) {
    for (const p of payloads) bufferEvent(routineId, p); // put them back, oldest first
    scheduleFlush(routineId, res.reason === 'already running' ? FLUSH_FLOOR_MS : APPROVAL_RETRY_FLOOR_MS);
  }
}

function flushPrompt(r: any, payloads: string[]): string {
  const slug = isEventSchedule(r.schedule) ? r.schedule.slice(6) : r.schedule;
  const kept: string[] = [];
  let text = '';
  for (const p of payloads.slice(0, MAX_BUFFERED_EVENTS)) {
    const candidate = kept.length ? `${text}\n---\n${p}` : p;
    if (candidate.length > MAX_EVENT_TEXT) break;
    text = candidate;
    kept.push(p);
  }
  let out = `${r.prompt}\n\n[${kept.length} events: ${slug}]\n${text}`;
  const dropped = payloads.length - kept.length;
  if (dropped > 0) out += `\n(${dropped} more events were dropped)`;
  return out;
}
