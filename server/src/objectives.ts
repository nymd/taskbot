import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';

export function initObjectives(): void {}

/** /api/objectives: persistent objectives (stub). */
export const objectivesApi = new Hono<AuthVars>();
objectivesApi.use('*', requireUser);
