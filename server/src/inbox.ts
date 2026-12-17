import { Hono } from 'hono';
import { db, now } from './db.js';
import { hub } from './lib/hub.js';
import { newId } from './lib/ids.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { notifyUser } from './push.js';
import { notifyDevices } from './apns.js';
import { isFullyPaused } from './agent/origin.js';
import type { InboxItem, InboxKind, InboxPriority, InboxSettings, InboxStatus } from './types.js';
import { parseArea, type Area } from './area.js';

/**
 * The "Needs you" inbox: bots file findings and decisions here for one user, with dedupe, priority
 * ordering, working hours and a minute tick that reopens snoozes and flushes deferred pushes.
 * Owns its own tables; imports nothing from the modules that file items.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS inbox_items (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  bot_id TEXT,
  kind TEXT NOT NULL,
  priority TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  recommendation TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT NOT NULL DEFAULT '',
  due_at INTEGER,
  status TEXT NOT NULL,
  snoozed_until INTEGER,
  push_pending INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS inbox_items_user ON inbox_items(user_id, created_at);
CREATE TABLE IF NOT EXISTS inbox_settings (
  user_id TEXT PRIMARY KEY,
  work_start TEXT NOT NULL,
  work_end TEXT NOT NULL,
  timezone TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbox_sources (
  user_id TEXT NOT NULL,
  source TEXT NOT NULL,
  dismissals INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, source));
`);

// Idempotent column migration for inbox_items, which this module creates after db.ts has loaded.
{
  const cols = db.prepare('PRAGMA table_info(inbox_items)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'area')) db.exec('ALTER TABLE inbox_items ADD COLUMN area TEXT');
}

const DAY_MS = 24 * 60 * 60 * 1000;
const TITLE_MAX = 200;
const TEXT_MAX = 4000;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const DISMISS_BEFORE_QUIET = 3;
const RECENT_DISMISS_MS = 7 * DAY_MS;
const PRIORITY_ORDER: InboxPriority[] = ['urgent', 'normal', 'low'];
const STATUSES: InboxStatus[] = ['open', 'snoozed', 'done', 'dismissed'];
const HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The stored value, or the replacement when it is a real HH:MM; null when the caller sent something else. */
function pickTime(sent: unknown, stored: string): string | null {
  if (sent === undefined || sent === null) return stored;
  return typeof sent === 'string' && HM_RE.test(sent.trim()) ? sent.trim() : null;
}

/** The stored zone, or the replacement when Intl accepts it; null when the caller sent something else. */
function pickZone(sent: unknown, stored: string): string | null {
  if (sent === undefined || sent === null) return stored;
  const tz = typeof sent === 'string' ? sent.trim() : '';
  if (!tz) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }); // throws on a bad zone
  } catch {
    return null;
  }
  return tz;
}

export interface NewInboxItem {
  botId?: string | null;
  kind: InboxKind;
  priority?: InboxPriority;
  title: string;
  body?: string;
  recommendation?: string;
  source?: string;
  dedupeKey?: string;
  dueAt?: number | null;
  area?: Area;
}

type ClockFn = () => number;
let clockFn: ClockFn | null = null;
let notifyFn: ((userId: string) => Promise<void>) | null = null;

/**
 * Denies a pending self approval when its inbox item is dismissed or done (registered from agent/loop.ts
 * so this module does not import it). Returning nothing is enough; throwing here must not break the PATCH.
 */
type ApprovalDismissFn = (userId: string, approvalId: string) => void;
let approvalDismissFn: ApprovalDismissFn | null = null;
export function setApprovalDismissHandler(fn: ApprovalDismissFn | null): void {
  approvalDismissFn = fn;
}

/** Freeze time for this module (tests); null restores the wall clock. */
export function setInboxClockForTests(fn: (() => number) | null): void {
  clockFn = fn;
}

/** Replace the push delivery (tests); null restores notifyUser. */
export function setNotifyForTests(fn: ((userId: string) => Promise<void>) | null): void {
  notifyFn = fn;
}

const clock = (): number => (clockFn ? clockFn() : now());

function push(userId: string): void {
  const fn = notifyFn ?? notifyUser;
  void fn(userId).catch(() => {});
}

function rowItem(r: any): InboxItem {
  return {
    id: r.id,
    botId: r.bot_id ?? null,
    kind: r.kind,
    priority: r.priority,
    title: r.title,
    body: r.body,
    recommendation: r.recommendation,
    source: r.source,
    dedupeKey: r.dedupe_key,
    dueAt: r.due_at ?? null,
    status: r.status,
    snoozedUntil: r.snoozed_until ?? null,
    area: r.area === 'work' || r.area === 'personal' ? r.area : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const clamp = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);

const text = (v: unknown): string => (typeof v === 'string' ? clamp(v, TEXT_MAX) : '');

function settingsRow(userId: string): InboxSettings {
  const r = db.prepare('SELECT * FROM inbox_settings WHERE user_id=?').get(userId) as any;
  return r ? { workStart: r.work_start, workEnd: r.work_end, timezone: r.timezone } : { workStart: '09:00', workEnd: '18:00', timezone: 'UTC' };
}

function minutesOf(hm: string): number {
  const [h, m] = hm.split(':').map(Number);
  return h * 60 + m;
}

function localHourMinute(at: number, tz: string): string {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return `${p.hour}:${p.minute}`;
}

/** True when `at` falls inside [workStart, workEnd) in the user's timezone; a window that wraps midnight. */
export function inWorkingHours(userId: string, at: number): boolean {
  // A user who never set working hours has no restriction: urgent pushes are delivered right away.
  if (!db.prepare('SELECT 1 FROM inbox_settings WHERE user_id=?').get(userId)) return true;
  const s = settingsRow(userId);
  let tz = s.timezone;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }); // throws on a bad zone
  } catch {
    tz = 'UTC';
  }
  const start = minutesOf(s.workStart);
  const end = minutesOf(s.workEnd);
  if (start === end) return true; // always open
  const cur = minutesOf(localHourMinute(at, tz));
  return start < end ? cur >= start && cur < end : cur >= start || cur < end;
}

function bumpDismissals(userId: string, source: string): void {
  if (!source) return;
  db.prepare('INSERT INTO inbox_sources(user_id,source,dismissals) VALUES (?,?,0) ON CONFLICT(user_id,source) DO NOTHING').run(userId, source);
  db.prepare('UPDATE inbox_sources SET dismissals = dismissals + 1 WHERE user_id=? AND source=?').run(userId, source);
}

/** Clear the dismissal count of a source: the user dealt with something from it. */
function resetDismissals(userId: string, source: string): void {
  if (!source) return;
  db.prepare('UPDATE inbox_sources SET dismissals=0 WHERE user_id=? AND source=?').run(userId, source);
}

const dismissalsOf = (userId: string, source: string): number =>
  ((db.prepare('SELECT dismissals FROM inbox_sources WHERE user_id=? AND source=?').get(userId, source) as any)?.dismissals ?? 0);

/** An urgent item is pushed now inside the working window; outside it the tick sends it once the window opens. */
function setPushPending(userId: string, itemId: string, at: number, defer: boolean, source: string): void {
  if (inWorkingHours(userId, at)) {
    push(userId);
    notifyDevices(userId, { kind: source === 'approval' ? 'approval' : 'inbox', id: itemId });
    // The immediate send answers any earlier deferral flag, so the tick does not send the item again.
    db.prepare('UPDATE inbox_items SET push_pending=0 WHERE id=?').run(itemId);
    return;
  }
  if (defer) db.prepare('UPDATE inbox_items SET push_pending=1 WHERE id=?').run(itemId);
}

/** The newest item of this user with this dedupe key, or null; "newest" is created_at DESC, rowid DESC. */
const newestWithKey = (userId: string, dedupeKey: string): any | null =>
  db.prepare('SELECT * FROM inbox_items WHERE user_id=? AND dedupe_key=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(userId, dedupeKey) as any;

const insertItem = db.prepare(
  `INSERT INTO inbox_items(id,user_id,bot_id,kind,priority,title,body,recommendation,source,dedupe_key,due_at,status,snoozed_until,area,push_pending,created_at,updated_at)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,'open',NULL,?,0,?,?)`,
);

/** File something for the user's inbox; updates the newest open/snoozed item with the same dedupe key. */
export function fileItem(userId: string, input: NewInboxItem): { item: InboxItem; created: boolean } {
  const t = clock();
  const kind = input.kind;
  const title = clamp(typeof input.title === 'string' ? input.title : '', TITLE_MAX);
  const source = typeof input.source === 'string' ? input.source.trim() : '';
  const dedupeKey = typeof input.dedupeKey === 'string' ? input.dedupeKey.trim() : '';
  const dueAt = typeof input.dueAt === 'number' && Number.isFinite(input.dueAt) ? input.dueAt : null;
  const priority = input.priority === 'urgent' || input.priority === 'low' ? input.priority : 'normal';
  const body = text(input.body);
  const recommendation = text(input.recommendation);
  const area = parseArea(input.area) ?? null;

  const prev = dedupeKey ? newestWithKey(userId, dedupeKey) : null;

  if (prev && (prev.status === 'open' || prev.status === 'snoozed')) {
    const urgent = priority === 'urgent' && prev.priority !== 'urgent';
    db.prepare('UPDATE inbox_items SET title=?, body=CASE WHEN ? IS NULL THEN body ELSE ? END, recommendation=CASE WHEN ? IS NULL THEN recommendation ELSE ? END, priority=CASE WHEN ? IS NULL THEN priority ELSE ? END, due_at=CASE WHEN ? IS NULL THEN due_at ELSE ? END, area=COALESCE(area, ?), updated_at=? WHERE id=?')
      .run(title,
        typeof input.body === 'string' ? body : null, body,
        typeof input.recommendation === 'string' ? recommendation : null, recommendation,
        input.priority === 'urgent' || input.priority === 'low' ? priority : null, priority,
        typeof input.dueAt === 'number' && Number.isFinite(input.dueAt) ? dueAt : null, dueAt,
        area, t, prev.id);
    if (urgent) {
      if (prev.status === 'snoozed') {
        db.prepare('UPDATE inbox_items SET push_pending=1 WHERE id=?').run(prev.id); // a snoozed item waits for its window after it reopens
      } else {
        setPushPending(userId, prev.id, t, !inWorkingHours(userId, t), typeof prev.source === 'string' ? prev.source : '');
      }
    }
    hub.emit(userId, { type: 'inbox' });
    return { item: rowItem(db.prepare('SELECT * FROM inbox_items WHERE id=?').get(prev.id)), created: false };
  }

  // A reliability or connection notice tracks its own incidents, so dismissing one does not hide the
  // next; every other source stays quiet about the same matter for a week. A matter that turned urgent
  // since the dismissal is an escalation, not a repeat: it gets past the quiet period.
  const dismissedRecently = !!prev && prev.status === 'dismissed' && t - prev.updated_at < RECENT_DISMISS_MS && source !== 'reliability' && source !== 'connection';
  const escalated = dismissedRecently && priority === 'urgent' && prev.priority !== 'urgent';
  if (dismissedRecently && !escalated) {
    return { item: rowItem(prev), created: false }; // dismissed recently: stay quiet about the same matter
  }

  // A silenced source stays silenced; an escalation keeps the urgency the caller asked for. Due
  // commitments are tracked on purpose, so their source is exempt from the dismissal demotion.
  const quiet = !escalated && source !== '' && source !== 'commitment' && dismissalsOf(userId, source) >= DISMISS_BEFORE_QUIET && kind !== 'decision';
  const finalPriority = quiet ? 'low' : priority;
  const id = newId('inb');
  // A re-file after the previous row is done or dismissed keeps the area the owner set (including 'none');
  // automatic writers only fill NULL.
  const storedArea = prev && prev.area != null ? prev.area : area;
  insertItem.run(id, userId, input.botId ?? null, kind, finalPriority, title, body, recommendation, source, dedupeKey, dueAt, storedArea, t, t);
  if (finalPriority === 'urgent') setPushPending(userId, id, t, !inWorkingHours(userId, t), source);
  hub.emit(userId, { type: 'inbox' });
  return { item: rowItem(db.prepare('SELECT * FROM inbox_items WHERE id=?').get(id)), created: true };
}

/** The user's items of one status: urgent first, then normal, then low, newest first. */
export function listItems(userId: string, opts?: { status?: InboxStatus; limit?: number }): InboxItem[] {
  const status = opts?.status ?? 'open';
  const raw = opts?.limit;
  const n = typeof raw === 'string' || typeof raw === 'number' ? Number(raw) : NaN;
  const limit = !Number.isFinite(n) || n < 1 ? DEFAULT_LIMIT : Math.min(Math.trunc(n), MAX_LIMIT);
  const rank = PRIORITY_ORDER.map((p, i) => `${p}=${i}`).join(',');
  const rows = db.prepare(
    `SELECT *, instr('${rank}', priority)/6 AS prank FROM inbox_items WHERE user_id=? AND status=? ORDER BY prank, created_at DESC, rowid DESC LIMIT ?`,
  ).all(userId, status, limit) as any[];
  return rows.map(rowItem);
}

/** Mark every open/snoozed item with this dedupe key done; leaves the source dismissal counts alone. */
export function resolveByKey(userId: string, dedupeKey: string): void {
  const key = typeof dedupeKey === 'string' ? dedupeKey.trim() : '';
  if (!key) return;
  const t = clock();
  const r = db.prepare("UPDATE inbox_items SET status='done', updated_at=? WHERE user_id=? AND dedupe_key=? AND status IN ('open','snoozed')").run(t, userId, key);
  if (r.changes > 0) hub.emit(userId, { type: 'inbox' });
}

/** Mark every open/snoozed item whose dedupe key starts with `prefix` done; LIKE-wildcards in the prefix are escaped. */
export function resolveByPrefix(userId: string, prefix: string): void {
  const p = typeof prefix === 'string' ? prefix.trim() : '';
  if (!p) return;
  // Escape the prefix so `%` and `_` in it match themselves, and the trailing `%` is the only wildcard.
  const escaped = p.replace(/[%_\\]/g, (ch) => `\\${ch}`);
  const t = clock();
  const r = db.prepare("UPDATE inbox_items SET status='done', updated_at=? WHERE user_id=? AND status IN ('open','snoozed') AND dedupe_key LIKE ? ESCAPE '\\'").run(t, userId, `${escaped}%`);
  if (r.changes > 0) hub.emit(userId, { type: 'inbox' });
}

/** Reopen snoozes that are due, then push every user with urgent items waiting whose window is open now. */
export function inboxTick(): void {
  const t = clock();
  const due = (db.prepare("SELECT user_id FROM inbox_items WHERE status='snoozed' AND snoozed_until IS NOT NULL AND snoozed_until<=?").all(t) as any[]).map((r) => r.user_id);
  if (due.length) db.prepare("UPDATE inbox_items SET status='open', snoozed_until=NULL, updated_at=? WHERE status='snoozed' AND snoozed_until IS NOT NULL AND snoozed_until<=?").run(t, t);
  for (const userId of new Set(due)) hub.emit(userId, { type: 'inbox' });
  for (const row of db.prepare("SELECT DISTINCT user_id FROM inbox_items WHERE push_pending=1 AND status='open'").all() as any[]) {
    if (!inWorkingHours(row.user_id, t)) continue;
    // Only open items are pushed now; a snoozed item keeps its flag, and a later tick delivers its
    // push once the reopen made the item open.
    const deferred = db.prepare("SELECT id, source FROM inbox_items WHERE user_id=? AND push_pending=1 AND status='open'").all(row.user_id) as any[];
    db.prepare("UPDATE inbox_items SET push_pending=0 WHERE user_id=? AND push_pending=1 AND status='open'").run(row.user_id);
    for (const it of deferred) notifyDevices(row.user_id, { kind: it.source === 'approval' ? 'approval' : 'inbox', id: it.id });
    push(row.user_id);
  }
}

export function initInbox(): void {
  setInterval(inboxTick, 60_000).unref();
}

/** /api/inbox: the attention inbox. */
export const inboxApi = new Hono<AuthVars>();
inboxApi.use('*', requireUser);

inboxApi.get('/settings', (c) => c.json(settingsRow(c.get('user').id)));

inboxApi.put('/settings', async (c) => {
  const userId = c.get('user').id;
  const body = (await c.req.json().catch(() => null)) as Partial<InboxSettings> | null;
  const cur = settingsRow(userId);
  const workStart = pickTime(body?.workStart, cur.workStart);
  const workEnd = pickTime(body?.workEnd, cur.workEnd);
  const timezone = pickZone(body?.timezone, cur.timezone);
  if (!workStart || !workEnd || !timezone) return c.json({ error: 'workStart and workEnd must be HH:MM and timezone must be a real zone' }, 400);
  db.prepare('INSERT INTO inbox_settings(user_id,work_start,work_end,timezone) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET work_start=excluded.work_start, work_end=excluded.work_end, timezone=excluded.timezone')
    .run(userId, workStart, workEnd, timezone);
  return c.json(settingsRow(userId));
});

inboxApi.get('/', (c) => {
  const status = c.req.query('status') ?? 'open';
  if (!STATUSES.includes(status as InboxStatus)) return c.json({ error: 'unknown status' }, 400);
  return c.json({ items: listItems(c.get('user').id, { status: status as InboxStatus, limit: Number(c.req.query('limit') ?? '') }) });
});

inboxApi.patch('/:id', async (c) => {
  const userId = c.get('user').id;
  const row = db.prepare('SELECT * FROM inbox_items WHERE id=? AND user_id=?').get(c.req.param('id'), userId) as any;
  if (!row) return c.json({ error: 'not found' }, 404);
  const body = (await c.req.json().catch(() => null)) as { status?: unknown; snoozedUntil?: unknown } | null;
  const status = body?.status;
  if (typeof status !== 'string' || !STATUSES.includes(status as InboxStatus)) return c.json({ error: 'unknown status' }, 400);
  let snoozedUntil: number | null = null;
  if (status === 'snoozed') {
    const raw = typeof body?.snoozedUntil === 'string' && body.snoozedUntil.trim() !== '' ? Number(body.snoozedUntil) : body?.snoozedUntil;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= clock()) return c.json({ error: 'snoozed needs a snoozedUntil in the future' }, 400);
    snoozedUntil = raw;
  }
  // Dismissing or finishing a self approval's item means "no": deny the still-pending approval so the
  // bot is unblocked instead of waiting on something the user already answered. Snoozing changes nothing.
  // That denial is a decision like POST /approvals/:id, so a full pause refuses it before anything is
  // written. Look the approval up first; the write below stays behind the gate.
  let deniedApproval = '';
  if ((status === 'dismissed' || status === 'done') && approvalDismissFn && row.source === 'approval' && typeof row.dedupe_key === 'string' && row.dedupe_key.startsWith('approval:')) {
    const approvalId = row.dedupe_key.slice('approval:'.length);
    if (approvalId) {
      const ap = db.prepare('SELECT a.id, a.status, b.user_id FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE a.id=?').get(approvalId) as any;
      if (ap && ap.status === 'pending' && ap.user_id === userId) {
        if (isFullyPaused(userId)) return c.json({ error: 'Taskbot is paused.' }, 409);
        deniedApproval = approvalId;
      }
    }
  }
  const t = clock();
  db.prepare('UPDATE inbox_items SET status=?, snoozed_until=?, updated_at=? WHERE id=?').run(status, snoozedUntil, t, row.id);
  if (status === 'dismissed') bumpDismissals(userId, row.source);
  if (status === 'done') resetDismissals(userId, row.source);
  if (deniedApproval && approvalDismissFn) {
    try { approvalDismissFn(userId, deniedApproval); } catch (e) { console.warn('[inbox] approval dismiss handler failed', (e as Error).message); }
  }
  hub.emit(userId, { type: 'inbox' });
  return c.json({ item: rowItem(db.prepare('SELECT * FROM inbox_items WHERE id=?').get(row.id)) });
});

inboxApi.patch('/:id/area', async (c) => {
  const userId = c.get('user').id;
  const row = db.prepare('SELECT id FROM inbox_items WHERE id=? AND user_id=?').get(c.req.param('id'), userId) as any;
  if (!row) return c.json({ error: 'not found' }, 404);
  const body = (await c.req.json().catch(() => null)) as { area?: unknown } | null;
  const area = parseArea(body?.area);
  if (area === undefined) return c.json({ error: 'area must be "work", "personal" or null' }, 400);
  db.prepare('UPDATE inbox_items SET area=? WHERE id=?').run(area ?? 'none', row.id);
  hub.emit(userId, { type: 'inbox' });
  return c.json({ ok: true });
});
