import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';

export function initScanner(): void {}

/** /api/scanner: proactive scanner (stub). */
export const scannerApi = new Hono<AuthVars>();
scannerApi.use('*', requireUser);
