import crypto from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { db } from './db.js';
import { env } from './env.js';
import { requireCookieUser, requireUser, type AuthVars } from './lib/auth.js';
import { deviceUrl, listDevices, mintCode, pairDevice, revokeDevice, setDeviceApns } from './devices.js';

/** /api/devices: pairing and device management. Mounted before the /api catch-all in index.ts so
 *  pairing requests are not answered by the session guard in routes.ts. */
export const devicesApi = new Hono<AuthVars>();

devicesApi.post('/codes', requireCookieUser, (c) => {
  const url = deviceUrl();
  if (!url) return c.json({ error: 'pairing is not configured: set TASKBOT_DEVICE_URL' }, 409);
  if (env.devLogin) return c.json({ error: 'pairing is off while DEV_LOGIN is on' }, 409);
  if (env.allowedEmails.length === 0) return c.json({ error: 'pairing needs a non-empty ALLOWED_EMAILS allowlist' }, 409);
  const { code, expiresAt } = mintCode(c.get('user').id);
  return c.json({ url, code, expiresAt });
});

/** In-memory limiter for POST /pair: the 21st failure inside a sliding 10-minute window answers
 *  429. Nothing is refused or throttled — every guess is still evaluated by pairDevice and a
 *  correct one still succeeds — only the status of a wrong guess changes from 401 to 429. */
const PAIR_FAIL_LIMIT = 20;
const PAIR_FAIL_WINDOW_MS = 10 * 60 * 1000;
let pairFailures: number[] = [];

/** Clears the /pair failure window. For tests only: the counter is module state. */
export function resetPairFailures(): void {
  pairFailures = [];
}

/** The unauthenticated /pair body is capped at 4 KB: a Content-Length above the cap is refused
 *  before reading the body at all; the byte count (not character count) is re-checked after. */
const PAIR_MAX_BODY_BYTES = 4 * 1024;

devicesApi.post('/pair', (c, next) => bodyLimit({
  maxSize: PAIR_MAX_BODY_BYTES,
  onError: (c) => c.json({ error: 'body too large' }, 413),
})(c, next), async (c) => {
  if (!deviceUrl()) return c.json({ error: 'pairing is not configured: set TASKBOT_DEVICE_URL' }, 404);
  const declared = Number(c.req.header('content-length'));
  if (Number.isFinite(declared) && declared > PAIR_MAX_BODY_BYTES) return c.json({ error: 'body too large' }, 413);
  const raw = await c.req.text().catch(() => null);
  if (raw === null || Buffer.byteLength(raw) > PAIR_MAX_BODY_BYTES) return c.json({ error: 'body too large' }, 413);
  const body = (() => { try { return JSON.parse(raw); } catch { return null; } })();
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid body' }, 400);
  const { code, name } = body;
  if (typeof code !== 'string' || !code.trim()) return c.json({ error: 'code required' }, 400);
  if (typeof name !== 'string' || !name.trim()) return c.json({ error: 'name required' }, 400);
  const paired = pairDevice(code.trim(), name.trim().slice(0, 60));
  if (paired) return c.json({ token: paired.token });
  pairFailures = pairFailures.filter((t) => t > Date.now() - PAIR_FAIL_WINDOW_MS);
  if (pairFailures.length >= PAIR_FAIL_LIMIT) return c.json({ error: 'too many failed attempts; try again later' }, 429);
  pairFailures.push(Date.now());
  return c.json({ error: 'invalid or expired code' }, 401);
});

devicesApi.get('/', requireCookieUser, (c) => c.json({ devices: listDevices(c.get('user').id) }));

devicesApi.delete('/me', requireUser, (c) => {
  if (c.get('authKind') !== 'device') return c.json({ error: 'forbidden' }, 403);
  const t = c.req.header('authorization')!.slice('Bearer '.length).trim();
  const row = db.prepare('SELECT id, user_id FROM devices WHERE token_hash=?').get(crypto.createHash('sha256').update(t).digest('hex')) as { id: string; user_id: string } | undefined;
  if (!row || !revokeDevice(row.user_id, row.id)) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

/** A paired device registers its APNs token: bearer-auth only, writing only to its own row. */
devicesApi.put('/me/apns', requireUser, async (c) => {
  if (c.get('authKind') !== 'device') return c.json({ error: 'forbidden' }, 403);
  const body = (await c.req.json().catch(() => null)) as { token?: unknown; environment?: unknown } | null;
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid body' }, 400);
  const { token, environment } = body;
  if (typeof token !== 'string' || !/^[0-9a-fA-F]{32,200}$/.test(token)) return c.json({ error: 'token must be 32-200 hex characters' }, 400);
  if (environment !== 'sandbox' && environment !== 'production') return c.json({ error: 'environment must be "sandbox" or "production"' }, 400);
  const t = c.req.header('authorization')!.slice('Bearer '.length).trim();
  const row = db.prepare('SELECT id FROM devices WHERE token_hash=?').get(crypto.createHash('sha256').update(t).digest('hex')) as { id: string } | undefined;
  if (!row) return c.json({ error: 'not found' }, 404);
  setDeviceApns(row.id, token.toLowerCase(), environment);
  return c.json({ ok: true });
});

devicesApi.delete('/:id', requireCookieUser, (c) => {
  if (!revokeDevice(c.get('user').id, c.req.param('id'))) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});