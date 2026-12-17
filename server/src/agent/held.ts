import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import type { Trigger } from './loop.js';

/**
 * Held turns: triggers a pause, a parked approval or a Stop kept from running. The table only
 * holds the trigger as JSON; running one is the caller's job (claim, then enqueue).
 */

export type HoldReason = 'paused' | 'approval' | 'interrupted';

export interface HeldRow {
  id: string;
  userId: string;
  botId: string;
  trigger: Trigger;
  reason: HoldReason;
  heldAt: number;
}

db.exec(`CREATE TABLE IF NOT EXISTS held_turns (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL, payload TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('paused','approval','interrupted')),
  held_at INTEGER NOT NULL
)`);

const toRow = (r: any): HeldRow => ({
  id: r.id,
  userId: r.user_id,
  botId: r.bot_id,
  trigger: JSON.parse(r.payload) as Trigger,
  reason: r.reason,
  heldAt: r.held_at,
});

/** Delete the held rows of a bot whose generation no longer matches (conversation cleared or switched). */
function pruneStaleGenerations(botId: string): void {
  const gen = (db.prepare('SELECT generation FROM bots WHERE id=?').get(botId) as any)?.generation ?? null;
  db.prepare('DELETE FROM held_turns WHERE bot_id=? AND generation IS NOT ?').run(botId, gen);
}

/** Hold a trigger for a bot and return its id. The trigger is stored as JSON, in the bot's current generation. */
export function addHold(userId: string, botId: string, trigger: Trigger, reason: HoldReason): string {
  const id = newId('held');
  const gen = (db.prepare('SELECT generation FROM bots WHERE id=?').get(botId) as any)?.generation ?? 0;
  db.prepare('INSERT INTO held_turns(id,user_id,bot_id,generation,payload,reason,held_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, userId, botId, gen, JSON.stringify(trigger), reason, now());
  return id;
}

/** Every held trigger of a user, in hold order. */
export function readHeld(userId: string): HeldRow[] {
  const bots = db.prepare('SELECT id FROM bots WHERE user_id=?').all(userId) as { id: string }[];
  for (const b of bots) pruneStaleGenerations(b.id);
  return (db.prepare('SELECT * FROM held_turns WHERE user_id=? ORDER BY held_at, rowid').all(userId) as any[]).map(toRow);
}

/** Every held trigger of one bot, in hold order. */
export function readHeldForBot(botId: string): HeldRow[] {
  pruneStaleGenerations(botId);
  return (db.prepare('SELECT * FROM held_turns WHERE bot_id=? ORDER BY held_at, rowid').all(botId) as any[]).map(toRow);
}

/** Delete one held row and return it; null when it is already gone. */
export function claimHeld(id: string): HeldRow | null {
  const head = db.prepare('SELECT bot_id FROM held_turns WHERE id=?').get(id) as any;
  if (!head) return null;
  pruneStaleGenerations(head.bot_id);
  const r = db.prepare('SELECT * FROM held_turns WHERE id=?').get(id) as any;
  if (!r) return null;
  db.prepare('DELETE FROM held_turns WHERE id=?').run(id);
  return toRow(r);
}

/** Turns held behind a parked approval are no longer about an approval once it is decided: relabel them `paused`. */
export function relabelApprovalHolds(botId: string): void {
  db.prepare("UPDATE held_turns SET reason='paused' WHERE bot_id=? AND reason='approval'").run(botId);
}

/** Drop every held trigger of a bot (a cleared or deleted conversation takes its holds with it). */
export function deleteHeld(botId: string): void {
  db.prepare('DELETE FROM held_turns WHERE bot_id=?').run(botId);
}

/** True when the bot has at least one held trigger. */
export function hasHeld(botId: string): boolean {
  pruneStaleGenerations(botId);
  return !!db.prepare('SELECT 1 FROM held_turns WHERE bot_id=? LIMIT 1').get(botId);
}

/** True when the bot is holding a `resume` trigger: its parked batch must survive restart recovery. */
export function hasHeldResume(botId: string): boolean {
  return readHeldForBot(botId).some((h) => h.trigger.type === 'resume');
}