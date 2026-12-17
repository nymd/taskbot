import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import fs from 'node:fs';
import { requireUser, type AuthVars } from '../lib/auth.js';
import { sameOriginOnly } from '../lib/same-origin.js';
import { env } from '../env.js';
import { createFile, deleteFile, filePath, getFile } from './store.js';

export const filesApi = new Hono<AuthVars>();
filesApi.use('*', requireUser, sameOriginOnly);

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
  if (!deleteFile(c.get('user').id, c.req.param('id'))) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});