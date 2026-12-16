import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import './p2-schema.js';

/** /api/deliverables: stub until a later phase. */
export const deliverablesApi = new Hono<AuthVars>();
deliverablesApi.use('*', requireUser);
deliverablesApi.all('*', (c) => c.json({ error: 'not implemented' }, 501));
