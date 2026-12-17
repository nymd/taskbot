import crypto from 'node:crypto';
import { db } from './db.js';

db.exec(`
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS device_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);`);

export function deviceUrl(): string | null {
  const url = process.env.GROKBOT_DEVICE_URL;
  return url && url.startsWith('https://') ? url : null;
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export function mintCode(userId: string): { code: string; expiresAt: number } {
  const code = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + 5 * 60 * 1000;
  db.prepare('DELETE FROM device_codes WHERE user_id=?').run(userId);
  db.prepare('INSERT INTO device_codes(code_hash, user_id, expires_at) VALUES(?,?,?)').run(sha256(code), userId, expiresAt);
  return { code, expiresAt };
}

export function pairDevice(code: string, name: string): { token: string } | null {
  if (!deviceUrl()) return null;
  const row = db
    .prepare('DELETE FROM device_codes WHERE code_hash=? AND expires_at>? RETURNING user_id')
    .get(sha256(code), Date.now()) as { user_id: string } | undefined;
  if (!row) return null;
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO devices(id, user_id, name, token_hash, created_at) VALUES(?,?,?,?,?)').run(
    `dev_${crypto.randomBytes(9).toString('base64url')}`,
    row.user_id,
    name,
    sha256(token),
    Date.now()
  );
  return { token };
}

export function userIdForDeviceToken(token: string): string | null {
  if (!deviceUrl()) return null;
  const row = db.prepare('SELECT user_id FROM devices WHERE token_hash=?').get(sha256(token)) as { user_id: string } | undefined;
  return row ? row.user_id : null;
}

export function listDevices(userId: string): { id: string; name: string; createdAt: number }[] {
  return db
    .prepare('SELECT id, name, created_at FROM devices WHERE user_id=? ORDER BY created_at')
    .all(userId)
    .map((r) => r as { id: string; name: string; created_at: number })
    .map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at }));
}

export function revokeDevice(userId: string, id: string): boolean {
  return db.prepare('DELETE FROM devices WHERE user_id=? AND id=?').run(userId, id).changes > 0;
}