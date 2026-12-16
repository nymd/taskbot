import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';

export async function notifyUser(_userId: string): Promise<void> {}

/** /api/push: web push notifications (stub). */
export const pushApi = new Hono<AuthVars>();
pushApi.use('*', requireUser);
