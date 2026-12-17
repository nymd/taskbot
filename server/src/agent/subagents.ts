import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { getLive } from '../store.js';
import { resolveByKey } from '../inbox.js';
import { hasHeld } from './held.js';

/**
 * Subagents: hidden child bots (`sand-subagent-*`).
 * A subagent is a hidden child bot: same owner and look as its parent, its own context and
 * its own computer screen, hidden from the sidebar. It receives its goal as a bot-to-bot
 * message and reports back to the parent with send_to_bot when done.
 */

export function initSubagents() {
  for (const col of ['parent_bot_id TEXT', 'hidden INTEGER NOT NULL DEFAULT 0']) {
    try { db.exec(`ALTER TABLE bots ADD COLUMN ${col}`); } catch { /* exists */ }
  }
}

export const MAX_SUBAGENTS = 4;

/** Whether the subagent has a login wait open: the user is signing in on its screen right now. */
function hasOpenLoginWait(id: string): boolean {
  return !!db.prepare("SELECT 1 FROM login_waits WHERE bot_id=? AND status='open' LIMIT 1").get(id);
}

/**
 * A subagent can be dropped to make room only when it is neither running nor waiting on
 * something the user still owes it: a paused turn (approval/CAPTCHA, live `awaiting`), an open login
 * wait, a held turn or an unfinished turn (`pending_turns`) would otherwise lose its card and never
 * report back.
 */
function isEvictable(id: string) {
  const live = getLive(id);
  if (live.isRunning || live.awaiting != null) return false;
  if (hasOpenLoginWait(id)) return false;
  if (hasHeld(id)) return false;
  return !db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(id);
}

export function createSubagent(parentId: string, goal: string, label?: string) {
  const p = db.prepare('SELECT * FROM bots WHERE id=?').get(parentId) as any;
  if (!p) throw new Error('parent not found');
  // A removed idle subagent has already reported back, so dropping it keeps the cap from sticking.
  while ((db.prepare('SELECT COUNT(*) n FROM bots WHERE parent_bot_id=? AND hidden=1').get(parentId) as any).n >= MAX_SUBAGENTS) {
    const idle = (db.prepare('SELECT id FROM bots WHERE parent_bot_id=? AND hidden=1 ORDER BY created_at, rowid').all(parentId) as any[])
      .find((s) => isEvictable(s.id));
    if (!idle) throw new Error(`This Bot already has ${MAX_SUBAGENTS} subagents running; wait for one to finish or stop one first.`);
    const removed = deleteSubagent(parentId, idle.id);
    if (!removed.ok) throw new Error(removed.error ?? `This Bot already has ${MAX_SUBAGENTS} subagents running; wait for one to finish or stop one first.`);
  }
  const id = newId('sub');
  const name = `${p.name} · ${(label || goal).replace(/\s+/g, ' ').slice(0, 32)}`;
  const instructions =
    `You are a subagent of ${p.name}, working on one delegated goal:\n${goal}\n\n` +
    `Work independently with your own tools and computer. When you finish (or get blocked), call send_to_bot with bot_name "${p.name}" and a concise result, then stop. Do not message the user directly.` +
    (p.instructions ? `\n\nYour parent's standing instructions:\n${p.instructions}` : '');
  db.prepare(
    `INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,effort,parent_bot_id,hidden,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,0,?,?,1,?,?)`,
  ).run(id, p.user_id, name, 'Subagent', `Subagent of ${p.name}`, instructions, p.avatar_shape, p.avatar_color, p.mode, p.effort, parentId, now(), now());
  return { id, name, parentName: p.name as string, userId: p.user_id as string };
}

export function listSubagents(parentId: string) {
  return (db.prepare('SELECT id, name, created_at FROM bots WHERE parent_bot_id=? AND hidden=1 ORDER BY created_at').all(parentId) as any[]).map((s) => {
    const last = db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='message' ORDER BY seq DESC LIMIT 1").get(s.id) as any;
    const live = getLive(s.id);
    return {
      id: s.id,
      name: s.name,
      running: live.isRunning,
      activity: live.activity?.kind ?? null,
      lastMessage: last ? String(JSON.parse(last.body).text ?? '').slice(0, 300) : null,
      startedAt: s.created_at,
    };
  });
}

export function deleteSubagent(parentId: string, subId: string): { ok: boolean; error?: string } {
  const s = db.prepare('SELECT user_id FROM bots WHERE id=? AND parent_bot_id=?').get(subId, parentId) as any;
  if (!s) return { ok: false, error: 'No such subagent.' };
  // A model-initiated removal must not end an open login wait: the user is still signing in on that
  // subagent's screen, and the bot would be gone before they press Done or Cancel.
  if (hasOpenLoginWait(subId)) return { ok: false, error: 'This subagent is waiting for the user to finish signing in. Stop it once they are done.' };
  // Closing the inbox items of the subagent's pending approvals: the bot row (and its approvals) is
  // deleted below, so the dismiss handler could not deny them afterwards.
  for (const ap of db.prepare("SELECT id FROM approvals WHERE bot_id=? AND status='pending'").all(subId) as any[]) {
    resolveByKey(s.user_id, `approval:${ap.id}`);
  }
  db.prepare('DELETE FROM screens WHERE bot_id=?').run(subId);
  db.prepare('DELETE FROM bots WHERE id=?').run(subId);
  return { ok: true };
}
