import { db, now } from './db.js';
import { enqueueSelf, isPaused } from './agent/origin.js';
import { restrictedLabel } from './task-threads.js';
import { channelRootOf } from './channels.js';

/**
 * Proactive check-ins for the primary bot.
 * The user (or the bot, via the set_checkins tool) picks local times; at each time the
 * primary bot gets a [check-in] turn and either sends ONE concise message or stays silent.
 */

let enqueueFn: ((botId: string, t: any) => void) | null = null;

export function initProactive(enqueue: (botId: string, t: any) => void) {
  db.exec(`CREATE TABLE IF NOT EXISTS proactivity (
    user_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    times TEXT NOT NULL DEFAULT '["09:00","16:30"]',
    timezone TEXT NOT NULL DEFAULT 'UTC',
    last_fired TEXT,
    retry_slot TEXT,
    silent_streak INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`);
  // retry_slot remembers a refused slot ("YYYY-MM-DD HH:MM") so tick() can keep retrying it.
  const cols = db.prepare('PRAGMA table_info(proactivity)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'retry_slot')) db.exec('ALTER TABLE proactivity ADD COLUMN retry_slot TEXT');
  enqueueFn = enqueue;
  setInterval(tick, 60_000).unref();
  console.log(`[proactive] ${(db.prepare('SELECT COUNT(*) n FROM proactivity WHERE enabled=1').get() as any).n} user(s) with check-ins`);
}

/** Test seam: replaces the self enqueue `fireCheckin` goes through; pass null to restore the real one. */
let selfEnqueueForTests: ((botId: string, text: string, opts?: { manual?: boolean }) => boolean) | null = null;
export function setSelfEnqueueForTests(fn: ((botId: string, text: string, opts?: { manual?: boolean }) => boolean) | null): void {
  selfEnqueueForTests = fn;
}

/** Test seam: replaces every clock read `tick` and `fireCheckin` make; pass null to restore `now()`. */
let clockForTests: (() => number) | null = null;
export function setProactiveClockForTests(fn: (() => number) | null): void {
  clockForTests = fn;
}
const clock = () => (clockForTests ? clockForTests() : now());

export function getCheckins(userId: string) {
  const r = db.prepare('SELECT * FROM proactivity WHERE user_id=?').get(userId) as any;
  return r ? { enabled: !!r.enabled, times: JSON.parse(r.times) as string[], timezone: r.timezone } : { enabled: false, times: ['09:00', '16:30'], timezone: 'UTC' };
}

export function setCheckins(userId: string, p: { enabled?: boolean; times?: string[]; timezone?: string }) {
  const cur = getCheckins(userId);
  const times = (p.times ?? cur.times).filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)).slice(0, 6);
  const tz = p.timezone ?? cur.timezone;
  new Intl.DateTimeFormat('en-US', { timeZone: tz }); // throws on a bad zone
  db.prepare(`INSERT INTO proactivity(user_id,enabled,times,timezone,updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled, times=excluded.times, timezone=excluded.timezone, updated_at=excluded.updated_at`)
    .run(userId, (p.enabled ?? cur.enabled) ? 1 : 0, JSON.stringify(times), tz, now());
  return getCheckins(userId);
}

/** Record whether the last check-in produced a message (used to back off when the bot keeps staying silent). */
export function noteCheckinOutcome(userId: string, sentMessage: boolean) {
  db.prepare('UPDATE proactivity SET silent_streak = CASE WHEN ? THEN 0 ELSE silent_streak + 1 END WHERE user_id=?').run(sentMessage ? 1 : 0, userId);
}

const MATCH_WINDOW_MS = 5 * 60_000;
/** A refused slot stays eligible for retry for this long after the slot time; then it is recorded as fired and given up on. */
const RETRY_WINDOW_MS = 30 * 60_000;

function localParts(tz: string, at: number) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}

/** Epoch ms of local `date` `hm` in `tz`, via one offset-correction pass over the zone at the naive guess. */
function localEpochMs(date: string, hm: string, tz: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = hm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(guess))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour === 24 ? 0 : p.hour, p.minute, p.second);
  return guess - (asUtc - guess);
}

export function tick() {
  if (!enqueueFn) return;
  const t = clock();
  const rows = db.prepare('SELECT * FROM proactivity WHERE enabled=1').all() as any[];
  for (const r of rows) {
    try {
      tickUser(r, t);
    } catch (e) {
      console.warn('[proactive] tick failed for', r.user_id, (e as Error).message);
    }
  }
}

function tickUser(r: any, t: number) {
  const { date, hm } = localParts(r.timezone, t);
  const times: string[] = JSON.parse(r.times);
  const tried = new Set<string>();

  // A slot refused on an earlier tick stays eligible until 30 minutes after the slot time;
  // then it is recorded as fired and given up on.
  const retry: string | null = r.retry_slot ?? null;
  if (retry) {
    if (retry === r.last_fired || !retry.startsWith(`${date} `)) {
      // Already fired, or a stale retry from an earlier date: drop it.
      db.prepare('UPDATE proactivity SET retry_slot=NULL WHERE user_id=?').run(r.user_id);
    } else {
      tried.add(retry);
      const [rd, rh] = retry.split(' ');
      if (t >= localEpochMs(rd, rh, r.timezone) + RETRY_WINDOW_MS || isPaused(r.user_id)) {
        db.prepare('UPDATE proactivity SET last_fired=?, retry_slot=NULL WHERE user_id=?').run(retry, r.user_id);
      } else {
        const result = fireCheckin(r.user_id, r.silent_streak);
        if (result !== 'refused') {
          db.prepare('UPDATE proactivity SET last_fired=?, retry_slot=NULL WHERE user_id=?').run(retry, r.user_id);
        }
      }
    }
  }

  const slot = times.find((x) => {
    const m = minutesBetween(x, hm);
    return m >= 0 && m * 60_000 < MATCH_WINDOW_MS;
  });
  if (!slot) return;
  const key = `${date} ${slot}`;
  if (tried.has(key) || r.last_fired === key) return;
  if (isPaused(r.user_id)) {
    db.prepare('UPDATE proactivity SET last_fired=? WHERE user_id=?').run(key, r.user_id);
    return;
  }
  if (fireCheckin(r.user_id, r.silent_streak) === 'refused') {
    db.prepare('UPDATE proactivity SET retry_slot=? WHERE user_id=?').run(key, r.user_id);
  } else {
    db.prepare('UPDATE proactivity SET last_fired=? WHERE user_id=?').run(key, r.user_id);
  }
}

const minutesBetween = (from: string, to: string) => {
  const [fh, fm] = from.split(':').map(Number);
  const [th, tm] = to.split(':').map(Number);
  return th * 60 + tm - (fh * 60 + fm);
};

/** What a check-in attempt did: a turn was enqueued, the enqueue was refused (bot busy, approval pending, user paused), or nothing needed to be. */
export type CheckinResult = 'sent' | 'refused' | 'skipped';

export function fireCheckin(userId: string, silentStreak = 0, force = false): CheckinResult {
  const primary = db.prepare('SELECT id FROM bots WHERE user_id=? AND is_primary=1').get(userId) as any;
  if (!primary) return 'skipped';
  // Needs-input tasks of the main scope. The channel filter is part of the query, applied before the
  // limit, so a channel's tasks cannot crowd the main chat's tasks out of the check-in. Channel scope
  // is every Bot at or below a channel thread, plus every task thread whose task belongs to a channel.
  const chanCte = `
    WITH RECURSIVE chan(bot) AS (
      SELECT b.id FROM bots b
      WHERE b.parent_bot_id IS NULL AND COALESCE(b.hidden, 0) = 1 AND (
        b.label = 'Channel'
        OR (b.label = 'Task' AND EXISTS (SELECT 1 FROM tasks t2 WHERE t2.thread_bot_id = b.id AND t2.channel_bot_id IS NOT NULL))
      )
      UNION ALL
      SELECT b.id FROM bots b JOIN chan c ON b.parent_bot_id = c.bot
    )`;
  const needsInput = (db.prepare(`${chanCte}
    SELECT b.name, t.title, t.thread_bot_id, t.bot_id FROM tasks t JOIN bots b ON b.id = t.bot_id
    WHERE b.user_id = ? AND t.state = 'needs_input'
      AND t.bot_id NOT IN (SELECT bot FROM chan)
      AND (t.thread_bot_id IS NULL OR t.thread_bot_id NOT IN (SELECT bot FROM chan))
    LIMIT 10
  `).all(userId) as any[]);
  const since = clock() - 12 * 3600_000;
  // The same channel scope, in the query: a channel's routine name is not the main chat's news.
  const routineRuns = (db.prepare(`${chanCte}
    SELECT b.name bot, r.name FROM routines r JOIN bots b ON b.id=r.bot_id
    WHERE b.user_id=? AND r.last_run_at > ? AND b.id NOT IN (SELECT bot FROM chan)
  `).all(userId, since) as any[]);
  // Don't interrupt an active conversation. Only messages in main-scope Bots postpone the check-in:
  // typing inside a channel (or below a channel task's thread) must not skip it.
  const lastUser = db.prepare(`${chanCte}
    SELECT MAX(created_at) t FROM rows WHERE bot_id IN (SELECT id FROM bots WHERE user_id=? AND id NOT IN (SELECT bot FROM chan)) AND kind='message' AND json_extract(body,'$.role')='user'
  `).get(userId) as any;
  if (!force && lastUser?.t && clock() - lastUser.t < 20 * 60_000) return 'skipped';

  const pendingApprovals = (db.prepare("SELECT b.name bot, b.id bot_id, a.tool FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE b.user_id=? AND a.status='pending'").all(userId) as any[])
    .filter((a) => !channelRootOf(a.bot_id));
  const otherBots = db.prepare("SELECT name, label FROM bots WHERE user_id=? AND is_primary=0 AND COALESCE(hidden,0)=0").all(userId) as any[];

  const context = [
    needsInput.length ? `Tasks waiting on the user: ${needsInput.map((t) => (t.thread_bot_id ? t.title : `${t.title} (${t.name})`)).join('; ')}` : 'No tasks waiting on the user.',
    pendingApprovals.length ? `Pending approvals: ${pendingApprovals.map((a) => `${restrictedLabel(a.bot_id) ?? a.bot}: ${a.tool}`).join('; ')}` : 'No pending approvals.',
    routineRuns.length ? `Routines that ran in the last 12h: ${routineRuns.map((r) => `${r.name} (${r.bot})`).join('; ')}` : 'No routines ran in the last 12h.',
    otherBots.length ? `Team: ${otherBots.map((b) => `${b.name}${b.label ? ` (${b.label})` : ''}`).join(', ')}` : '',
  ].filter(Boolean).join('\n');

  const text =
    `[check-in] Scheduled proactive check-in. Look at what's going on (use connected apps like calendar or email if useful, read your memories, check on other Bots if needed). ` +
    `If there is something genuinely useful to tell the user (a decision they owe, something that changed, today's schedule, a finished result), send ONE short message. ` +
    `If not, call stay_silent and send nothing.${silentStreak >= 3 ? ' You have stayed silent several times in a row; that is fine.' : ''}\n${context}`;
  const accepted = selfEnqueueForTests
    ? selfEnqueueForTests(primary.id, text, { manual: force })
    : enqueueSelf(primary.id, text, { manual: force });
  return accepted ? 'sent' : 'refused';
}
