import { Hono } from 'hono';
import type { AuthVars } from './lib/auth.js';

/**
 * Meeting HTTP surface. Wired into index.ts in task 7:
 * meetingsIngestApi mounts at /api/meetings-ingest (bearer token), meetingsApi at /api (session).
 */
export const meetingsIngestApi = new Hono();

export const meetingsApi = new Hono<AuthVars>();
