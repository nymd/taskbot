import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';

/** /api/permissions: permission rules for self-initiated work (stub). */
export const permissionsApi = new Hono<AuthVars>();
permissionsApi.use('*', requireUser);
