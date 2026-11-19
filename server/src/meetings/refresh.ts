import { db } from '../db.js';
import { env } from '../env.js';
import { buildNotesMarkdown } from './pipeline.js';
import { updateDocMarkdown } from './google.js';

/**
 * Rewrite a meeting's Google Doc after a speaker rename. A rename marks the meeting dirty and
 * schedules a refresh; the timer debounces so a burst of renames rewrites the Doc once, a minute
 * after the last one.
 */

const DEFAULT_DELAY_MS = 60_000;
const MAX_RESCHEDULES = 30;

const timers = new Map<string, NodeJS.Timeout>();
const reschedules = new Map<string, number>();
const running = new Set<string>();

let delayOverride: number | null = null;

/** Test hook: override the refresh delay (null restores the 60 s default), including reschedules. */
export function setRefreshDelayForTests(ms: number | null): void {
  delayOverride = ms;
}

/** Test hook: how many refreshes are currently scheduled (not the ones already running). */
export function pendingRefreshesForTests(): number {
  return timers.size;
}

function clearTimer(meetingId: string): void {
  const t = timers.get(meetingId);
  if (t) {
    clearTimeout(t);
    timers.delete(meetingId);
  }
}

export function scheduleDocRefresh(meetingId: string, delayMs = DEFAULT_DELAY_MS): void {
  clearTimer(meetingId);
  const delay = delayOverride ?? delayMs;
  const timer = setTimeout(() => {
    timers.delete(meetingId);
    void refreshDocNow(meetingId);
  }, delay);
  timer.unref?.();
  timers.set(meetingId, timer);
}

export function cancelDocRefresh(meetingId: string): void {
  clearTimer(meetingId);
  reschedules.delete(meetingId);
}

export async function refreshDocNow(meetingId: string): Promise<void> {
  if (running.has(meetingId)) {
    scheduleDocRefresh(meetingId);
    return;
  }
  const m = db.prepare('SELECT * FROM meetings WHERE id=?').get(meetingId) as any;
  if (!m) return;
  if (m.doc_id == null) {
    // The Doc does not exist yet: if the pipeline is still running, wait for it to publish.
    if (m.status !== 'done' && m.status !== 'failed') {
      const count = (reschedules.get(meetingId) ?? 0) + 1;
      if (count > MAX_RESCHEDULES) return;
      reschedules.set(meetingId, count);
      scheduleDocRefresh(meetingId);
    }
    return;
  }
  running.add(meetingId);
  try {
    // Clear the flag before the call: a rename landing during it sets the flag again and schedules
    // another refresh, so the change is never lost. On failure the flag goes back to 1.
    db.prepare('UPDATE meetings SET doc_dirty=0 WHERE id=?').run(meetingId);
    const account = env.meetingsNotesAccount || (m.calendar_account as string | null) || null;
    await updateDocMarkdown(m.user_id as string, account, m.doc_id as string, buildNotesMarkdown(m));
    reschedules.delete(meetingId);
  } catch (e: any) {
    db.prepare('UPDATE meetings SET doc_dirty=1 WHERE id=?').run(meetingId);
    console.warn(`[meetings] doc refresh ${meetingId}: ${e?.message ?? e}`);
  } finally {
    running.delete(meetingId);
  }
}

/** Re-schedule a Doc rewrite for every meeting left dirty with a Doc (after a restart). */
export function resumeDirtyDocs(): number {
  const rows = db.prepare('SELECT id FROM meetings WHERE doc_dirty=1 AND doc_id IS NOT NULL').all() as any[];
  for (const r of rows) scheduleDocRefresh(r.id as string);
  return rows.length;
}
