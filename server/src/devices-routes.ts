import crypto from 'node:crypto';
import { Hono } from 'hono';
import { db } from './db.js';
import { env } from './env.js';
import { requireCookieUser, requireUser, type AuthVars } from './lib/auth.js';
import { deviceUrl, listDevices, mintCode, pairDevice, revokeDevice } from './devices.js';

/** /api/devices: pairing and device management. Mounted before the /api catch-all in index.ts so
 *  pairing requests are not answered by the session guard in routes.ts. */
export const devicesApi = new Hono<AuthVars>();

devicesApi.post('/codes', requireCookieUser, (c) => {
  const url = deviceUrl();
  if (!url) return c.json({ error: 'pairing is not configured: set GROKBOT_DEVICE_URL' }, 409);
  if (env.devLogin) return c.json({ error: 'pairing is off while DEV_LOGIN is on' }, 409);
  if (env.allowedEmails.length === 0) return c.json({ error: 'pairing needs a non-empty ALLOWED_EMAILS allowlist' }, 409);
  const { code, expiresAt } = mintCode(c.get('user').id);
  return c.json({ url: `${url}?code=${encodeURIComponent(code)}`, code, expiresAt });
});

devicesApi.post('/pair', async (c) => {
  if (!deviceUrl()) return c.json({ error: 'pairing is not configured: set GROKBOT_DEVICE_URL' }, 404);
  const body = await c.req.json<{ code?: unknown; name?: unknown }>().catch(() => null);
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid body' }, 400);
  const { code, name } = body;
  if (typeof code !== 'string' || !code.trim()) return c.json({ error: 'code required' }, 400);
  if (typeof name !== 'string' || !name.trim()) return c.json({ error: 'name required' }, 400);
  const paired = pairDevice(code.trim(), name.trim().slice(0, 60));
  if (!paired) return c.json({ error: 'invalid or expired code' }, 401);
  return c.json({ token: paired.token });
});

devicesApi.get('/', requireCookieUser, (c) => c.json({ devices: listDevices(c.get('user').id) }));

devicesApi.delete('/me', requireUser, (c) => {
  if (c.get('authKind') !== 'device') return c.json({ error: 'forbidden' }, 403);
  const t = c.req.header('authorization')!.slice('Bearer '.length).trim();
  const row = db.prepare('SELECT id, user_id FROM devices WHERE token_hash=?').get(crypto.createHash('sha256').update(t).digest('hex')) as { id: string; user_id: string } | undefined;
  if (!row || !revokeDevice(row.user_id, row.id)) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

devicesApi.delete('/:id', requireCookieUser, (c) => {
  if (!revokeDevice(c.get('user').id, c.req.param('id'))) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});