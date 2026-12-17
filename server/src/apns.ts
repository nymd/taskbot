import { createPrivateKey, sign } from 'node:crypto';
import http2 from 'node:http2';
import { readFileSync } from 'node:fs';
import { db, now } from './db.js';

/**
 * APNs (Apple Push Notification service) sender. Config comes from APNS_KEY_PATH, APNS_KEY_ID,
 * APNS_TEAM_ID and APNS_TOPIC; when any is unset or the key file cannot be read, sending is a
 * no-op. The provider JWT is an ES256 token cached for 40 minutes. A 410 response or a 400 with
 * reason BadDeviceToken clears that device's token. Never logs a token, JWT or key.
 */

export interface ApnsConfig {
  keyPath: string;
  keyId: string;
  teamId: string;
  topic: string;
  key: string;
}

export function readApnsConfig(env: NodeJS.ProcessEnv = process.env): ApnsConfig | null {
  const keyPath = env.APNS_KEY_PATH;
  const keyId = env.APNS_KEY_ID;
  const teamId = env.APNS_TEAM_ID;
  const topic = env.APNS_TOPIC;
  if (!keyPath || !keyId || !teamId || !topic) return null;
  let key: string;
  try {
    key = readFileSync(keyPath, 'utf8');
  } catch {
    return null;
  }
  return { keyPath, keyId, teamId, topic, key };
}

export type ApnsEventKind = 'approval' | 'question' | 'task' | 'inbox';

export interface ApnsEvent {
  kind: ApnsEventKind;
  id: string;
}

const TITLES: Record<ApnsEventKind, string> = {
  approval: 'Approval needed',
  question: 'Question for you',
  task: 'Task ready',
  inbox: 'Needs your attention',
};

const b64url = (b: Buffer): string => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const JWT_CACHE_MS = 40 * 60_000;
let cachedJwt: { token: string; expiresAt: number } | null = null;

/** The ES256 provider JWT (ieee-p1363 signatures), cached for 40 minutes. */
export function providerJwt(cfg: ApnsConfig): string {
  if (cachedJwt && cachedJwt.expiresAt > now()) return cachedJwt.token;
  const key = createPrivateKey(cfg.key);
  const header = b64url(Buffer.from(JSON.stringify({ alg: 'ES256', kid: cfg.keyId }), 'utf8'));
  const iat = Math.floor(now() / 1000);
  const claims = b64url(Buffer.from(JSON.stringify({ iss: cfg.teamId, iat, exp: iat + 3600 }), 'utf8'));
  const data = `${header}.${claims}`;
  const sig = sign('sha256', Buffer.from(data, 'utf8'), { key, dsaEncoding: 'ieee-p1363' });
  const token = `${data}.${b64url(sig)}`;
  cachedJwt = { token, expiresAt: now() + JWT_CACHE_MS };
  return token;
}

/** Test hook: forget the cached JWT (and anything test-injected). */
export function resetApnsForTests(): void {
  cachedJwt = null;
  transport = null;
  originOverride = null;
}

export interface ApnsRequest {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export interface ApnsResponse {
  status: number;
  body: string;
}

export type ApnsTransport = (req: ApnsRequest) => Promise<ApnsResponse>;

let transport: ApnsTransport | null = null;

/** Test hook: swap the http2 transport (null restores the real one). Tests never open a socket. */
export function setApnsTransportForTests(t: ApnsTransport | null): void {
  transport = t;
}

const APNS_HOSTS = { production: 'api.push.apple.com', sandbox: 'api.sandbox.push.apple.com' } as const;

/** Test hook: where the real transport connects instead of the Apple host (a loopback server). */
let originOverride: string | null = null;
export function setApnsOriginForTests(origin: string | null): void {
  originOverride = origin;
}

/** The real transport: one http2 session per request, both session and stream guarded. A failure
 *  cancels the stream and destroys the session, so a timed-out request leaks no socket. */
export function defaultTransport(req: ApnsRequest, timeoutMs = 10_000): Promise<ApnsResponse> {
  return new Promise<ApnsResponse>((resolve, reject) => {
    const client = http2.connect(originOverride ?? `https://${req.host}`);
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    let stream: ReturnType<typeof client.request> | undefined;
    const fail = (e: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { stream?.close(); } catch { /* already gone */ }
      client.destroy();
      reject(e);
    };
    timer = setTimeout(() => fail(new Error('apns request timed out')), timeoutMs);
    timer.unref?.();
    client.on('error', fail);
    stream = client.request({ ':method': 'POST', ':path': req.path, ...req.headers });
    stream.on('error', fail);
    stream.on('response', (headers) => {
      let body = '';
      stream.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      stream.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.close();
        resolve({ status: Number(headers[':status']), body });
      });
    });
    stream.end(req.body);
  });
}

function isBadDeviceToken(res: ApnsResponse): boolean {
  if (res.status !== 400) return false;
  try {
    return (JSON.parse(res.body) as { reason?: unknown })?.reason === 'BadDeviceToken';
  } catch {
    return false;
  }
}

function clearToken(token: string): void {
  db.prepare('UPDATE devices SET apns_token=NULL, apns_env=NULL WHERE apns_token=?').run(token);
}

/** The user's badge: open inbox items with priority urgent or normal, what the web sidebar counts. */
function badgeCount(userId: string): number {
  return (db.prepare("SELECT COUNT(*) n FROM inbox_items WHERE user_id=? AND status='open' AND priority IN ('urgent','normal')").get(userId) as { n: number }).n;
}

export interface ApnsDevice {
  id: string;
  userId: string;
  token: string;
  environment: 'sandbox' | 'production';
}

/**
 * One send to one device. A no-op when APNs is not configured. Clears the device's token on a 410
 * or a 400 BadDeviceToken. Resolves even when delivery fails; never throws.
 */
export async function sendApns(device: ApnsDevice, ev: ApnsEvent): Promise<void> {
  const cfg = readApnsConfig();
  if (!cfg) return;
  const host = device.environment === 'sandbox' ? APNS_HOSTS.sandbox : APNS_HOSTS.production;
  const payload = {
    aps: { alert: { title: TITLES[ev.kind] }, sound: 'default', badge: badgeCount(device.userId) },
    kind: ev.kind,
    id: ev.id,
  };
  const t = transport ?? defaultTransport;
  try {
    const res = await t({
      host,
      path: `/3/device/${device.token}`,
      headers: {
        authorization: `bearer ${providerJwt(cfg)}`,
        'apns-topic': cfg.topic,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (res.status === 410 || isBadDeviceToken(res)) clearToken(device.token);
  } catch {
    // Delivery failed; the next event simply retries. Nothing here is worth logging a token for.
  }
}

/**
 * Fire-and-forget push to every device the user has paired with an APNs token. Never throws to
 * the caller. One send per device; there is no throttle here (the web push throttle is separate).
 */
export function notifyDevices(userId: string, ev: ApnsEvent): void {
  try {
    const rows = db
      .prepare('SELECT id, user_id, apns_token, apns_env FROM devices WHERE user_id=? AND apns_token IS NOT NULL')
      .all(userId) as { id: string; user_id: string; apns_token: string; apns_env: string | null }[];
    for (const r of rows) {
      void sendApns(
        { id: r.id, userId: r.user_id, token: r.apns_token, environment: r.apns_env === 'sandbox' ? 'sandbox' : 'production' },
        ev,
      ).catch(() => {});
    }
  } catch {
    // Never throws to the caller.
  }
}