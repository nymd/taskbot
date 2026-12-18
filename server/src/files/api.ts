import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import fs from 'node:fs';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { sameOriginOnly } from '../lib/same-origin.js';
import { env } from '../env.js';
import { db } from '../db.js';
import { createFile, deleteFile, filePath, getFile } from './store.js';
import { importLibrary } from './import.js';
import { cancelExtraction, enqueueExtraction, isExtracting } from './jobs.js';
import { isFullyPaused } from '../agent/origin.js';
import { openLoginWait } from '../login-waits.js';

export const filesApi = new Hono<AuthVars>();
filesApi.use('*', requireUser, sameOriginOnly);

/** One import per user at a time, so a slow import cannot stack up behind a second request. */
const importing = new Set<string>();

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

filesApi.post('/', (c, next) => {
  const limit = env.fileMaxMb * 1024 * 1024;
  return bodyLimit({
    // Extra 64 KiB for the multipart envelope around the file itself.
    maxSize: limit + 65536,
    onError: (c) => c.json({ error: 'file too large' }, 413),
  })(c, next);
}, async (c) => {
  const limit = env.fileMaxMb * 1024 * 1024;
  let body: Record<string, unknown>;
  try {
    body = (await c.req.parseBody()) as Record<string, unknown>;
  } catch {
    return c.json({ error: 'invalid upload' }, 400);
  }
  const f = body.file;
  if (!(f instanceof File) || f.size === 0) return c.json({ error: 'missing file' }, 400);
  if (f.size > limit) return c.json({ error: 'file too large' }, 413);
  const bytes = Buffer.from(await f.arrayBuffer());
  const file = createFile({ userId: c.get('user').id, name: f.name || 'file', mime: f.type || 'application/octet-stream', bytes, kind: 'upload' });
  enqueueExtraction(file.id);
  return c.json({ file });
});

filesApi.get('/:id', (c) => {
  const file = getFile(c.get('user').id, c.req.param('id'));
  if (!file) return c.json({ error: 'not found' }, 404);
  return c.json({ file });
});

filesApi.get('/:id/content', (c) => {
  const file = getFile(c.get('user').id, c.req.param('id'));
  if (!file) return c.json({ error: 'not found' }, 404);
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(filePath(file.id));
  } catch {
    return c.json({ error: 'not found' }, 404);
  }
  return new Response(new Uint8Array(bytes), {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': contentDisposition(file.name),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
});

filesApi.delete('/:id', (c) => {
  const id = c.req.param('id');
  // Only after the ownership check passed can another user's job be cancelled.
  if (!deleteFile(c.get('user').id, id)) return c.json({ error: 'not found' }, 404);
  cancelExtraction(id);
  return c.json({ ok: true });
});

/** Claims the file for one more read. The old parts stay readable until the new result replaces
 *  them; a paused user, a running job and a file already processing all answer 409. */
filesApi.post('/:id/reread', (c) => {
  const user = c.get('user');
  const id = c.req.param('id');
  const file = getFile(user.id, id);
  if (!file) return c.json({ error: 'not found' }, 404);
  if (isFullyPaused(user.id)) return c.json({ error: 'The bot is paused.' }, 409);
  if (isExtracting(id) || file.status === 'processing') return c.json({ error: 'This file is already being read.' }, 409);
  const claimed = db
    .prepare("UPDATE files SET status='processing', attempts=0 WHERE id=? AND user_id=? AND status<>'processing'")
    .run(id, user.id);
  if (!claimed.changes) return c.json({ error: 'This file is already being read.' }, 409);
  enqueueExtraction(id);
  return c.json({ file: getFile(user.id, id) });
});

/** Copy the files of one Bot's library directory on its computer into the Library. The computer is
 *  never woken: a box that is not running, a paused user, an open sign-in wait and a second import
 *  for this user all answer 409. */
filesApi.post('/import-library', bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: 'request too large' }, 413) }), async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const botId = typeof body?.botId === 'string' ? body.botId : '';
  const bot = db.prepare('SELECT id FROM bots WHERE id=? AND user_id=?').get(botId, user.id) as any;
  if (!bot) return c.json({ error: 'not found' }, 404);
  if (isFullyPaused(user.id)) return c.json({ error: 'The bot is paused.' }, 409);
  if (openLoginWait(user.id)) return c.json({ error: 'The user is signing in on the computer.' }, 409);
  if (importing.has(user.id)) return c.json({ error: 'An import is already running.' }, 409);
  const comp = db.prepare('SELECT computer_id,status FROM computers WHERE user_id=?').get(user.id) as any;
  const computerId = comp?.status === 'running' ? comp.computer_id : null;
  if (!computerId) return c.json({ error: 'The computer is not running.' }, 409);
  const scr = db.prepare('SELECT screen_id FROM screens WHERE bot_id=?').get(botId) as any;
  importing.add(user.id);
  try {
    const result = await importLibrary(user.id, botId, { computerId, screenId: scr?.screen_id });
    return c.json(result);
  } catch {
    return c.json({ error: 'the import could not be run' }, 502);
  } finally {
    importing.delete(user.id);
  }
});