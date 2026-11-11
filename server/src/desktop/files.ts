import { Hono } from 'hono';
import type { AuthVars } from '../lib/auth.js';

/** Sign a short-lived token granting read access to a desktop file. */
export function signFileToken(_computerId: string, _path: string, _ttlMs?: number): string {
  return '';
}

/** Verify a desktop file token; 'expired' when past its TTL, null when invalid. */
export function verifyFileToken(_token: string, _nowMs?: number): { computerId: string; path: string } | 'expired' | null {
  return null;
}

export const desktopFilesApi = new Hono<AuthVars>();
desktopFilesApi.all('*', (c) => c.json({ error: 'not implemented' }, 501));
