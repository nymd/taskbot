import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { db, now } from './db.js';
import { env } from './env.js';
import { PRIMARY_BOT } from './bot-defaults.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { createSession, destroySession, isAllowedEmail, PRIVATE_MSG, requireCookieUser, requireUser, userFromBearer, userFromCookieHeader, type AuthVars } from './lib/auth.js';
import { allLive, appendRow, clearConversation, emitBot, getBot, getBotRow, getRow, listBots, listRoutines, listRows, listTasks, toRoutine, toTask, updateRow } from './store.js';
import { describeSelfArgs, enqueue, interrupt, MAX_APPROVAL_DETAIL, resolveApproval } from './agent/loop.js';
import type { Origin } from './agent/origin.js';
import { isFullyPaused, isPaused } from './agent/origin.js';
import { computerState, ensureComputer, refreshComputer, suspendComputer } from './computer.js';
import { computers } from './desktop/provider.js';
import { AppAccountError, catalog, clearAccountCache, composioEnabled, connectedToolkits, deleteConnection, disconnect, disconnectAccount, googleProfile, listAccounts, narrowAlwaysAllowForSecondAccount, reconnectAccount, setAlias as setAccountAlias, startConnect, startGoogleLogin, toolkitInfo } from './composio.js';
import { filterByCategory, groupsFor, sortPopularFirst } from './app-catalog.js';
import { LIVE_STATUSES, validAlias } from './app-accounts.js';
import { runRoutine, scheduleRoutine, unscheduleRoutine } from './routines.js';
import { routineLimitError } from './routine-limits.js';
import { deleteEventTrigger } from './triggers.js';
import { dispatchRoomMessage } from './agent/rooms.js';
import { sameOriginOnly } from './lib/same-origin.js';
import { channelRootOf } from './channels.js';
import { prepareAttachments } from './files/attach.js';
import { voiceApi } from './voice.js';
import { deleteConversation, listConversations, openConversation } from './conversations.js';
import { kickConversationTitles } from './conversation-titles.js';
import type { AppAccount, Attachment, AvatarColor, AvatarShape, MessageBody, Toolkit } from './types.js';
import { parseArea } from './area.js';
import { createTask, deleteTaskThread, deleteThreadsOfBot, replyTask, startTask, taskTurnResumed } from './task-threads.js';
import { readyDraftTaskIds } from './task-drafts.js';

export const api = new Hono<AuthVars>();

const SHAPES: AvatarShape[] = ['blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder', 'hex', 'gem', 'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop', 'leaf', 'square', 'sparkle', 'clover', 'flower', 'heart', 'house', 'star'];
const COLORS: AvatarColor[] = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray'];

function hashPick<T>(id: string, list: T[]): T {
  let h = 0x811c9dc5;
  for (const ch of id) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return list[h % list.length];
}

function createBot(userId: string, b: { name: string; label?: string; description?: string; instructions?: string; avatarShape?: string; avatarColor?: string; mode?: string; isPrimary?: boolean }) {
  const id = newId('bot');
  const shape = SHAPES.includes(b.avatarShape as AvatarShape) ? b.avatarShape : hashPick(id, SHAPES.slice(0, 13));
  const color = COLORS.includes(b.avatarColor as AvatarColor) ? b.avatarColor : hashPick(id, COLORS.filter((c) => c !== 'black'));
  db.prepare(
    'INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(id, userId, b.name.trim().slice(0, 60) || 'New Bot', b.label ?? '', b.description ?? '', b.instructions ?? '', shape, color, b.mode === 'teammate' ? 'teammate' : 'personal', b.isPrimary ? 1 : 0, now(), now());
  hub.emit(userId, { type: 'roster' });
  return getBot(id)!;
}

function findOrCreateUser(rawEmail: string, name?: string, preferId?: string): { id: string; isNew: boolean } | null {
  const email = rawEmail.trim().toLowerCase();
  if (!isAllowedEmail(email)) return null;
  const existing = db.prepare('SELECT * FROM users WHERE lower(email)=lower(?)').get(email) as any;
  if (existing) return { id: existing.id as string, isNew: false };
  const id = preferId ?? newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, name ?? email.split('@')[0], now());
  createBot(id, { name: PRIMARY_BOT.name, label: PRIMARY_BOT.label, description: PRIMARY_BOT.description, avatarShape: 'blob', avatarColor: 'black', isPrimary: true });
  return { id, isNew: true };
}

// ---------- auth ----------

api.get('/auth/me', (c) => {
  const user = userFromCookieHeader(c.req.header('cookie')) ?? userFromBearer(c.req.header('authorization'));
  return c.json({ user, devLogin: env.devLogin });
});

api.get('/auth/google/start', async (c) => {
  if (!composioEnabled()) return c.json({ error: 'Google sign-in needs COMPOSIO_API_KEY' }, 503);
  const attemptId = newId('login');
  const provisional = newId('usr');
  const cb = `${env.serverUrl}/api/auth/google/callback?attempt=${attemptId}`;
  const { redirectUrl, connectedAccountId } = await startGoogleLogin(provisional, cb);
  db.prepare('INSERT INTO login_attempts(id,provisional_user_id,connected_account_id,created_at) VALUES (?,?,?,?)').run(attemptId, provisional, connectedAccountId ?? null, now());
  return c.redirect(redirectUrl);
});

api.get('/auth/google/callback', async (c) => {
  const attempt = db.prepare('SELECT * FROM login_attempts WHERE id=?').get(c.req.query('attempt') ?? '') as any;
  const caId = c.req.query('connected_account_id') ?? attempt?.connected_account_id;
  if (!attempt || c.req.query('status') === 'failed' || !caId) return c.redirect(`${env.appUrl}/?login=failed`);
  if (attempt.connected_account_id && caId !== attempt.connected_account_id) return c.redirect(`${env.appUrl}/?login=failed`);
  db.prepare('DELETE FROM login_attempts WHERE id=?').run(attempt.id);
  try {
    const profile = await googleProfile(caId, attempt.provisional_user_id);
    const found = findOrCreateUser(profile.email, profile.name, attempt.provisional_user_id);
    if (!found) {
      // Refused by the allowlist: drop the Gmail connection made for this sign-in so it does not linger.
      try { await deleteConnection(caId); } catch { /* ignore */ }
      return c.json({ error: PRIVATE_MSG }, 403);
    }
    const { id, isNew } = found;
    // Existing user: the Gmail connection made for sign-in belongs to a throwaway id; remove it.
    if (!isNew && id !== attempt.provisional_user_id) await deleteConnection(caId).catch(() => {});
    createSession(c, id);
    return c.redirect(`${env.appUrl}/`);
  } catch (e: any) {
    console.error('[auth] google callback', e);
    return c.redirect(`${env.appUrl}/?login=failed`);
  }
});

api.post('/auth/dev', async (c) => {
  for (const h of ['x-forwarded-for', 'x-forwarded-host', 'forwarded', 'tailscale-user-login']) {
    if (c.req.header(h) !== undefined) return c.json({ error: 'not found' }, 404);
  }
  if (!env.devLogin) return c.json({ error: 'disabled' }, 403);
  const { email, name } = await c.req.json<{ email: string; name?: string }>();
  if (!email?.includes('@')) return c.json({ error: 'email required' }, 400);
  const found = findOrCreateUser(email, name);
  if (!found) return c.json({ error: PRIVATE_MSG }, 403);
  createSession(c, found.id);
  return c.json({ ok: true });
});

api.post('/auth/logout', (c) => { destroySession(c); return c.json({ ok: true }); });

// everything below requires a session
api.use('/*', async (c, next) => {
  if (c.req.path.startsWith('/api/auth/') || c.req.path === '/api/apps/callback' || c.req.path === '/api/health') return next();
  return requireUser(c, next);
});

// ---------- events (SSE) ----------

api.get('/events', (c) => {
  const user = c.get('user');
  // The stream authenticates once when it opens, so a device token revoked afterwards must be
  // re-checked before every write and by a 1-second timer: when it no longer names the user the
  // stream ends. Cookie streams are unchanged.
  const bearer = c.get('authKind') === 'device' ? c.req.header('authorization') : undefined;
  const tokenGone = () => bearer !== undefined && !userFromBearer(bearer);
  return streamSSE(c, async (stream) => {
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    const unsub = hub.subscribe(user.id, (ev) => { queue.push(JSON.stringify(ev)); wake?.(); });
    stream.onAbort(() => { unsub(); wake?.(); });
    const recheck = bearer !== undefined ? setInterval(() => { if (tokenGone()) wake?.(); }, 1000) : null;
    // Every write goes through here so the token is re-checked before each one; once it is gone
    // the write reports false and the loop ends, which closes the stream.
    const write = async (data: string): Promise<boolean> => {
      if (tokenGone()) return false;
      await stream.writeSSE({ data });
      return true;
    };
    let tickTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (await write(JSON.stringify({ type: 'hello', serverTime: now() }))) {
        while (!stream.aborted && !tokenGone()) {
          if (!queue.length) {
            const tick = new Promise<void>((r) => { tickTimer = setTimeout(r, 20_000); });
            await Promise.race([new Promise<void>((r) => (wake = r)), tick]);
            clearTimeout(tickTimer);
            wake = null;
            if (!queue.length) {
              if (!(await write(JSON.stringify({ type: 'ping' })))) break;
              continue;
            }
          }
          while (queue.length) {
            if (!(await write(queue.shift()!))) break;
          }
        }
      }
    } finally {
      if (recheck !== null) clearInterval(recheck);
      unsub();
    }
  });
});

// ---------- bots ----------

const ownBot = (userId: string, id: string) => {
  const b = getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

api.get('/bots', (c) => c.json({ bots: listBots(c.get('user').id), live: allLive(c.get('user').id) }));

api.post('/bots', async (c) => {
  const body = await c.req.json();
  return c.json({ bot: createBot(c.get('user').id, body) });
});

api.patch('/bots/:id', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const p = await c.req.json();
  const cols: Record<string, string> = { name: 'name', label: 'label', description: 'description', instructions: 'instructions', avatarShape: 'avatar_shape', avatarColor: 'avatar_color', mode: 'mode', effort: 'effort', pinned: 'pinned', voice: 'voice', voiceSpeed: 'voice_speed', voiceLanguage: 'voice_language' };
  for (const [k, col] of Object.entries(cols)) {
    if (p[k] !== undefined) db.prepare(`UPDATE bots SET ${col}=?, updated_at=? WHERE id=?`).run(typeof p[k] === 'boolean' ? (p[k] ? 1 : 0) : p[k], now(), b.id);
  }
  emitBot(b.id);
  return c.json({ bot: getBot(b.id) });
});

api.delete('/bots/:id', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  for (const r of listRoutines(b.id)) unscheduleRoutine(r.id);
  deleteThreadsOfBot(b.id);
  db.prepare('DELETE FROM screens WHERE bot_id=?').run(b.id);
  const closed = db.prepare("UPDATE inbox_items SET status='done', updated_at=? WHERE user_id=? AND bot_id=? AND status IN ('open','snoozed')").run(now(), c.get('user').id, b.id);
  if (closed.changes > 0) hub.emit(c.get('user').id, { type: 'inbox' });
  db.prepare('DELETE FROM bots WHERE id=?').run(b.id);
  hub.emit(c.get('user').id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/primary', (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET is_primary = (id = ?) WHERE user_id=?').run(b.id, user.id);
  hub.emit(user.id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/read', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET unread=0 WHERE id=?').run(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

// ---------- conversation ----------

api.get('/bots/:id/rows', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const beforeSeq = c.req.query('beforeSeq') ? Number(c.req.query('beforeSeq')) : undefined;
  return c.json({ generation: b.generation, rows: listRows(b.id, { beforeSeq, limit: Number(c.req.query('limit') ?? 200) }) });
});

const MESSAGE_TEXT_MAX = 20_000;
const messageBodyLimit = bodyLimit({ maxSize: 128 * 1024, onError: (c) => c.json({ error: 'body too large' }, 413) });

/** Parse the message body: `text` plus optional `fileIds`/`documentIds`. Returns null when the body
 *  is unreadable; `text` must be a string when present. */
async function messageBody(c: { req: { json: () => Promise<any> } }): Promise<{ text?: unknown; fileIds?: unknown; documentIds?: unknown } | null> {
  const body = await c.req.json().catch(() => null);
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  return body as { text?: unknown; fileIds?: unknown; documentIds?: unknown };
}

api.post('/bots/:id/messages', sameOriginOnly, messageBodyLimit, async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const userId = c.get('user').id;
  const body = await messageBody(c);
  // A full pause stops every message before it is written or enqueued.
  if (isFullyPaused(userId)) return c.json({ error: 'Taskbot is paused.' }, 409);
  if (body?.text !== undefined && typeof body.text !== 'string') return c.json({ error: 'text must be a string' }, 400);
  const msg = String(body?.text ?? '').trim();
  if (msg.length > MESSAGE_TEXT_MAX) return c.json({ error: 'too long' }, 400);
  // Attachments are validated before anything is written: a refused message writes nothing.
  const prepared = prepareAttachments(userId, { fileIds: body?.fileIds, documentIds: body?.documentIds });
  if (!prepared.ok) return c.json({ error: prepared.error }, prepared.status);
  if (!msg && prepared.count === 0) return c.json({ error: 'empty' }, 400);
  // A pending question card from self-initiated work continues that turn, not the conversation:
  // a typed reply to it escalates like the card-answer route does — but only while the card is the
  // newest thing the bot said, is recent, and (for a self card) the user has not paused taskbot.
  // A user-origin card (or one with no origin) never continues: its typed reply is an ordinary user
  // message, exactly as before this feature existed. Any pending question card of this generation,
  // however stale, still means the user answered something: waiting tasks resume either way.
  const isRoom = b.kind === 'room';
  const pendingQuestionCard = isRoom ? null : newestPendingQuestionCard(b.id, b.generation);
  const card = isRoom ? null : continuationCard(userId, b.id, b.generation);
  let attachments: Attachment[] | undefined;
  let block = '';
  let modelText = msg;
  if (prepared.count > 0) {
    const committed = prepared.commit({ botId: b.id, channelBotId: channelRootOf(b.id), taskId: null });
    attachments = committed.attachments;
    block = committed.block;
    modelText = msg ? `${msg}\n\n${block}` : block;
  }
  const rowBody: MessageBody = { type: 'message', role: 'user', text: msg };
  if (attachments?.length) rowBody.attachments = attachments;
  const row = appendRow(b.id, 'message', rowBody);
  // Group chats dispatch to their member Bots instead of running their own loop.
  if (isRoom) dispatchRoomMessage(b.id, msg, enqueue, block || undefined);
  else if (card) {
    updateRow(b.id, card.seq, { ...card, status: 'answered', answer: msg });
    enqueue(b.id, { type: 'system', text: modelText, answer: modelText, origin: (card as any).origin as Origin, continuation: true });
  } else enqueue(b.id, { type: 'user', text: modelText });
  if (pendingQuestionCard) resumeWaitingTasks(userId, b.id);
  taskTurnResumed(b.id);
  return c.json({ row });
});

api.post('/bots/:id/interrupt', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  return c.json({ ok: true });
});

api.post('/bots/:id/fresh', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  clearConversation(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

api.get('/bots/:id/conversations', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  kickConversationTitles();
  return c.json({ conversations: listConversations(b.id) });
});

api.post('/bots/:id/conversations/:generation/open', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const gen = Number(c.req.param('generation'));
  if (!(Number.isInteger(gen) && gen > 0)) return c.json({ error: 'invalid generation' }, 400);
  const r = openConversation(b.id, gen);
  if (!r.ok) return c.json({ error: r.error }, r.status);
  return c.json({ ok: true, generation: r.value.generation });
});

api.delete('/bots/:id/conversations/:generation', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const gen = Number(c.req.param('generation'));
  if (!(Number.isInteger(gen) && gen > 0)) return c.json({ error: 'invalid generation' }, 400);
  const r = deleteConversation(b.id, gen);
  if (!r.ok) return c.json({ error: r.error }, r.status);
  return c.json({ ok: true });
});

api.get('/approvals/:id', (c) => {
  const userId = c.get('user').id;
  const ap = db.prepare('SELECT a.*, b.user_id FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE a.id=?').get(c.req.param('id')) as any;
  if (!ap || ap.user_id !== userId) return c.json({ error: 'not found' }, 404);
  const card = getRow(ap.bot_id, ap.row_seq);
  const body: any = card?.body;
  // The card must still be this approval's: a cleared conversation or a reused row number hides it, and
  // the UI shows Allow next to the detail, so an approval is never returned without its card text.
  if (!card || body.type !== 'card' || body.card !== 'approval' || body.approvalId !== ap.id) return c.json({ error: 'not found' }, 404);
  const origin: Origin = ap.origin;
  // detail is recomputed from the stored args for every origin: the stored detail is truncated and drops
  // nested values, so it is never returned.
  if (body.args === undefined) return c.json({ error: 'not found' }, 404);
  const detail = describeSelfArgs(body.args);
  if (detail.length > MAX_APPROVAL_DETAIL) return c.json({ error: 'not found' }, 404);
  return c.json({
    approval: {
      id: ap.id,
      botId: ap.bot_id,
      status: ap.status,
      origin,
      title: body.title,
      tool: body.tool,
      detail,
      paused: origin === 'self' && isPaused(userId),
    },
  });
});

api.post('/approvals/:id', async (c) => {
  const { decision } = await c.req.json<{ decision: 'allow' | 'always' | 'deny' }>().catch(() => ({ decision: undefined }));
  // Anything that is not an explicit allow is treated as allow downstream, so an unknown or missing value must not
  // silently approve a tool call the user never saw a decision for.
  if (decision !== 'allow' && decision !== 'always' && decision !== 'deny') return c.json({ error: 'invalid decision' }, 400);
  const userId = c.get('user').id;
  // Ownership is resolved before the pause gate: a foreign or missing approval is still a 404 first.
  const ap = db.prepare('SELECT a.id, b.user_id FROM approvals a JOIN bots b ON b.id=a.bot_id WHERE a.id=?').get(c.req.param('id')) as any;
  if (!ap || ap.user_id !== userId) return c.json({ error: 'not found' }, 404);
  // A full pause stops the decision: the card stays pending until the user resumes.
  if (isFullyPaused(userId)) return c.json({ error: 'Taskbot is paused.' }, 409);
  // A device cannot manage standing rules, so its "always" answer is treated as a plain allow.
  const resolved = decision === 'always' && c.get('authKind') === 'device' ? 'allow' : decision;
  try { resolveApproval(userId, c.req.param('id'), resolved); } catch { return c.json({ error: 'not found' }, 404); }
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/answer', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  const { answer } = await c.req.json<{ answer: string }>();
  if (!row || row.body.type !== 'card' || row.body.card !== 'question') return c.json({ error: 'not a question' }, 400);
  const cardOrigin: Origin = (row.body as any).origin ?? 'user';
  // A full pause stops every card answer, whatever the card's origin.
  if (isFullyPaused(c.get('user').id)) return c.json({ error: 'Taskbot is paused.' }, 409);
  if (cardOrigin === 'self' && isPaused(c.get('user').id)) {
    return c.json({ error: "Taskbot's own work is paused. Unpause it under Objectives, then answer." }, 409);
  }
  updateRow(b.id, row.seq, { ...row.body, status: 'answered', answer });
  appendRow(b.id, 'message', { type: 'message', role: 'user', text: answer });
  // The answer continues whatever the question card's turn was: a self question keeps origin self.
  if (cardOrigin === 'user') enqueue(b.id, { type: 'user', text: `[Answer to "${row.body.question}"] ${answer}` });
  else enqueue(b.id, { type: 'system', text: `[Answer to "${row.body.question}"] ${answer}`, answer, origin: cardOrigin, continuation: true });
  resumeWaitingTasks(c.get('user').id, b.id);
  taskTurnResumed(b.id);
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/dismiss', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  if (!row || row.body.type !== 'card') return c.json({ error: 'not a card' }, 400);
  // A full pause stops every card dismissal before it is written or enqueued.
  if (isFullyPaused(c.get('user').id)) return c.json({ error: 'Taskbot is paused.' }, 409);
  const body: any = { ...row.body, status: row.body.card === 'connect' ? 'skipped' : 'dismissed' };
  updateRow(b.id, row.seq, body);
  if (row.body.card === 'connect') {
    const skipOrigin: Origin = (row.body as any).origin ?? 'user';
    if (skipOrigin === 'user') enqueue(b.id, { type: 'system', text: `The user skipped connecting ${row.body.toolkitName}. Continue without it.`, origin: 'user' });
    else enqueue(b.id, { type: 'system', text: `The user skipped connecting ${row.body.toolkitName}. Continue without it.`, origin: skipOrigin, continuation: true });
  }
  return c.json({ ok: true });
});

// ---------- routines / tasks / memories ----------

api.get('/bots/:id/routines', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ routines: listRoutines(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.patch('/routines/:id', async (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  const { enabled } = await c.req.json<{ enabled: boolean }>();
  if (enabled && !r.enabled) {
    const err = routineLimitError(c.get('user').id, r.bot_id, r.schedule, r.timezone, { excludeRoutineId: r.id, checkCounts: true });
    if (err) return c.json({ error: err }, 409);
  }
  db.prepare('UPDATE routines SET enabled=? WHERE id=?').run(enabled ? 1 : 0, r.id);
  const next = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(r.id));
  enabled ? scheduleRoutine(next) : unscheduleRoutine(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ routine: next });
});

api.post('/routines/:id/run', (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  // A full pause stops the run before it starts: no turn is enqueued and no missed run is recorded
  // for a manual run the user asked for while paused.
  if (isFullyPaused(c.get('user').id)) return c.json({ error: 'Taskbot is paused.' }, 409);
  const res = runRoutine(r.id, { manual: true });
  if (!res.ok) {
    return c.json({ error: res.reason === 'already running' ? 'This routine is already running.' : `Can't run now: ${res.reason}.` }, 409);
  }
  return c.json({ ok: true });
});

api.delete('/routines/:id', async (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  unscheduleRoutine(r.id);
  await deleteEventTrigger(r.id);
  db.prepare('DELETE FROM routines WHERE id=?').run(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ ok: true });
});

api.get('/bots/:id/tasks', (c) => {
  const userId = c.get('user').id;
  const b = ownBot(userId, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const ready = readyDraftTaskIds(userId);
  return c.json({ tasks: listTasks(b.id).map((t) => ({ ...t, draftReady: ready.has(t.id) })) });
});

/** The newest question card in the bot's current generation still waiting on the user, or null. */
function newestPendingQuestionCard(botId: string, generation: number): any | null {
  const rows = db.prepare("SELECT seq, body FROM rows WHERE bot_id=? AND generation=? AND kind='card' ORDER BY seq").all(botId, generation) as any[];
  for (const r of [...rows].reverse()) {
    try {
      const b = JSON.parse(r.body);
      if (b.type === 'card' && b.card === 'question' && b.status === 'pending') return { seq: r.seq, ...b };
    } catch { /* skip an unreadable row */ }
  }
  return null;
}

const CARD_FRESH_MS = 30 * 60_000;

/**
 * The pending question card a typed message may continue, or null. Only a card whose stored origin is
 * exactly `self` or `routine` may continue, and then only when ALL hold: it is the newest
 * message-or-card row of this generation (checked before the new message row is appended), it was
 * created less than 30 minutes ago, and — for a self card — the user has not paused taskbot's own
 * work. A user-origin card, or one with no origin, never continues: its typed reply is an ordinary
 * user message and the card is left as it is. When a self/routine card exists but fails any of those
 * checks, every pending self/routine question card of the generation is dismissed first, so it can
 * never capture a later message either.
 */
function continuationCard(userId: string, botId: string, generation: number): any | null {
  const rows = db.prepare("SELECT seq, body, created_at, kind FROM rows WHERE bot_id=? AND generation=? AND kind IN ('message','card') ORDER BY seq").all(botId, generation) as any[];
  const newest = rows[rows.length - 1];
  let card: any | null = null;
  if (newest) {
    try {
      const b = JSON.parse(newest.body);
      if (b.type === 'card' && b.card === 'question' && b.status === 'pending') card = { seq: newest.seq, created_at: newest.created_at, ...b };
    } catch { /* an unreadable row is not a card */ }
  }
  if (!card) {
    dismissStaleQuestionCards(botId, generation);
    return null;
  }
  const origin: string = (card as any).origin ?? '';
  // A user-origin card and a card with no origin are answered like any ordinary message.
  if (origin !== 'self' && origin !== 'routine') return null;
  const fresh = now() - (card.created_at as number) < CARD_FRESH_MS;
  const notPaused = origin !== 'self' || !isPaused(userId);
  if (fresh && notPaused) return card;
  dismissStaleQuestionCards(botId, generation);
  return null;
}

/** Set every pending self/routine question card of the generation to dismissed: a stale card can never capture a later message. */
function dismissStaleQuestionCards(botId: string, generation: number): void {
  const cards = db.prepare("SELECT seq, body FROM rows WHERE bot_id=? AND generation=? AND kind='card' ORDER BY seq").all(botId, generation) as any[];
  for (const r of cards) {
    try {
      const b = JSON.parse(r.body);
      if (b.type === 'card' && b.card === 'question' && b.status === 'pending' && (b.origin === 'self' || b.origin === 'routine')) {
        updateRow(botId, r.seq, { ...b, status: 'dismissed' });
      }
    } catch { /* skip an unreadable row */ }
  }
}

/** The user answered something: move this bot's stalled "waiting on you" tasks back to working.
 *  Thread tasks live on their owner's bot but run on a separate thread, so only the thread's own
 *  messages resume them (taskTurnResumed). */
function resumeWaitingTasks(userId: string, botId: string) {
  const changed = db.prepare("UPDATE tasks SET state='working', updated_at=? WHERE bot_id=? AND state='needs_input' AND thread_bot_id IS NULL").run(now(), botId).changes;
  if (changed) hub.emit(userId, { type: 'tasks', botId });
}

api.delete('/tasks/:id', (c) => {
  const t = db.prepare('SELECT t.id, t.bot_id, t.thread_bot_id FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE t.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!t) return c.json({ error: 'not found' }, 404);
  if (t.thread_bot_id) deleteTaskThread(t.thread_bot_id);
  db.prepare('DELETE FROM tasks WHERE id=?').run(t.id);
  hub.emit(c.get('user').id, { type: 'tasks', botId: t.bot_id });
  return c.json({ ok: true });
});

api.post('/tasks/:id/done', (c) => {
  const t = db.prepare('SELECT t.id, t.bot_id FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE t.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!t) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE tasks SET state=?, updated_at=? WHERE id=?').run('done', now(), t.id);
  hub.emit(c.get('user').id, { type: 'tasks', botId: t.bot_id });
  return c.json({ ok: true });
});

api.get('/tasks', (c) => {
  const userId = c.get('user').id;
  const rows = db.prepare('SELECT t.* FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? ORDER BY t.updated_at DESC LIMIT 200').all(userId) as any[];
  const ready = readyDraftTaskIds(userId);
  return c.json({ tasks: rows.map((r) => ({ ...toTask(r), draftReady: ready.has(r.id) })) });
});

api.post('/tasks', async (c) => {
  const body = await c.req.json<{ title?: unknown }>().catch(() => null) as { title?: unknown } | null;
  const res = createTask(c.get('user').id, String(body?.title ?? ''));
  return res.ok ? c.json({ task: res.task }) : c.json({ error: res.error }, res.status);
});

api.post('/tasks/:id/start', (c) => {
  const res = startTask(c.get('user').id, c.req.param('id'));
  return res.ok ? c.json({ task: res.task }) : c.json({ error: res.error }, res.status);
});

api.post('/tasks/:id/reply', sameOriginOnly, messageBodyLimit, async (c) => {
  const userId = c.get('user').id;
  const taskId = c.req.param('id');
  // Ownership first, then attachment validation, then writes: a refused reply writes nothing.
  const owns = db.prepare('SELECT 1 AS x FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE t.id=? AND b.user_id=?').get(taskId, userId);
  if (!owns) return c.json({ error: 'not found' }, 404);
  const body = await messageBody(c);
  if (body?.text !== undefined && typeof body.text !== 'string') return c.json({ error: 'text must be a string' }, 400);
  const prepared = prepareAttachments(userId, { fileIds: body?.fileIds, documentIds: body?.documentIds });
  if (!prepared.ok) return c.json({ error: prepared.error }, prepared.status);
  const res = replyTask(userId, taskId, String(body?.text ?? ''), prepared);
  return res.ok ? c.json({ task: res.task }) : c.json({ error: res.error }, res.status);
});

api.patch('/tasks/:id/area', async (c) => {
  const userId = c.get('user').id;
  const t = db.prepare('SELECT t.id, t.bot_id FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE t.id=? AND b.user_id=?').get(c.req.param('id'), userId) as any;
  if (!t) return c.json({ error: 'not found' }, 404);
  const body = (await c.req.json().catch(() => null)) as { area?: unknown } | null;
  const area = parseArea(body?.area);
  if (area === undefined) return c.json({ error: 'area must be "work", "personal" or null' }, 400);
  db.prepare('UPDATE tasks SET area=? WHERE id=?').run(area ?? 'none', t.id);
  hub.emit(userId, { type: 'tasks', botId: t.bot_id });
  return c.json({ ok: true });
});

api.get('/bots/:id/memories', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rows = db.prepare('SELECT * FROM memories WHERE bot_id=? ORDER BY created_at DESC').all(b.id) as any[];
  return c.json({ memories: rows.map((m) => ({ id: m.id, botId: m.bot_id, text: m.text, createdAt: m.created_at })) });
});

api.delete('/memories/:id', (c) => {
  db.prepare('DELETE FROM memories WHERE id=? AND bot_id IN (SELECT id FROM bots WHERE user_id=?)').run(c.req.param('id'), c.get('user').id);
  return c.json({ ok: true });
});

// ---------- computer ----------

api.get('/computer', async (c) => c.json({ computer: await refreshComputer(c.get('user').id) }));

api.post('/computer/ensure', (c) => {
  const userId = c.get('user').id;
  // A full pause stops the computer from being created or woken.
  if (isFullyPaused(userId)) return c.json({ error: 'Taskbot is paused.' }, 409);
  ensureComputer(userId).catch((e) => console.warn('[computer] ensure failed', e.message));
  return c.json({ computer: computerState(userId) });
});

api.post('/computer/suspend', async (c) => {
  await suspendComputer(c.get('user').id);
  return c.json({ computer: computerState(c.get('user').id) });
});

api.get('/bots/:id/screenshot', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const comp = db.prepare("SELECT computer_id FROM computers WHERE user_id=? AND status='running'").get(user.id) as any;
  const scr = db.prepare('SELECT screen_id FROM screens WHERE bot_id=?').get(b.id) as any;
  if (!comp?.computer_id || !scr) return c.body(null, 204);
  try {
    const s = await computers.screenshot(comp.computer_id, scr.screen_id);
    const b64 = s.image.replace(/^data:[^,]+,/, '');
    return c.body(Buffer.from(b64, 'base64'), 200, { 'Content-Type': s.mime_type ?? 'image/jpeg', 'Cache-Control': 'no-store' });
  } catch {
    return c.body(null, 204);
  }
});

// ---------- apps (Composio marketplace) ----------

function accountError(c: any, e: any): Response {
  if (e instanceof AppAccountError) return c.json({ error: e.message }, e.status);
  throw e;
}

api.get('/apps', async (c) => {
  const user = c.get('user');
  const search = (c.req.query('search') ?? '').toLowerCase();
  const category = c.req.query('category') ?? '';
  const [all, connected, accounts] = await Promise.all([
    catalog(),
    connectedToolkits(user.id).catch(() => new Set<string>()),
    listAccounts(user.id).catch(() => [] as AppAccount[]),
  ]);
  const byToolkit: Record<string, AppAccount[]> = {};
  for (const a of accounts) if ((LIVE_STATUSES as readonly string[]).includes(a.status)) (byToolkit[a.toolkit] ??= []).push(a);
  let items: Toolkit[] = all.map((t) => {
    const item: Toolkit = { ...t, connected: connected.has(t.slug) };
    if (byToolkit[t.slug]?.length) item.accounts = byToolkit[t.slug];
    return item;
  });
  items = sortPopularFirst(items);
  if (search) items = items.filter((t) => t.name.toLowerCase().includes(search) || t.slug.includes(search) || t.description?.toLowerCase().includes(search));
  if (category) items = filterByCategory(items, category);
  const categories = [...new Set(all.flatMap((t) => t.categories))].sort();
  const connectedApps = all.filter((t) => byToolkit[t.slug]?.length).map((t) => ({ ...t, connected: true, accounts: byToolkit[t.slug] }));
  return c.json({ apps: items.slice(0, Number(c.req.query('limit') ?? 120)), connected: [...connected], connectedApps, categories, groups: groupsFor(new Set(all.map((t) => t.slug))), total: items.length, accounts: byToolkit });
});

api.post('/apps/:slug/connect', async (c) => {
  const user = c.get('user');
  const slug = c.req.param('slug').toLowerCase();
  const { botId, seq, alias } = await c.req.json<{ botId?: string; seq?: number; alias?: string }>().catch(() => ({} as any));
  const label = typeof alias === 'string' ? alias.toLowerCase().trim() : '';
  const cb = new URL(`${env.serverUrl}/api/apps/callback`);
  cb.searchParams.set('slug', slug);
  if (botId) cb.searchParams.set('bot', botId);
  if (seq) cb.searchParams.set('seq', String(seq));
  if (label) cb.searchParams.set('alias', label);
  try {
    const r = await startConnect(user.id, slug, cb.toString(), label || undefined);
    hub.emit(user.id, { type: 'connections' });
    return c.json(r);
  } catch (e) { return accountError(c, e); }
});

api.get('/apps/callback', async (c) => {
  const userId = userFromCookieHeader(c.req.header('cookie'))?.id ?? '';
  const rawSlug = (c.req.query('slug') ?? '').toLowerCase();
  const slug = /^[a-z0-9_-]{1,64}$/.test(rawSlug) ? rawSlug : '';
  const botId = c.req.query('bot');
  const seq = Number(c.req.query('seq') ?? 0);
  const rawAlias = c.req.query('alias');
  const alias = validAlias(rawAlias) ? rawAlias : '';
  const caId = c.req.query('connected_account_id');
  const ok = c.req.query('status') !== 'failed';
  const userExists = db.prepare('SELECT 1 FROM users WHERE id=?').get(userId);
  if (userExists && ok) {
    clearAccountCache(userId);
    let connectedNow: boolean;
    let matchedAlias: string | undefined;
    let matchedId: string | undefined;
    if (caId || alias) {
      const accounts = await listAccounts(userId).catch(() => [] as AppAccount[]);
      let account: AppAccount | undefined;
      if (caId) account = accounts.find((a) => a.id === caId && a.toolkit === slug);
      else {
        for (const a of accounts) {
          if (a.toolkit === slug && a.alias === alias && (!account || (a.createdAt ?? '') >= (account.createdAt ?? ''))) account = a;
        }
      }
      connectedNow = account?.status === 'ACTIVE';
      matchedAlias = account?.alias ?? undefined;
      matchedId = account?.id;
    } else {
      connectedNow = (await connectedToolkits(userId).catch(() => new Set<string>())).has(slug);
    }
    if (connectedNow) {
      if (matchedId && slug) {
        try { await narrowAlwaysAllowForSecondAccount(userId, slug, matchedId); } catch (e) { console.warn('[apps] always-allow narrowing skipped', (e as Error).message); }
      }
      hub.emit(userId, { type: 'connections' });
      if (botId && ownBot(userId, botId)) {
        const info = await toolkitInfo(slug);
        let cardOrigin: Origin = 'user';
        if (seq) {
          const row = getRow(botId, seq);
          if (row?.body.type === 'card' && row.body.card === 'connect') {
            cardOrigin = (row.body as any).origin ?? 'user';
            updateRow(botId, seq, { ...row.body, status: 'connected' });
          }
        }
        const connectText = `The user connected ${info?.name ?? slug}${matchedAlias ? ` (account "${matchedAlias}")` : ''}. Continue with what you were doing.`;
        if (cardOrigin === 'user') enqueue(botId, { type: 'system', text: connectText, origin: 'user' });
        else enqueue(botId, { type: 'system', text: connectText, origin: cardOrigin, continuation: true });
      }
    }
  }
  const target = JSON.stringify(new URL(env.appUrl).origin).replace(/</g, '\\u003c');
  return c.html(`<!doctype html><meta charset="utf-8"><title>Connected</title><body style="font-family:system-ui;padding:40px;text-align:center">${ok ? 'Connected. You can close this window.' : 'Connection failed.'}<script>try{window.opener&&window.opener.postMessage({type:'taskbot-connected',slug:${JSON.stringify(slug).replace(/</g, '\\u003c')},ok:${ok}},${target})}catch(e){};setTimeout(()=>window.close(),800)</script></body>`);
});

api.patch('/apps/:slug/accounts/:id', async (c) => {
  const user = c.get('user');
  const slug = c.req.param('slug').toLowerCase();
  const { alias } = await c.req.json<{ alias?: string }>().catch(() => ({} as any));
  try {
    const account = await setAccountAlias(user.id, slug, c.req.param('id'), String(alias ?? ''));
    hub.emit(user.id, { type: 'connections' });
    return c.json({ account });
  } catch (e) { return accountError(c, e); }
});

api.post('/apps/:slug/accounts/:id/reconnect', async (c) => {
  const user = c.get('user');
  const slug = c.req.param('slug').toLowerCase();
  const id = c.req.param('id');
  const cb = new URL(`${env.serverUrl}/api/apps/callback`);
  cb.searchParams.set('slug', slug);
  const known = (await listAccounts(user.id).catch(() => [] as AppAccount[])).find((a) => a.id === id && a.toolkit === slug);
  if (known?.alias) cb.searchParams.set('alias', known.alias);
  try {
    const r = await reconnectAccount(user.id, slug, id, cb.toString());
    hub.emit(user.id, { type: 'connections' });
    return c.json(r);
  } catch (e) { return accountError(c, e); }
});

api.delete('/apps/:slug/accounts/:id', async (c) => {
  const user = c.get('user');
  try {
    await disconnectAccount(user.id, c.req.param('slug').toLowerCase(), c.req.param('id'));
    hub.emit(user.id, { type: 'connections' });
    return c.json({ ok: true });
  } catch (e) { return accountError(c, e); }
});

api.delete('/apps/:slug', async (c) => {
  try {
    await disconnect(c.get('user').id, c.req.param('slug').toLowerCase());
    hub.emit(c.get('user').id, { type: 'connections' });
    return c.json({ ok: true });
  } catch (e) { return accountError(c, e); }
});

api.get('/policies', (c) => c.json({ policies: db.prepare('SELECT tool, mode FROM policies WHERE user_id=?').all(c.get('user').id) }));
api.delete('/policies/:tool', requireCookieUser, (c) => {
  db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(c.get('user').id, c.req.param('tool'));
  return c.json({ ok: true });
});

api.route('/voice', voiceApi);
