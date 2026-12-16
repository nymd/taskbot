import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { Hono } from 'hono';
import { db, now } from './db.js';
import { env } from './env.js';
import { requireUser, type AuthVars } from './lib/auth.js';

/**
 * Web Push, payload-less: the browser is told only that something landed, the service worker fetches
 * the inbox itself. RFC 8291 (message encryption) is skipped, so all that is left is the VAPID
 * JWT (RFC 8292) and a bare POST to the push service. Owns its two tables.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS push_keys(id INTEGER PRIMARY KEY CHECK (id = 1), private_jwk TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS push_subscriptions(
  endpoint TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user ON push_subscriptions(user_id, created_at);
`);

const WINDOW_MS = 60_000;
const MAX_SUBSCRIPTIONS = 20;
const MAX_ENDPOINT_LEN = 2048;
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com'];
const PUSH_SUFFIXES = ['.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com'];

const b64url = (b: Buffer): string => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const b64urlDecode = (s: string): Buffer => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

/**
 * The VAPID JWT subject: an https URL the push service can reach us at. PUSH_SUBJECT wins when set;
 * otherwise the operator's own SERVER_URL when it is https; otherwise a local mailto.
 */
export function pushSubject(serverUrl: string = env.serverUrl): string {
  const s = (process.env.PUSH_SUBJECT ?? '').trim();
  if (s) return s;
  if (serverUrl.startsWith('https://')) return serverUrl;
  return 'mailto:grokbot@localhost';
}

type VapidKeys = { privateKey: KeyObject; publicKeyB64: string };

/** The P-256 keypair, generated once and read back from push_keys so it survives restarts. */
function keys(): VapidKeys {
  let row = db.prepare('SELECT private_jwk FROM push_keys WHERE id=1').get() as { private_jwk: string } | undefined;
  if (!row) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = privateKey.export({ format: 'jwk' }) as any;
    db.prepare('INSERT OR IGNORE INTO push_keys(id,private_jwk) VALUES (1,?)').run(JSON.stringify(jwk));
    row = db.prepare('SELECT private_jwk FROM push_keys WHERE id=1').get() as { private_jwk: string };
    const pub = publicKey.export({ format: 'jwk' }) as any;
    return { privateKey, publicKeyB64: b64url(concat04(pub.x, pub.y)) };
  }
  const privateKey = createPrivateKey({ key: JSON.parse(row.private_jwk), format: 'jwk' });
  const pub = createPublicKey(privateKey).export({ format: 'jwk' }) as any;
  return { privateKey, publicKeyB64: b64url(concat04(pub.x, pub.y)) };
}

/** The uncompressed P-256 point (0x04 || x || y) the browser subscribes with. */
function concat04(x: string, y: string): Buffer {
  const xb = b64urlDecode(x);
  const yb = b64urlDecode(y);
  return Buffer.concat([Buffer.from([4]), xb, yb]);
}

/** VAPID JWT for one endpoint: aud is the endpoint's origin, valid for 12 hours. */
function vapidJwt(endpoint: string, privateKey: KeyObject): string {
  const encode = (o: unknown): string => b64url(Buffer.from(JSON.stringify(o), 'utf8'));
  const header = encode({ typ: 'JWT', alg: 'ES256' });
  const claims = encode({ aud: new URL(endpoint).origin, exp: Math.floor(now() / 1000) + 12 * 3600, sub: process.env.PUSH_SUBJECT?.trim() || pushSubject() });
  const data = `${header}.${claims}`;
  const sig = sign('sha256', Buffer.from(data, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${data}.${b64url(sig)}`;
}

/**
 * SSRF guard for the URL we POST to: https only, no userinfo, no explicit port, and a host that is
 * one of the known push services. Everything else is false.
 */
export function validEndpoint(s: unknown): boolean {
  if (typeof s !== 'string' || s.length === 0 || s.length > MAX_ENDPOINT_LEN) return false;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username !== '' || u.password !== '') return false;
  if (u.port !== '') return false;
  const host = u.hostname.toLowerCase();
  return PUSH_HOSTS.includes(host) || PUSH_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

let fetchImpl: typeof fetch | null = null;

/** Test hook: swap the fetch used for the push POSTs (null restores the global one). */
export function setPushFetchForTests(f: typeof fetch | null): void {
  fetchImpl = f;
}

// ---------- throttling: at most one send per user per window ----------

const lastSendAt = new Map<string, number>();
const trailing = new Map<string, ReturnType<typeof setTimeout>>();

function clearTrailing(userId: string): void {
  const t = trailing.get(userId);
  if (t) {
    clearTimeout(t);
    trailing.delete(userId);
  }
}

function sendAll(userId: string): Promise<void> {
  lastSendAt.set(userId, now());
  clearTrailing(userId);
  return sendToSubscriptions(userId);
}

/**
 * Notify one user, payload-less. At most one send per user per 60 s: a call inside the window
 * schedules exactly one trailing send for the end of the window, whichever call arrives last.
 */
export async function notifyUser(userId: string): Promise<void> {
  const startedAt = lastSendAt.get(userId);
  if (startedAt !== undefined && now() - startedAt < WINDOW_MS) {
    clearTrailing(userId);
    const timer = setTimeout(() => {
      trailing.delete(userId);
      void sendAll(userId);
    }, WINDOW_MS - (now() - startedAt));
    timer.unref?.();
    trailing.set(userId, timer);
    return;
  }
  await sendAll(userId);
}

/** Test hook: forget the throttle windows and cancel any pending trailing send. */
export function resetPushThrottleForTests(): void {
  for (const userId of trailing.keys()) clearTrailing(userId);
  trailing.clear();
  lastSendAt.clear();
}

async function sendToSubscriptions(userId: string): Promise<void> {
  const rows = db.prepare('SELECT endpoint FROM push_subscriptions WHERE user_id=?').all(userId) as { endpoint: string }[];
  if (!rows.length) return;
  const { privateKey, publicKeyB64 } = keys();
  const errors: string[] = [];
  const gone: string[] = [];
  await Promise.all(
    rows.map(async ({ endpoint }) => {
      try {
        const res = await (fetchImpl ?? fetch)(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `vapid t=${vapidJwt(endpoint, privateKey)}, k=${publicKeyB64}`,
            TTL: '86400',
            Urgency: 'high',
            'Content-Length': '0',
          },
          body: '',
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status === 404 || res.status === 410) gone.push(endpoint);
        else if (!res.ok) errors.push(`HTTP ${res.status}`);
      } catch (e: any) {
        errors.push(String(e?.message ?? e));
      }
    }),
  );
  for (const endpoint of gone) db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(endpoint);
  if (errors.length) console.warn(`[push] ${errors.length} delivery failure(s) for user ${userId}: ${errors[0]}`);
}

// ---------- routes ----------

/** The JSON body object, or null when the body is missing, unparseable or not an object. */
async function bodyObject(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown> | null> {
  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    return null;
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

/** /api/push: web push subscriptions and the VAPID public key. */
export const pushApi = new Hono<AuthVars>();
pushApi.use('*', requireUser);

pushApi.get('/key', (c) => {
  try {
    return c.json({ publicKey: keys().publicKeyB64 });
  } catch (e: any) {
    console.warn('[push] key generation failed', e?.message ?? e);
    return c.json({ error: 'push is unavailable' }, 500);
  }
});

pushApi.post('/subscribe', async (c) => {
  const body = await bodyObject(c);
  const endpoint = body?.endpoint;
  if (!validEndpoint(endpoint)) return c.json({ error: 'endpoint is not a known push service URL' }, 400);
  const userId = c.get('user').id;
  db.prepare('INSERT OR IGNORE INTO push_subscriptions(endpoint,user_id,created_at) VALUES (?,?,?)').run(endpoint, userId, now());
  db.prepare('UPDATE push_subscriptions SET user_id=?, created_at=? WHERE endpoint=?').run(userId, now(), endpoint);
  const count = (db.prepare('SELECT COUNT(*) n FROM push_subscriptions WHERE user_id=?').get(userId) as { n: number }).n;
  if (count > MAX_SUBSCRIPTIONS) {
    db.prepare('DELETE FROM push_subscriptions WHERE rowid = (SELECT rowid FROM push_subscriptions WHERE user_id=? ORDER BY created_at, rowid LIMIT 1)').run(userId);
  }
  return c.json({ ok: true });
});

pushApi.delete('/subscribe', async (c) => {
  const body = await bodyObject(c);
  const endpoint = body?.endpoint;
  if (typeof endpoint !== 'string' || !endpoint) return c.json({ error: 'endpoint is required' }, 400);
  db.prepare('DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=?').run(endpoint, c.get('user').id);
  return c.json({ ok: true });
});
