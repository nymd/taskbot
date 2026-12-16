import './p1-schema.js';
import { db } from './db.js';

/** Claim a slot key for a user. True only if the row was inserted. */
export function claimSlot(userId: string, key: string, at: number): boolean {
  const r = db.prepare('INSERT OR IGNORE INTO p1_slots (user_id, slot_key, created_at) VALUES (?, ?, ?)').run(userId, key, at);
  return r.changes > 0;
}

/** Release a slot key for a user. */
export function releaseSlot(userId: string, key: string): void {
  db.prepare('DELETE FROM p1_slots WHERE user_id=? AND slot_key=?').run(userId, key);
}

/** Count slot claims whose key starts with prefix (literal) at or after since. */
export function claimsSince(userId: string, prefix: string, since: number): number {
  const r = db.prepare('SELECT count(*) AS n FROM p1_slots WHERE user_id=? AND substr(slot_key, 1, length(?))=? AND created_at>=?').get(userId, prefix, prefix, since) as { n: number };
  return r.n;
}