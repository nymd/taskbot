import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';

/** /api/autonomy: autonomy activity feed and approval gate (stub). */
export const autonomyApi = new Hono<AuthVars>();
autonomyApi.use('*', requireUser);
