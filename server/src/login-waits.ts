import { Hono } from 'hono';
import { db, now } from './db.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { updateRow } from './store.js';
import { enqueue, type Trigger } from './agent/loop.js';
import type { Origin } from './agent/origin.js';
import './p2-schema.js';

/**
 * Login waits: when a bot asks the user to sign in on the computer, every tool of that user that
 * touches the computer or the logged-in browser is refused until the user presses Done or Cancel.
 */

/** The built-ins that touch the computer or reach the logged-in browser; gated while a login wait is open. */
export const LOGIN_WAIT_GATED_TOOLS = new Set([
  'computer_screenshot', 'computer_click', 'computer_type', 'computer_key', 'computer_scroll', 'computer_drag',
  'open_browser', 'shell', 'save_file', 'keep_file', 'request_captcha_help', 'delegate_coding_task',
  'search_web', 'read_webpage', 'read_pages',
]);

/** The refusal a gated tool gets from the pre-check while a login wait is open: it never ran. */
export const LOGIN_WAIT_REFUSAL = 'Not run: the user is signing in on the computer. Wait until they are done.';

/**
 * What an already-running gated call reports when the user starts signing in while it runs. The impl
 * ran and may have taken effect, so the model is told to check before repeating anything like it.
 */
export const LOGIN_WAIT_WITHHELD = 'This call ran, but the user started signing in on the computer while it was running, so its output is withheld. It may have taken effect: check before doing anything like it again.';

export const LOGIN_DONE_TEXT = '[Login] The user finished signing in. Continue.';
export const LOGIN_CANCEL_TEXT = '[Login] The user cancelled the sign-in. Do not try to sign in another way.';

const WAIT_TTL_MS = 30 * 60 * 1000;

/** Whether the user currently has an open login wait (a bot waiting for them to sign in somewhere). */
export function openLoginWait(userId: string): boolean {
  const r = db.prepare("SELECT 1 FROM login_waits WHERE user_id=? AND status='open' LIMIT 1").get(userId);
  return !!r;
}

/**
 * Whether a login wait was open at any point since `startedAt`: an open one now, or any wait created
 * at or after `startedAt` for this user even if it has since been closed.
 */
export function loginWaitSince(userId: string, startedAt: number): boolean {
  if (openLoginWait(userId)) return true;
  return !!db.prepare('SELECT 1 FROM login_waits WHERE user_id=? AND created_at >= ? LIMIT 1').get(userId, startedAt);
}

/** Close an open wait: set its status, close the login card if it is still there, and enqueue the continuation. */
function closeLoginWait(waitId: string, status: 'done' | 'cancelled'): void {
  const w = db.prepare('SELECT id, bot_id, origin FROM login_waits WHERE id=?').get(waitId) as any;
  if (!w) return;
  db.prepare('UPDATE login_waits SET status=? WHERE id=?').run(status, waitId);
  const card = db
    .prepare("SELECT bot_id, seq, body FROM rows WHERE bot_id=? AND kind='card' AND json_extract(body,'$.waitId')=?")
    .get(w.bot_id, waitId) as any;
  if (card) {
    try {
      const b = JSON.parse(card.body);
      if (b?.type === 'card' && b.card === 'login') updateRow(card.bot_id, card.seq, { ...b, status });
    } catch { /* a card whose body no longer parses is left alone */ }
  }
  const trigger: Trigger = { type: 'system', text: status === 'done' ? LOGIN_DONE_TEXT : LOGIN_CANCEL_TEXT, origin: w.origin as Origin, continuation: true };
  enqueue(w.bot_id, trigger);
}

/** Cancel every open wait older than 30 minutes exactly as a user cancel would. */
export function expireLoginWaits(at: number): void {
  const stale = db.prepare("SELECT id FROM login_waits WHERE status='open' AND created_at < ?").all(at - WAIT_TTL_MS) as { id: string }[];
  for (const w of stale) closeLoginWait(w.id, 'cancelled');
}

/** Start the minute tick that expires stale login waits. */
export function initLoginWaits(): void {
  setInterval(() => {
    try {
      expireLoginWaits(now());
    } catch (e) {
      console.warn('[login-waits] expiry tick failed:', (e as Error).message);
    }
  }, 60_000).unref();
}

/** /api/login-waits: the login card's Done and Cancel buttons. */
export const loginWaitsApi = new Hono<AuthVars>();
loginWaitsApi.use('*', requireUser);

function resolveWait(c: any, status: 'done' | 'cancelled') {
  const user = c.get('user');
  const w = db.prepare('SELECT id, user_id, status FROM login_waits WHERE id=?').get(c.req.param('id')) as any;
  if (!w || w.user_id !== user.id) return c.json({ error: 'not found' }, 404);
  if (w.status !== 'open') return c.json({ error: 'not open' }, 409);
  closeLoginWait(w.id, status);
  return c.json({ ok: true });
}

loginWaitsApi.post('/:id/done', (c) => resolveWait(c, 'done'));
loginWaitsApi.post('/:id/cancel', (c) => resolveWait(c, 'cancelled'));

/** Deleting a bot cancels its open login waits (login_waits has no FK to bots). */
db.exec(`
CREATE TRIGGER IF NOT EXISTS login_waits_cancel_on_bot_delete AFTER DELETE ON bots
FOR EACH ROW BEGIN
  UPDATE login_waits SET status='cancelled' WHERE bot_id=OLD.id AND status='open';
END;
`);