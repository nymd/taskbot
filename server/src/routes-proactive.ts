import { Hono } from 'hono';
import { isPaused } from './agent/origin.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { fireCheckin, getCheckins, setCheckins } from './proactive.js';

/** /api/checkins: proactive check-in settings for the primary bot. */
export const checkinsApi = new Hono<AuthVars>();
checkinsApi.use('*', requireUser);

checkinsApi.get('/', (c) => c.json(getCheckins(c.get('user').id)));

checkinsApi.put('/', async (c) => {
  const body = await c.req.json<{ enabled?: boolean; times?: string[]; timezone?: string }>();
  try {
    return c.json(setCheckins(c.get('user').id, body));
  } catch (e: any) {
    return c.json({ error: e?.message ?? String(e) }, 400);
  }
});

/** Trigger a check-in now (for testing / "check in with me" button). */
checkinsApi.post('/now', (c) => {
  const userId = c.get('user').id;
  const result = fireCheckin(userId, 0, true);
  if (result === 'sent') return c.json({ ok: true });
  if (result === 'skipped') return c.json({ error: 'There is no main bot to check in with.' }, 409);
  return c.json(
    { error: isPaused(userId) ? "Grokbot's own work is paused." : 'Your main bot is busy or waiting for an approval. Try again shortly.' },
    409,
  );
});
