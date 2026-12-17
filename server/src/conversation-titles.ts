import { db, now } from './db.js';
import './db-config.js';
import './agent/origin.js';
import { env } from './env.js';
import { llmClient } from './llm.js';
import { getLive } from './store.js';
import { isBotBusy } from './agent/loop.js';

/**
 * LLM-generated titles for old conversations. A periodic sweep finds conversations
 * (bot generation) with enough messages that have no title yet and asks the model for
 * a short title, oldest conversation first.
 */

const TITLE_PROMPT = 'Write a 4 to 8 word title for this conversation. Reply with the title only, no quotes or punctuation at the end.';
const BACKOFF_MS = 600_000;
const IDLE_MS = 10_000;
const MAX_PER_TICK = 1;
const CANDIDATE_LIMIT = 20;

let customGenerator: ((input: string) => Promise<string>) | null = null;
let defaultClient: ReturnType<typeof llmClient> | null = null;

function defaultGenerator(input: string): Promise<string> {
  if (!defaultClient) defaultClient = llmClient(60_000);
  return defaultClient.responses.create({
    model: env.llmModel,
    input: [
      { role: 'system', content: TITLE_PROMPT },
      { role: 'user', content: input },
    ],
    reasoning: { effort: 'low' },
    store: false,
  } as any).then((res: any) => String(res.output_text ?? ''));
}

export function setTitleGenerator(fn: ((input: string) => Promise<string>) | null): void {
  customGenerator = fn;
}

const runGenerator = (input: string): Promise<string> => (customGenerator ?? defaultGenerator)(input);

/** First non-empty line, de-quoted, de-labelled, trimmed of trailing punctuation, whitespace-collapsed, capped at 80 chars. */
export function cleanTitle(raw: string): string {
  const line = String(raw ?? '').split('\n').find((l) => l.trim() !== '') ?? '';
  let s = line.trim();
  s = s.replace(/^\s*title\s*:\s*/i, '');
  s = s.replace(/^["'“”`]+/, '').replace(/["'“”`]+$/, '');
  s = s.replace(/[.!?:;,\s]+$/, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > 80) s = s.slice(0, 80);
  s = s.replace(/[.!?:;,\s]+$/, '').trim();
  return s;
}

/** Builds the model input (first 6 non-streaming messages, each cut to 400 chars) and counts non-streaming message rows. */
function buildInput(botId: string, generation: number): { input: string; count: number } {
  const rows = db.prepare("SELECT body FROM rows WHERE bot_id=? AND generation=? AND kind='message' ORDER BY seq ASC").all(botId, generation) as any[];
  const lines: string[] = [];
  let count = 0;
  for (const r of rows) {
    let b: any;
    try { b = JSON.parse(r.body); } catch { continue; }
    if (b?.streaming) continue;
    count++;
    if (lines.length >= 6) continue;
    const text = String(b?.text ?? '');
    if (!text) continue;
    const role = b.role === 'assistant' ? 'assistant' : 'user';
    lines.push(`${role}: ${text.slice(0, 400)}`);
  }
  return { input: lines.join('\n'), count };
}

let running = false;
const backoff = new Map<string, number>();

/** One titling pass. Overlapping calls do nothing; never throws. */
export async function sweepConversationTitles(at: number = now()): Promise<void> {
  if (running) return;
  running = true;
  try {
    // The model server has a single slot for taskbot: never title while any bot is mid-turn.
    for (const { id } of db.prepare('SELECT id FROM bots').all() as { id: string }[]) {
      if (isBotBusy(id) || getLive(id).isRunning) return;
    }

    // Cheap candidate scan: only visible bots, no title yet, at least 3 message rows.
    // Streaming rows are filtered in JS for the single candidate we actually title.
    const candidates = db.prepare(`
      SELECT r.bot_id AS botId, r.generation AS generation, MAX(r.created_at) AS lastAt
      FROM rows r
      JOIN bots b ON b.id = r.bot_id AND COALESCE(b.hidden, 0) = 0 AND COALESCE(b.kind, 'agent') <> 'room'
      LEFT JOIN conversation_titles t ON t.bot_id = r.bot_id AND t.generation = r.generation
      WHERE NOT EXISTS (SELECT 1 FROM autonomy_settings s WHERE s.user_id = b.user_id AND s.paused_all = 1)
      GROUP BY r.bot_id, r.generation
      HAVING SUM(r.kind = 'message') >= 3 AND t.bot_id IS NULL
      ORDER BY lastAt ASC
      LIMIT ?
    `).all(CANDIDATE_LIMIT) as { botId: string; generation: number; lastAt: number }[];

    let titled = 0;
    let attempts = 0;
    for (const c of candidates) {
      if (titled >= MAX_PER_TICK || attempts >= MAX_PER_TICK) break;
      const key = `${c.botId}:${c.generation}`;
      const retryAt = backoff.get(key);
      if (retryAt !== undefined && at < retryAt) continue;
      const newest = (db.prepare('SELECT MAX(created_at) AS m FROM rows WHERE bot_id=?').get(c.botId) as any).m ?? 0;
      if (at - newest < IDLE_MS) continue;

      const { input, count } = buildInput(c.botId, c.generation);
      if (count < 3) continue;

      // Guard against a generation that is cleared and recreated under the same number while we wait on the model.
      const firstAt = (db.prepare('SELECT MIN(created_at) AS m FROM rows WHERE bot_id=? AND generation=?').get(c.botId, c.generation) as any).m;
      attempts++;
      let title = '';
      try {
        title = cleanTitle(await runGenerator(input));
      } catch (e: any) {
        backoff.set(key, at + BACKOFF_MS);
        console.warn(`[titles] generation failed for ${c.botId}/${c.generation}: ${e?.message ?? e}`);
        continue;
      }
      if (!title) {
        backoff.set(key, at + BACKOFF_MS);
        console.warn(`[titles] empty title for ${c.botId}/${c.generation}`);
        continue;
      }
      db.prepare(`
        INSERT OR IGNORE INTO conversation_titles(bot_id, generation, title, created_at)
        SELECT ?, ?, ?, ? WHERE (SELECT MIN(created_at) FROM rows WHERE bot_id = ? AND generation = ?) IS ?
      `).run(c.botId, c.generation, title, now(), c.botId, c.generation, firstAt);
      titled++;
    }
  } finally {
    running = false;
  }
}

export function startConversationTitles(): () => void {
  const timer = setInterval(() => { void sweepConversationTitles().catch(() => {}); }, 30_000);
  timer.unref?.();
  return () => clearInterval(timer);
}

export function kickConversationTitles(): void {
  void sweepConversationTitles().catch(() => {});
}
