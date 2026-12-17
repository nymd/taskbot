import { db } from '../db.js';
import { isFullyPaused } from '../agent/origin.js';
import { extract, type Extraction } from './extract.js';
import { filePath, replaceParts } from './store.js';

export type Extractor = (path: string, name: string, signal?: AbortSignal) => Promise<Extraction>;

/** A job runs one file at a time. The queue only holds ids until started; new rows arrive through
 *  enqueueExtraction and the restart re-queue in startExtractionJobs, never by polling the table. */
let queue: string[] = [];
let running: { id: string; controller: AbortController } | null = null;
let started = false;
/** Bumped by resetJobsForTests so a late-settling job cannot touch the state of a newer one. */
let generation = 0;
let extractor: Extractor = extract;
let recheckTimer: ReturnType<typeof setInterval> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
let timings = { recheckMs: 5_000, pollMs: 1_000, timeoutMs: 10 * 60_000 };

const hasReadableText = (parts: { status: string; text: string }[]): boolean =>
  parts.some((p) => (p.status === 'ok' || p.status === 'unclear') && p.text.trim() !== '');

const stillExists = (id: string): boolean => !!db.prepare('SELECT 1 FROM files WHERE id=?').get(id);

const userIdOf = (id: string): string | undefined =>
  (db.prepare('SELECT user_id FROM files WHERE id=?').get(id) as { user_id: string } | undefined)?.user_id;

function pump(): void {
  if (!started || running) return;
  for (let i = 0; i < queue.length; i++) {
    const userId = userIdOf(queue[i]);
    if (userId === undefined) {
      queue.splice(i, 1);
      i--;
      continue;
    }
    // A paused user's job stays queued and does not block the ones behind it.
    if (isFullyPaused(userId)) continue;
    const [id] = queue.splice(i, 1);
    void runJob(id);
    return;
  }
}

function finishFailed(id: string): void {
  if (!stillExists(id)) return;
  const parts = db.prepare('SELECT text,status FROM file_parts WHERE file_id=?').all(id) as { text: string; status: string }[];
  if (hasReadableText(parts)) {
    db.prepare("UPDATE files SET status='partial' WHERE id=?").run(id);
  } else if (parts.length) {
    db.prepare("UPDATE files SET status='unreadable' WHERE id=?").run(id);
  } else {
    replaceParts(id, 'unreadable', [{ ord: 0, label: 'document', kind: 'text', text: '', status: 'skipped', note: 'This file could not be read.' }]);
  }
}

function succeed(id: string, result: Extraction): void {
  if (!stillExists(id)) return;
  if (result.status === 'unreadable') {
    const old = db.prepare('SELECT text,status FROM file_parts WHERE file_id=?').all(id) as { text: string; status: string }[];
    if (hasReadableText(old)) {
      // The old parts were readable and the new result is not: keep the old parts.
      db.prepare("UPDATE files SET status='partial', attempts=0 WHERE id=?").run(id);
      return;
    }
  }
  replaceParts(id, result.status, result.parts);
  db.prepare('UPDATE files SET attempts=0 WHERE id=?').run(id);
}

/** The whole job including its bookkeeping. A database throw outside the extractor (SQLITE_BUSY, a
 *  full disk) is logged, frees the running slot and keeps the queue pumping instead of escaping as
 *  an unhandled rejection that ends the process. */
async function runJob(id: string): Promise<void> {
  const gen = generation;
  try {
    await runJobOnce(id);
  } catch (err: any) {
    console.warn(`[files] extraction job bookkeeping for ${id} failed: ${err?.message ?? err}`);
    if (generation !== gen) return;
    running = null;
    try {
      pump();
    } catch (err2: any) {
      console.warn(`[files] pump after the failed bookkeeping for ${id}: ${err2?.message ?? err2}`);
    }
  }
}

async function runJobOnce(id: string): Promise<void> {
  const gen = generation;
  const row = db.prepare('SELECT user_id,name,attempts FROM files WHERE id=?').get(id) as { user_id: string; name: string; attempts: number } | undefined;
  // A missing row drops the job; a row already at 2 attempts is finished as failed without running.
  if (!row) return;
  if (row.attempts >= 2) {
    finishFailed(id);
    pump();
    return;
  }
  // The attempt counts before the work starts, so a crash still counts.
  db.prepare('UPDATE files SET attempts=attempts+1 WHERE id=?').run(id);
  const attempts = row.attempts + 1;
  const controller = new AbortController();
  running = { id, controller };
  let timedOut = false;
  let paused = false;
  const myTimeout = setTimeout(() => { timedOut = true; controller.abort(); }, timings.timeoutMs);
  myTimeout.unref();
  const myPoll = setInterval(() => {
    if (isFullyPaused(row.user_id)) {
      paused = true;
      controller.abort();
    }
  }, timings.pollMs);
  myPoll.unref();
  timeoutTimer = myTimeout;
  pollTimer = myPoll;
  const settle = (): void => {
    clearTimeout(myTimeout);
    clearInterval(myPoll);
    if (timeoutTimer === myTimeout) timeoutTimer = null;
    if (pollTimer === myPoll) pollTimer = null;
  };
  try {
    const result = await extractor(filePath(id), row.name, controller.signal);
    settle();
    if (generation !== gen) return;
    running = null;
    succeed(id, result);
    pump();
  } catch (err: any) {
    settle();
    if (generation !== gen) return;
    running = null;
    if (paused) {
      // The pause aborted the job: the attempt does not count and the job stays queued.
      db.prepare('UPDATE files SET attempts=attempts-1 WHERE id=? AND attempts>0').run(id);
      if (stillExists(id)) queue.push(id);
      pump();
      return;
    }
    const cancelled = controller.signal.aborted && !timedOut;
    if (cancelled || !stillExists(id)) {
      pump();
      return;
    }
    console.warn(`[files] extraction of ${id} failed: ${err?.message ?? err}`);
    if (attempts < 2) {
      queue.push(id);
    } else {
      finishFailed(id);
    }
    pump();
  }
}

/** Queues one file for extraction, deduplicated. It stays queued until the queue starts it. */
export function enqueueExtraction(fileId: string): void {
  if (queue.includes(fileId) || running?.id === fileId) return;
  queue.push(fileId);
  pump();
}

/** Re-queues every status='processing' row, oldest first, and starts the queue. */
export function startExtractionJobs(): void {
  started = true;
  const rows = db.prepare("SELECT id FROM files WHERE status='processing' ORDER BY created_at, id").all() as { id: string }[];
  for (const r of rows) {
    if (r.id === running?.id) continue;
    if (!queue.includes(r.id)) queue.push(r.id);
  }
  if (!recheckTimer) {
    recheckTimer = setInterval(() => pump(), timings.recheckMs);
    recheckTimer.unref();
  }
  pump();
}

/** Drops a queued job and aborts the running one. */
export function cancelExtraction(fileId: string): void {
  const i = queue.indexOf(fileId);
  if (i >= 0) queue.splice(i, 1);
  if (running?.id === fileId) running.controller.abort();
}

/** True while the file is queued or running. */
export function isExtracting(fileId: string): boolean {
  return queue.includes(fileId) || running?.id === fileId;
}

export function setExtractorForTests(fn: Extractor | null): void {
  extractor = fn ?? extract;
}

export function setJobTimingsForTests(t: { recheckMs?: number; pollMs?: number; timeoutMs?: number }): void {
  timings = { ...timings, ...t };
  if (recheckTimer) {
    clearInterval(recheckTimer);
    recheckTimer = setInterval(() => pump(), timings.recheckMs);
    recheckTimer.unref();
  }
}

/** Resolves when nothing runs and no queued job is runnable; a paused user's jobs do not count. */
export async function waitForJobsForTests(): Promise<void> {
  for (;;) {
    const busy = running !== null || queue.some((id) => {
      const userId = userIdOf(id);
      return userId !== undefined && !isFullyPaused(userId);
    });
    if (!busy) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function resetJobsForTests(): void {
  generation++;
  queue = [];
  if (running) {
    running.controller.abort();
    running = null;
  }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
  if (recheckTimer) { clearInterval(recheckTimer); recheckTimer = null; }
  started = false;
  extractor = extract;
}