import { db, now } from './db.js';
import './db-config.js';
import { hub } from './lib/hub.js';
import { emitBot, getBotRow, getLive } from './store.js';
import { interrupt, isBotBusy } from './agent/loop.js';
import { forgetConversationCaches } from './agent/memory.js';
import { voiceActive } from './voice.js';
import type { ConversationSummary, MessageBody } from './types.js';

export type ConvResult<T> = { ok: true; value: T } | { ok: false; status: 400 | 404 | 409; error: string };

/** Collapse whitespace, trim, and cut at 80 chars plus an ellipsis. */
function fallbackTitleOf(text: string | undefined | null): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return 'New conversation';
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
}

/** True when this generation has a question card still waiting on the user. */
function hasPendingQuestionCard(botId: string, generation: number): boolean {
  const rows = db.prepare("SELECT body FROM rows WHERE bot_id = ? AND generation = ? AND kind = 'card'").all(botId, generation) as { body: string }[];
  return rows.some((r) => {
    try { const b = JSON.parse(r.body); return b.type === 'card' && b.card === 'question' && b.status === 'pending'; } catch { return false; }
  });
}

export function listConversations(botId: string): ConversationSummary[] {
  const bot = getBotRow(botId);
  if (!bot) return [];
  const cur: number = bot.generation;

  const agg = db.prepare(`
    SELECT generation,
           SUM(kind = 'message') AS messageCount,
           MAX(created_at) AS lastActivityAt
    FROM rows WHERE bot_id = ?
    GROUP BY generation
  `).all(botId) as { generation: number; messageCount: number | null; lastActivityAt: number | null }[];

  const byGen = new Map<number, ConversationSummary>();
  for (const a of agg) {
    byGen.set(a.generation, {
      generation: a.generation,
      title: null,
      fallbackTitle: '',
      lastActivityAt: a.lastActivityAt ?? 0,
      messageCount: a.messageCount ?? 0,
      current: a.generation === cur,
    });
  }
  if (!byGen.has(cur)) byGen.set(cur, { generation: cur, title: null, fallbackTitle: '', lastActivityAt: now(), messageCount: 0, current: true });

  // Stored LLM titles, one extra query mapped by generation.
  for (const t of db.prepare('SELECT generation, title FROM conversation_titles WHERE bot_id = ?').all(botId) as { generation: number; title: string }[]) {
    const s = byGen.get(t.generation);
    if (s) s.title = t.title;
  }

  // Fallback titles: the first human-typed message, else the first message, else "New conversation".
  // One pass ordered by (generation, seq): each row is parsed at most once, and a generation stops
  // being parsed as soon as its first human message is found (a human message always wins).
  const firstHuman = new Map<number, string>();
  const firstMessage = new Map<number, string>();
  for (const m of db.prepare("SELECT generation, body FROM rows WHERE bot_id = ? AND kind = 'message' ORDER BY generation ASC, seq ASC").all(botId) as { generation: number; body: string }[]) {
    if (!byGen.has(m.generation) || firstHuman.has(m.generation)) continue;
    let b: MessageBody;
    try { b = JSON.parse(m.body) as MessageBody; } catch { continue; }
    if (!firstMessage.has(m.generation)) firstMessage.set(m.generation, fallbackTitleOf(b.text));
    if (b.role === 'user' && !b.from) firstHuman.set(m.generation, fallbackTitleOf(b.text));
  }
  for (const s of byGen.values()) s.fallbackTitle = firstHuman.get(s.generation) ?? firstMessage.get(s.generation) ?? 'New conversation';

  // Only generations with at least one message are listed; the current one is always kept.
  for (const [gen, s] of [...byGen]) if (s.messageCount === 0 && !s.current) byGen.delete(gen);

  const list = [...byGen.values()];
  list.sort((a, b) => b.lastActivityAt - a.lastActivityAt || b.generation - a.generation);
  const top = list.slice(0, 100);
  if (!top.some((s) => s.current)) top[top.length - 1] = list.find((s) => s.current)!;
  top.sort((a, b) => b.lastActivityAt - a.lastActivityAt || b.generation - a.generation);
  return top;
}

export function openConversation(botId: string, generation: number): ConvResult<{ generation: number }> {
  const b = getBotRow(botId);
  if (!b) return { ok: false, status: 404, error: 'not found' };
  if (generation === b.generation) return { ok: true, value: { generation } };
  if (!(db.prepare("SELECT 1 FROM rows WHERE bot_id = ? AND generation = ? AND kind = 'message'").get(botId, generation))) return { ok: false, status: 404, error: 'not found' };
  if (isBotBusy(botId) || getLive(botId).isRunning) return { ok: false, status: 409, error: 'Stop the bot before switching conversations.' };
  if (hasPendingQuestionCard(botId, b.generation)) return { ok: false, status: 409, error: 'Answer the open question first.' };
  if (db.prepare('SELECT 1 FROM pending_turns WHERE bot_id = ?').get(botId) || getLive(botId).awaiting != null) return { ok: false, status: 409, error: 'Answer or dismiss the pending approval first.' };
  if (voiceActive(botId)) return { ok: false, status: 409, error: 'End the voice call before switching conversations.' };

  db.transaction(() => {
    const nextSeq = ((db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM rows WHERE bot_id = ? AND generation = ?').get(botId, generation) as any).m ?? 0) + 1;
    db.prepare('UPDATE bots SET generation = ?, next_seq = ?, updated_at = ? WHERE id = ?').run(generation, nextSeq, now(), botId);
  })();

  interrupt(botId);
  forgetConversationCaches(botId);
  hub.emit(b.user_id, { type: 'switched', botId, generation });
  emitBot(botId);
  return { ok: true, value: { generation } };
}

export function deleteConversation(botId: string, generation: number): ConvResult<null> {
  const b = getBotRow(botId);
  if (!b) return { ok: false, status: 404, error: 'not found' };
  if (generation === b.generation) return { ok: false, status: 409, error: "Can't delete the open conversation." };
  const hasRows = !!db.prepare('SELECT 1 FROM rows WHERE bot_id = ? AND generation = ?').get(botId, generation);
  const hasLlm = !!db.prepare('SELECT 1 FROM llm_items WHERE bot_id = ? AND generation = ?').get(botId, generation);
  const hasArchive = !!db.prepare('SELECT 1 FROM history_archive WHERE bot_id = ? AND generation = ?').get(botId, generation);
  if (!hasRows && !hasLlm && !hasArchive) return { ok: false, status: 404, error: 'not found' };
  db.transaction(() => {
    db.prepare('DELETE FROM rows WHERE bot_id = ? AND generation = ?').run(botId, generation);
    db.prepare('DELETE FROM llm_items WHERE bot_id = ? AND generation = ?').run(botId, generation);
    db.prepare('DELETE FROM compactions WHERE bot_id = ? AND generation = ?').run(botId, generation);
    db.prepare('DELETE FROM conversation_titles WHERE bot_id = ? AND generation = ?').run(botId, generation);
    db.prepare('DELETE FROM history_archive WHERE bot_id = ? AND generation = ?').run(botId, generation);
  })();
  return { ok: true, value: null };
}
