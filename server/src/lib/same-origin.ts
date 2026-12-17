import { env } from '../env.js';
import type { AuthVars } from './auth.js';
import type { MiddlewareHandler } from 'hono';

/** CSRF guard for cookie-authenticated writes: unsafe methods from a cookie session are refused when
 *  `Sec-Fetch-Site` says cross-site, or when an `Origin` header names a site that is neither
 *  `env.appUrl` nor `env.serverUrl`. Device bearers and safe methods (GET, HEAD, OPTIONS) pass.
 *  A cookie request with no Origin and no cross-site Sec-Fetch-Site also passes. */
function allowedOrigins(): Set<string> {
  const set = new Set<string>();
  for (const base of [env.appUrl, env.serverUrl]) {
    try {
      set.add(new URL(base).origin);
    } catch {
      // A malformed base contributes nothing; the other one still counts.
    }
  }
  return set;
}

export const sameOriginOnly: MiddlewareHandler<AuthVars> = async (c, next) => {
  const method = c.req.method;
  if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) return next();
  if (c.get('authKind') !== 'cookie') return next();
  if (c.req.header('sec-fetch-site') === 'cross-site') return c.json({ error: 'forbidden' }, 403);
  const origin = c.req.header('origin');
  if (origin) {
    let originUrl: string;
    try {
      originUrl = new URL(origin).origin;
    } catch {
      return c.json({ error: 'forbidden' }, 403);
    }
    if (!allowedOrigins().has(originUrl)) return c.json({ error: 'forbidden' }, 403);
  }
  await next();
};