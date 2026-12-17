import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import type { MissedRun } from './types.js';

export const missedApi = new Hono<AuthVars>();
missedApi.use('*', requireUser);

export function listPausedMissed(_userId: string): MissedRun[] { return []; }