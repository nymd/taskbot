import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { token } from './ids.js';
import { deviceUrl, userIdForDeviceToken } from '../devices.js';
import type { User } from '../types.js';

const COOKIE = 'taskbot_session';
const TTL_MS = 30 * 24 * 3600 * 1000;

export const PRIVATE_MSG = 'This taskbot is private.';

export function isAllowedEmail(email: string | undefined): boolean {
  const list = env.allowedEmails;
  if (list.length === 0) return true;
  return !!email && list.includes(email.trim().toLowerCase());
}

/** True when the user may have background work run for them: an empty allowlist allows everyone,
 *  otherwise the user's email must be in it. Used by routines and the other self-initiated triggers. */
export function isAllowedUser(userId: string): boolean {
  const r = db.prepare('SELECT email FROM users WHERE id=?').get(userId) as any;
  return isAllowedEmail(r?.email);
}

export type AuthVars = { Variables: { user: User; authKind: 'cookie' | 'device' } };

export function createSession(c: Context, userId: string) {
  const t = token();
  db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(t, userId, now(), now() + TTL_MS);
  setCookie(c, COOKIE, t, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: TTL_MS / 1000 });
}

export function destroySession(c: Context) {
  const t = getCookie(c, COOKIE);
  if (t) db.prepare('DELETE FROM auth_sessions WHERE token=?').run(t);
  deleteCookie(c, COOKIE, { path: '/' });
}

export function userFromToken(t: string | undefined): User | null {
  if (!t) return null;
  const r = db
    .prepare('SELECT u.* FROM auth_sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires_at>?')
    .get(t, now()) as any;
  if (!r) return null;
  if (!isAllowedEmail(r.email)) return null;
  return { id: r.id, email: r.email, name: r.name, avatarUrl: r.avatar_url };
}

export function userFromCookieHeader(cookieHeader: string | undefined): User | null {
  const m = cookieHeader?.split(/;\s*/).find((p) => p.startsWith(`${COOKIE}=`));
  let t: string | undefined;
  try { t = m ? decodeURIComponent(m.slice(COOKIE.length + 1)) : undefined; } catch { return null; } // e.g. a lone '%'
  return userFromToken(t);
}

/** The user behind an `Authorization: Bearer <device token>` header, or null: the device feature
 *  must be on (TASKBOT_DEVICE_URL set, non-empty ALLOWED_EMAILS, DEV_LOGIN off — the same switches
 *  as minting and pairing), and the token must name a device whose user row exists and passes the
 *  allowlist. */
export function userFromBearer(header: string | undefined): User | null {
  if (!header?.startsWith('Bearer ')) return null;
  if (env.devLogin) return null;
  if (!deviceUrl()) return null;
  const t = header.slice('Bearer '.length).trim();
  if (!t) return null;
  if (env.allowedEmails.length === 0) return null;
  const userId = userIdForDeviceToken(t);
  if (!userId) return null;
  if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(userId)) return null;
  if (!isAllowedUser(userId)) return null;
  const r = db.prepare('SELECT id, email, name, avatar_url FROM users WHERE id=?').get(userId) as any;
  return { id: r.id, email: r.email, name: r.name, avatarUrl: r.avatar_url };
}

/** A bearer names a device row that still exists, whatever the switches say. */
export function deviceTokenExists(header: string | undefined): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const t = header.slice('Bearer '.length).trim();
  return !!t && userIdForDeviceToken(t) !== null;
}

/** True when the device feature is switched off: TASKBOT_DEVICE_URL unset or empty, ALLOWED_EMAILS
 *  empty, or DEV_LOGIN=1. A bearer naming a live device then gets 503, not 401, so the phone keeps
 *  its pairing. */
function deviceFeatureOff(): boolean {
  return !deviceUrl() || env.allowedEmails.length === 0 || env.devLogin;
}

export const requireUser: MiddlewareHandler<AuthVars> = async (c, next) => {
  const u = userFromToken(getCookie(c, COOKIE));
  if (u) {
    c.set('user', u);
    c.set('authKind', 'cookie');
    await next();
    return;
  }
  const header = c.req.header('authorization');
  const d = userFromBearer(header);
  if (!d) {
    // DEV_LOGIN=1: bearers are refused outright with 401, even for a live device (the same switch
    // as minting and pairing). Otherwise, a token that names a live device while the feature is off
    // (TASKBOT_DEVICE_URL unset, empty ALLOWED_EMAILS) gets 503 so the phone keeps its pairing
    // instead of erasing it on a 401. An unknown or revoked token stays 401.
    if (header?.startsWith('Bearer ') && env.devLogin) return c.json({ error: 'unauthenticated' }, 401);
    if (header?.startsWith('Bearer ') && deviceTokenExists(header) && deviceFeatureOff()) {
      return c.json({ error: 'device access is off on this server' }, 503);
    }
    return c.json({ error: 'unauthenticated' }, 401);
  }
  c.set('user', d);
  c.set('authKind', 'device');
  await next();
};

/** requireUser for routes a paired device may not use: with a valid cookie the route runs normally;
 *  any `Authorization: Bearer ...` header is refused with 403, whatever the token says — even a
 *  live device token, even while the device feature is off (no 503 here, unlike requireUser);
 *  anything else gets 401. */
export const requireCookieUser: MiddlewareHandler<AuthVars> = async (c, next) => {
  const u = userFromToken(getCookie(c, COOKIE));
  if (u) {
    c.set('user', u);
    c.set('authKind', 'cookie');
    await next();
    return;
  }
  if (c.req.header('authorization')?.startsWith('Bearer ')) return c.json({ error: 'forbidden' }, 403);
  return c.json({ error: 'unauthenticated' }, 401);
};
