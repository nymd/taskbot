import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { db, now } from '../db.js';
import { env } from '../env.js';
import { token } from './ids.js';
import { userIdForDeviceToken } from '../devices.js';
import type { User } from '../types.js';

const COOKIE = 'grokbot_session';
const TTL_MS = 30 * 24 * 3600 * 1000;

export const PRIVATE_MSG = 'This grokbot is private.';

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

/** The user behind an `Authorization: Bearer <device token>` header, or null: pairing needs a
 *  non-empty allowlist, and the token must name a device whose user row exists and passes it. */
export function userFromBearer(header: string | undefined): User | null {
  if (!header?.startsWith('Bearer ')) return null;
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

export const requireUser: MiddlewareHandler<AuthVars> = async (c, next) => {
  const u = userFromToken(getCookie(c, COOKIE));
  if (u) {
    c.set('user', u);
    c.set('authKind', 'cookie');
    await next();
    return;
  }
  const d = userFromBearer(c.req.header('authorization'));
  if (!d) return c.json({ error: 'unauthenticated' }, 401);
  c.set('user', d);
  c.set('authKind', 'device');
  await next();
};

/** requireUser for routes a paired device may not use: any bearer token is refused with 403. */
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
