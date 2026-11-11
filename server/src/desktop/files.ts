import { Hono } from 'hono';
import type { AuthVars } from '../lib/auth.js';

/** Sign a short-lived token granting read access to a desktop file. */
export function signFileToken(_computerId: string, _path: string): string {
  return '';
}

/** Verify a desktop file token; null when invalid/expired. */
export function verifyFileToken(_token: string): { computerId: string; path: string } | null {
  return null;
}

export const desktopFilesApi = new Hono<AuthVars>();
desktopFilesApi.all('*', (c) => c.json({ error: 'not implemented' }, 501));
