import { Cron } from 'croner';
import { db, now } from './db.js';
import { env } from './env.js';
import { appendRow } from './store.js';
import type { Routine } from './types.js';
import { isEventSchedule, setEventRoutineEnabled } from './triggers.js';
import {
  bufferedRoutineIds,
  bufferEvent,
  canStartRun,
  clearBuffer,
  isInFlight,
  markInFlight,
  noteSkip,
  recordRun,
  takeBuffered,
  type StartGate,
} from './routine-limits.js';

const MAX_BUFFERED_EVENTS = 20;
const MAX_EVENT_TEXT = 8000;
const FLUSH_FLOOR_MS = 1000;

const jobs = new Map<string, Cron>();
const flushTimers = new Map<string, NodeJS.Timeout>();
let enqueueFn: ((botId: string, t: any) => Promise<void>) | null = null;

export function initRoutines(enqueue: (botId: string, t: any) => Promise<void>) {
  enqueueFn = enqueue;
  const all = db.prepare("SELECT * FROM routines WHERE enabled=1 AND schedule NOT LIKE 'event:%'").all() as any[];
  for (const r of all) scheduleRoutine({ id: r.id, botId: r.bot_id, name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone } as Routine);
  for (const id of bufferedRoutineIds()) scheduleFlush(id);
  console.log(`[routines] scheduled ${jobs.size}`);
}

export function scheduleRoutine(r: Pick<Routine, 'id' | 'botId' | 'name' | 'prompt' | 'schedule' | 'timezone'>) {
  if (isEventSchedule(r.schedule)) { void setEventRoutineEnabled(r.id, true); return; }
  unscheduleRoutine(r.id);
  try {
    const job = new Cron(r.schedule, { timezone: r.timezone || 'UTC', protect: true }, () => { runRoutine(r.id); });
    jobs.set(r.id, job);
  } catch (e) {
    console.warn('[routines] bad schedule', r.id, r.schedule, (e as Error).message);
  }
}

export function unscheduleRoutine(id: string) {
  const row = db.prepare('SELECT schedule FROM routines WHERE id=?').get(id) as any;
  if (row && isEventSchedule(row.schedule)) void setEventRoutineEnabled(id, false);
  jobs.get(id)?.stop();
  jobs.delete(id);
  const timer = flushTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    flushTimers.delete(id);
  }
  clearBuffer(id);
}

/** Start one routine run, unless a guardrail says no. Never throws; the caller shows `reason`. */
export function runRoutine(id: string, opts: { manual?: boolean; prompt?: string } = {}): StartGate {
  const r = db.prepare('SELECT r.*, b.user_id FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=?').get(id) as any;
  if (!r || !enqueueFn) return { ok: false, reason: 'no such routine' };
  const gate = canStartRun(r.bot_id, id, r.user_id, !!opts.manual);
  if (!gate.ok) {
    if (!opts.manual) noteSkip(r.bot_id, id, r.name, gate.reason);
    return gate;
  }
  db.prepare('UPDATE routines SET last_run_at=? WHERE id=?').run(now(), id);
  appendRow(r.bot_id, 'event', { type: 'event', event: 'routine-run', text: `Running routine: ${r.name}`, ref: id });
  recordRun(r.user_id, id);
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
  if (!res.ok && res.reason === 'waiting for an approval') {
    bufferEvent(routineId, payload);
    scheduleFlush(routineId);
  }
}

/** One timer per routine, firing at `last_run_at + window` (never sooner than a second from now). */
function scheduleFlush(routineId: string) {
  if (flushTimers.has(routineId)) return;
  const r = db.prepare('SELECT last_run_at FROM routines WHERE id=?').get(routineId) as any;
  const due = r?.last_run_at != null ? r.last_run_at + env.routineEventWindowSec * 1000 : Date.now();
  const timer = setTimeout(() => {
    flushTimers.delete(routineId);
    flushRoutine(routineId);
  }, Math.max(FLUSH_FLOOR_MS, due - Date.now()));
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
  if (!res.ok && (res.reason === 'already running' || res.reason === 'waiting for an approval')) {
    for (const p of payloads) bufferEvent(routineId, p); // put them back, oldest first
    scheduleFlush(routineId);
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
