import { db } from './db.js';
import './p2-schema.js';

/** Whether the user currently has an open login wait (a bot waiting for them to sign in somewhere). */
export function openLoginWait(userId: string): boolean {
  const r = db.prepare("SELECT 1 FROM login_waits WHERE user_id=? AND status='open' LIMIT 1").get(userId);
  return !!r;
}
