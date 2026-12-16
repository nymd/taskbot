import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import './p2-schema.js';

/** /api/delegations: stub until a later phase. */
export const delegationsApi = new Hono<AuthVars>();
delegationsApi.use('*', requireUser);
delegationsApi.all('*', (c) => c.json({ error: 'not implemented' }, 501));
