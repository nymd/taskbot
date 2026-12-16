import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import './p2-schema.js';

/** /api/autonomy-budget: stub until a later phase. */
export const selfBudgetApi = new Hono<AuthVars>();
selfBudgetApi.use('*', requireUser);
selfBudgetApi.all('*', (c) => c.json({ error: 'not implemented' }, 501));
