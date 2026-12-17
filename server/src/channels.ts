import { Hono } from 'hono';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { appendHistory, appendRow, getBotRow, getLive, listRoutines, toBot } from './store.js';
import { resolveByKey } from './inbox.js';
import { approvalKey, interrupt } from './agent/loop.js';
import { unscheduleRoutine } from './routines.js';

/**
 * Channels: topic-focused work streams under one user. Each channel owns a hidden Bot (label
 * 'Channel', childless) that copies the owner's primary Bot's look, effort and instructions. The
 * user talks to the thread from the channel view; the thread never enters the bot list, the team
 * lists or group chats, and its subagents report back to it like any other thread.
 */

export const CHANNEL_GREETING = 'Hello, here in channels we can focus on specific topics or work streams. Want me to suggest tasks I can do here?';

export function initChannels(): void {
  db.exec(`CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    icon TEXT NOT NULL,
    color TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT '',
    thread_bot_id TEXT NOT NULL,
    greeting_pending INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(user_id, slug)
  );`);
}

// A task started from a channel stays in that channel: the channel thread Bot the task belongs to, or
// NULL for the user's main scope. Filled when the task's thread is made (ensureTaskThread) and cleared
// when the channel is deleted. Idempotent, like the column migrations in db.ts and p1/p2-schema.
{
  const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'channel_bot_id')) db.exec('ALTER TABLE tasks ADD COLUMN channel_bot_id TEXT');
}

/** A channel's thread Bot row: hidden, childless, labelled 'Channel'. */
export function isChannelThreadRow(r: { hidden?: number | null; parent_bot_id?: string | null; label?: string | null } | null | undefined): boolean {
  return !!r && Number(r.hidden ?? 0) === 1 && !r.parent_bot_id && r.label === 'Channel';
}

/** The channel a thread Bot belongs to, or null. Tolerates a missing channels table (tests that never init). */
export function channelOfThread(botId: string): any | null {
  try {
    return (db.prepare('SELECT * FROM channels WHERE thread_bot_id=?').get(botId) as any) ?? null;
  } catch {
    return null;
  }
}

/**
 * The channel thread a task belongs to, read from the task's channel column: a task created from a Bot
 * inside a channel keeps that channel, so its thread and every helper below it take the channel's
 * scope. Null for a main-scope task. Tolerates a missing tasks table or column (tests that never init).
 */
function taskChannelOf(threadBotId: string): string | null {
  try {
    const r = db.prepare('SELECT channel_bot_id FROM tasks WHERE thread_bot_id=?').get(threadBotId) as any;
    return r?.channel_bot_id ?? null;
  } catch {
    return null;
  }
}

/**
 * The channel thread at the top of a Bot's parent chain: walking parent_bot_id up from any Bot (the
 * thread itself or a helper below it) returns the Bot whose row is a channel thread, or null when
 * there is none above. A task thread is not a channel thread, but a task thread whose task belongs to
 * a channel takes that channel: its task's channel thread is the scope of the thread and of every
 * helper below it. Tolerates a missing bots table.
 */
export function channelRootOf(botId: string | null | undefined): string | null {
  if (!botId) return null;
  let cur: string | null = botId;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const row = db.prepare('SELECT hidden, parent_bot_id, label FROM bots WHERE id=?').get(cur) as any;
    if (isChannelThreadRow(row)) return cur;
    // A task thread row (hidden, childless, labelled 'Task', like isTaskThreadRow) carries its task's
    // channel, when the task was made from inside one.
    if (row && Number(row.hidden ?? 0) === 1 && !row.parent_bot_id && row.label === 'Task') {
      const ch = taskChannelOf(cur);
      if (ch) return ch;
    }
    const b = db.prepare('SELECT parent_bot_id FROM bots WHERE id=?').get(cur) as any;
    if (!b) return null;
    cur = b.parent_bot_id ?? null;
  }
  return null;
}

/**
 * channelRootOf that reports a broken parent chain as a distinct result: null means the Bot is in the
 * main scope, undefined means a Bot row is missing above it (like isRestrictedBot, which fails closed
 * for orphans). Used where falling back to the main scope would leak files, never by callers that are
 * fine treating a missing row as "no channel above".
 */
export function channelScopeOrBroken(botId: string | null | undefined): string | null | undefined {
  if (!botId) return null;
  let cur: string | null = botId;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const row = db.prepare('SELECT hidden, parent_bot_id, label FROM bots WHERE id=?').get(cur) as any;
    if (isChannelThreadRow(row)) return cur;
    if (row && Number(row.hidden ?? 0) === 1 && !row.parent_bot_id && row.label === 'Task') {
      const ch = taskChannelOf(cur);
      if (ch) return ch;
    }
    const b = db.prepare('SELECT parent_bot_id FROM bots WHERE id=?').get(cur) as any;
    if (!b) return undefined; // a row is missing: the chain is broken, not the main scope
    cur = b.parent_bot_id ?? null;
  }
  return null;
}

/**
 * The channel a Bot works in: the channel itself for a channel thread or a helper below it, and for a
 * task thread whose task belongs to a channel. Null in the user's main scope.
 */
export function channelOfBot(botId: string | null | undefined): any | null {
  const root = channelRootOf(botId);
  return root ? channelOfThread(root) : null;
}

/**
 * The scope key a Bot's writes belong to: the channel thread's Bot id when the Bot is a channel
 * thread or sits below one, null for the user's main scope. Anything stored per channel keeps to its
 * own channel with this, so a channel's work never shows in another channel or in the main chat.
 */
export function channelScopeOf(botId: string | null | undefined): string | null {
  return channelRootOf(botId);
}

/** Whether a Bot is a channel thread or descended from one (like isRestrictedBot, for channels). */
export function isChannelBot(botId: string | null | undefined): boolean {
  return !!channelRootOf(botId);
}

function channelJson(ch: any) {
  const t = getBotRow(ch.thread_bot_id);
  if (!t) return null;
  return {
    id: ch.id,
    name: ch.name,
    slug: ch.slug,
    icon: ch.icon,
    color: ch.color,
    purpose: ch.purpose,
    unread: (t?.unread ?? 0) > 0,
    greetingPending: !!ch.greeting_pending,
    createdAt: ch.created_at,
    thread: { ...toBot(t), live: getLive(t.id) },
  };
}

const ownChannel = (userId: string, id: string) =>
  (db.prepare('SELECT * FROM channels WHERE id=? AND user_id=?').get(id, userId) as any) ?? null;

function slugify(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s || 'channel';
}

function uniqueSlug(userId: string, name: string): string {
  const base = slugify(name);
  let slug = base;
  for (let n = 2; db.prepare('SELECT 1 FROM channels WHERE user_id=? AND slug=?').get(userId, slug); n++) slug = `${base}-${n}`;
  return slug;
}

function checkText(v: unknown, what: string, min: number, max: number): string | null {
  if (typeof v !== 'string') return `${what} must be a string`;
  const t = v.trim();
  if (t.length < min || t.length > max) return `${what} must be ${min}-${max} characters`;
  return null;
}

function checkIconColor(v: unknown, what: string): string | null {
  if (typeof v !== 'string') return `${what} must be a string`;
  const t = v.trim();
  if (!/^[a-z-]{1,40}$/.test(t)) return `${what} must be 1-40 characters of a-z and dashes`;
  return null;
}

/** Every Bot id at or below `botId`: itself plus every descendant through parent_bot_id. */
function subtreeOf(botId: string): string[] {
  const out = [botId];
  for (let i = 0; i < out.length; i++) {
    for (const r of db.prepare('SELECT id FROM bots WHERE parent_bot_id=?').all(out[i]) as any[]) out.push(r.id);
  }
  return out;
}

/**
 * Delete a channel and its whole thread subtree: stop their turns, close their pending approvals and
 * inbox items, unschedule their routines, re-home every task owned by a Bot in the subtree onto the
 * user's primary Bot and drop its channel link, and delete the rows.
 */
export function deleteChannel(userId: string, ch: any): void {
  const primary = db.prepare('SELECT id FROM bots WHERE user_id=? AND is_primary=1').get(userId) as any;
  for (const id of subtreeOf(ch.thread_bot_id)) {
    interrupt(id);
    for (const ap of db.prepare("SELECT id FROM approvals WHERE bot_id=? AND status='pending'").all(id) as any[]) {
      resolveByKey(userId, approvalKey(ap.id));
    }
    db.prepare("UPDATE inbox_items SET status='done', updated_at=? WHERE user_id=? AND bot_id=? AND status IN ('open','snoozed')").run(now(), userId, id);
    for (const r of listRoutines(id)) unscheduleRoutine(r.id);
    // The channel is going away: its tasks go back to the main scope, link included.
    if (primary) db.prepare('UPDATE tasks SET bot_id=?, channel_bot_id=NULL WHERE bot_id=?').run(primary.id, id);
    db.prepare('DELETE FROM screens WHERE bot_id=?').run(id);
    db.prepare('DELETE FROM bots WHERE id=?').run(id);
  }
  // The channel is going away; its documents and commitments stay with the user, in the main scope.
  const bots = subtreeOf(ch.thread_bot_id);
  const marks = bots.map(() => '?').join(',');
  db.prepare(`UPDATE deliverables SET channel_bot_id=NULL WHERE channel_bot_id IN (${marks})`).run(...bots);
  db.prepare(`UPDATE commitments SET channel_bot_id=NULL WHERE channel_bot_id IN (${marks})`).run(...bots);
  db.prepare('DELETE FROM channels WHERE id=?').run(ch.id);
  hub.emit(userId, { type: 'channels' });
  if (primary) hub.emit(userId, { type: 'tasks', botId: primary.id });
}

/**
 * True while an email from one of the channel's tasks is still in flight: a draft in status
 * 'sending', or 'unknown' with its outcome unresolved. The channel's tasks carry the channel thread
 * in their channel column, so a helper's task counts too. Tolerates a missing task_drafts table.
 */
function channelSendInFlight(threadBotId: string): boolean {
  try {
    return !!db.prepare(
      "SELECT 1 FROM task_drafts d JOIN tasks t ON t.id=d.task_id WHERE t.channel_bot_id=? AND d.status IN ('sending','unknown') LIMIT 1",
    ).get(threadBotId);
  } catch {
    return false;
  }
}

export const channelsApi = new Hono<AuthVars>();

channelsApi.get('/', requireUser, (c) => {
  const user = c.get('user');
  const rows = db.prepare('SELECT * FROM channels WHERE user_id=? ORDER BY created_at ASC, id ASC').all(user.id) as any[];
  return c.json({ channels: rows.map(channelJson).filter(Boolean) });
});

channelsApi.post('/', requireUser, async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({})) as any;
  const nameErr = checkText(body.name, 'name', 1, 80);
  if (nameErr) return c.json({ error: nameErr }, 400);
  const iconErr = checkIconColor(body.icon, 'icon');
  if (iconErr) return c.json({ error: iconErr }, 400);
  const colorErr = checkIconColor(body.color, 'color');
  if (colorErr) return c.json({ error: colorErr }, 400);
  const purpose = typeof body.purpose === 'string' ? body.purpose.trim() : '';
  if (purpose.length > 2000) return c.json({ error: 'purpose must be at most 2000 characters' }, 400);
  const primary = db.prepare('SELECT * FROM bots WHERE user_id=? AND is_primary=1').get(user.id) as any;
  if (!primary) return c.json({ error: 'no primary Bot' }, 409);
  const id = newId('chn');
  const threadId = newId('bot');
  const name = String(body.name).trim();
  const t = now();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,effort,parent_bot_id,hidden,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,0,?,NULL,1,?,?)`,
    ).run(threadId, user.id, name, 'Channel', purpose, primary.instructions, primary.avatar_shape, primary.avatar_color, 'personal', primary.effort, t, t);
    db.prepare('INSERT INTO channels(id,user_id,name,slug,icon,color,purpose,thread_bot_id,greeting_pending,created_at,updated_at) VALUES (?,?,?,?,?,?,?, ?,1,?,?)')
      .run(id, user.id, name, uniqueSlug(user.id, name), String(body.icon).trim(), String(body.color).trim(), purpose, threadId, t, t);
    appendRow(threadId, 'message', { type: 'message', role: 'assistant', text: CHANNEL_GREETING });
    appendHistory(threadId, [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: CHANNEL_GREETING }] }]);
  })();
  hub.emit(user.id, { type: 'channels' });
  return c.json({ channel: channelJson(ownChannel(user.id, id)!) });
});

channelsApi.patch('/:id', requireUser, async (c) => {
  const user = c.get('user');
  const ch = ownChannel(user.id, c.req.param('id'));
  if (!ch) return c.json({ error: 'not found' }, 404);
  const body = await c.req.json().catch(() => ({})) as any;
  let name = ch.name;
  let icon = ch.icon;
  let color = ch.color;
  let purpose = ch.purpose;
  if (body.name !== undefined) {
    const e = checkText(body.name, 'name', 1, 80);
    if (e) return c.json({ error: e }, 400);
    name = String(body.name).trim();
  }
  if (body.icon !== undefined) {
    const e = checkIconColor(body.icon, 'icon');
    if (e) return c.json({ error: e }, 400);
    icon = String(body.icon).trim();
  }
  if (body.color !== undefined) {
    const e = checkIconColor(body.color, 'color');
    if (e) return c.json({ error: e }, 400);
    color = String(body.color).trim();
  }
  if (body.purpose !== undefined) {
    if (typeof body.purpose !== 'string') return c.json({ error: 'purpose must be a string' }, 400);
    purpose = body.purpose.trim();
    if (purpose.length > 2000) return c.json({ error: 'purpose must be at most 2000 characters' }, 400);
  }
  db.prepare('UPDATE channels SET name=?,icon=?,color=?,purpose=?,updated_at=? WHERE id=?').run(name, icon, color, purpose, now(), ch.id);
  // The thread Bot follows the channel's name and purpose; its slug never changes.
  db.prepare('UPDATE bots SET name=?,description=?,updated_at=? WHERE id=?').run(name, purpose, now(), ch.thread_bot_id);
  hub.emit(user.id, { type: 'channels' });
  return c.json({ channel: channelJson(ownChannel(user.id, ch.id)!) });
});

channelsApi.delete('/:id', requireUser, (c) => {
  const user = c.get('user');
  const ch = ownChannel(user.id, c.req.param('id'));
  if (!ch) return c.json({ error: 'not found' }, 404);
  if (channelSendInFlight(ch.thread_bot_id)) {
    return c.json({ error: 'an email from this channel is still being sent; check it first' }, 409);
  }
  deleteChannel(user.id, ch);
  return c.json({ ok: true });
});

channelsApi.post('/:id/greeting', requireUser, async (c) => {
  const user = c.get('user');
  const ch = ownChannel(user.id, c.req.param('id'));
  if (!ch) return c.json({ error: 'not found' }, 404);
  const body = await c.req.json().catch(() => ({})) as any;
  if (!['yes', 'no', 'later'].includes(body.choice)) return c.json({ error: "choice must be 'yes', 'no' or 'later'" }, 400);
  db.prepare('UPDATE channels SET greeting_pending=0, updated_at=? WHERE id=?').run(now(), ch.id);
  hub.emit(user.id, { type: 'channels' });
  return c.json({ channel: channelJson(ownChannel(user.id, ch.id)!) });
});