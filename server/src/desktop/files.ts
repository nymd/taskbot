import crypto from 'node:crypto';
import path from 'node:path';
import { Hono } from 'hono';
import type { AuthVars } from '../lib/auth.js';
import { db } from '../db.js';
import { env } from '../env.js';
import { ComputerError, type AgentEndpoint } from '../computer-types.js';
import { isFullyPaused } from '../agent/origin.js';
import { desktopEndpoint } from './endpoint.js';
import { agent } from './agent-client.js';

/** Sign a short-lived token granting read access to a desktop file. */
export function signFileToken(computerId: string, filePath: string, ttlMs = 3_600_000): string {
  const payloadB64 = Buffer.from(JSON.stringify({ c: computerId, p: filePath, e: Date.now() + ttlMs })).toString('base64url');
  const sig = crypto.createHmac('sha256', env.sessionSecret).update(`taskbot-desktop-file:${payloadB64}`).digest('base64url');
  return `${payloadB64}.${sig}`;
}

/** Verify a desktop file token; 'expired' when past its TTL, null when invalid. */
export function verifyFileToken(token: string, nowMs = Date.now()): { computerId: string; path: string } | 'expired' | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  const expected = crypto.createHmac('sha256', env.sessionSecret).update(`taskbot-desktop-file:${payloadB64}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload: any;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof payload?.c !== 'string' || typeof payload?.p !== 'string') return null;
  if (typeof payload.e !== 'number' || payload.e <= nowMs) return 'expired';
  return { computerId: payload.c, path: payload.p };
}

type FileDeps = {
  endpoint?: typeof desktopEndpoint;
  fileStream?: typeof agent.fileStream;
  /** Wake the user's computer before serving a link (desktops sleep); defaults to computer.ensureComputer via a call-time dynamic import to avoid a load-time cycle. */
  ensure?: (userId: string) => Promise<string>;
};

// Dynamic import so the computer -> desktop/provider -> files cycle is only resolved at call time, after all modules are loaded.
const defaultEnsure = async (userId: string) => (await import('../computer.js')).ensureComputer(userId);

let deps: Required<FileDeps> = { endpoint: desktopEndpoint, fileStream: agent.fileStream, ensure: defaultEnsure };

/** Replace the endpoint lookup, file stream and computer-wake used by the route (tests); null restores defaults. */
export function setFileDeps(d: FileDeps | null): void {
  deps = d
    ? { endpoint: d.endpoint ?? desktopEndpoint, fileStream: d.fileStream ?? agent.fileStream, ensure: d.ensure ?? defaultEnsure }
    : { endpoint: desktopEndpoint, fileStream: agent.fileStream, ensure: defaultEnsure };
}

/** RFC 6266/5987 attachment header: ASCII fallback plus UTF-8 percent-encoded name. */
const contentDisposition = (name: string): string => {
  const cleaned = name.replace(/\r|\n/g, '');
  let fallback = '';
  for (const c of cleaned) {
    const code = c.codePointAt(0)!;
    fallback += code >= 0x20 && code <= 0x7e && !'"\\;'.includes(c) ? c : '_';
  }
  if (fallback === '' || /^[_\.]+$/.test(fallback)) fallback = 'download';
  const encoded = encodeURIComponent(cleaned).replace(/'/g, '%27').replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\*/g, '%2A');
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
};

export const desktopFilesApi = new Hono<AuthVars>();

const jsonErr = (status: number, error: string): Response =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

desktopFilesApi.get('/:token', async (c) => {
  const v = verifyFileToken(c.req.param('token'));
  if (v === null) return jsonErr(403, 'invalid link');
  if (v === 'expired') return jsonErr(410, 'link expired');
  const row = db.prepare('SELECT 1 FROM computers WHERE user_id=? AND computer_id=?').get(c.get('user').id, v.computerId);
  if (!row) return jsonErr(404, 'not found');
  // A full pause stops the computer wake: the link is refused before the provider is called.
  if (isFullyPaused(c.get('user').id)) return jsonErr(409, 'Taskbot is paused.');
  try {
    await deps.ensure(c.get('user').id);
  } catch (e: unknown) {
    if (e instanceof ComputerError) return jsonErr(e.status, e.message);
    throw e;
  }
  let ep: AgentEndpoint;
  try {
    ep = await deps.endpoint(v.computerId);
  } catch (e: unknown) {
    if (e instanceof ComputerError) return jsonErr(e.status, e.message);
    throw e;
  }
  let res: Response;
  try {
    res = await deps.fileStream(ep, v.path);
  } catch (e: unknown) {
    if (e instanceof ComputerError) return jsonErr(e.status, e.message);
    throw e;
  }
  if (!res.ok) {
    let body: any;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    return jsonErr(res.status, typeof body?.error === 'string' ? body.error : 'download failed');
  }
  const upHeaders = res.headers;
  let disposition: string;
  const upDisp = upHeaders.get('content-disposition');
  if (upDisp && upDisp.trim().toLowerCase().startsWith('attachment')) {
    disposition = upDisp;
  } else {
    disposition = contentDisposition(path.basename(v.path));
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': disposition,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };
  const len = upHeaders.get('content-length');
  if (len) headers['Content-Length'] = len;
  return new Response(res.body, { status: 200, headers });
});
