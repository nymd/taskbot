import { db, now } from '../db.js';
import '../db-config.js';
import { env } from '../env.js';
import { llmClient } from '../llm.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { getBotRow, getLive, scrubSelfItem } from '../store.js';
import { compactionMethod, buildStructuredRequest, parseLlmJson } from './llm-compat.js';
import { archiveItems } from './history-archive.js';
import { isContextOverflow } from './context-window.js';
import { isFullyPaused } from './origin.js';

/**
 * Memory over time:
 *  (a) compaction of a bot's stored Responses API history (llm_items) when it gets large,
 *  (b) consolidation of durable facts into `memories` after a conversation goes idle,
 *  (c) a bounded, relevance-ranked memory section for the system prompt.
 */

const llm = llmClient(300_000);

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

export const memoryConfig = {
  /** Compact when the history estimate passes this many characters (~4 chars/token). TASKBOT_COMPACT_TOKENS overrides. */
  compactChars: process.env.TASKBOT_COMPACT_TOKENS ? num(process.env.TASKBOT_COMPACT_TOKENS, 75_000) * 4 : num(process.env.TASKBOT_COMPACT_CHARS, 300_000),
  /** User turns kept verbatim after a compaction. */
  keepTurns: num(process.env.TASKBOT_COMPACT_KEEP_TURNS, 4),
  /** Minutes without a message before consolidation runs. */
  consolidateIdleMin: num(process.env.TASKBOT_CONSOLIDATE_IDLE_MIN, 10),
  consolidateSweepSec: num(process.env.TASKBOT_CONSOLIDATE_SWEEP_SEC, 60),
  /** 'auto' tries xAI /responses/compact then falls back to a summary; 'summary' skips xAI compaction. */
  compactMethod: process.env.TASKBOT_COMPACT_METHOD === 'summary' ? 'summary' : 'auto',
  /** Character budget for the memory section of the system prompt. */
  promptMemoryChars: num(process.env.TASKBOT_PROMPT_MEMORY_CHARS, 4000),
};

// ---------------------------------------------------------------------------
// (a) compaction
// ---------------------------------------------------------------------------

/** Screenshots count as a fixed cost (~1.5k tokens), not their base64 length. Only the last 3 are sent inline. */
const IMAGE_CHARS = 6000;
const KEEP_IMAGES = 3;

function imageCount(it: any): number {
  const content = it?.type === 'function_call_output' ? it.output : it?.role === 'user' ? it.content : null;
  return Array.isArray(content) ? content.filter((c: any) => c?.type === 'input_image').length : 0;
}

/**
 * xAI compaction items hold a large encrypted blob that is much cheaper than its length.
 * Measured on a real bot: a 1.61M-char blob cost ~18k input tokens (~72k chars), so ~22:1.
 */
const COMPACTION_BLOB_RATIO = 22;

/** Character estimate of what the model would actually be sent for these items (~4 chars per token). */
export function estimateChars(items: any[]): number {
  let images = 0;
  let total = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it?.type === 'compaction') { total += Math.ceil(String(it.encrypted_content ?? '').length / COMPACTION_BLOB_RATIO); continue; }
    const n = imageCount(it);
    total += JSON.stringify(it, (k, v) => (k === 'image_url' && typeof v === 'string' ? '' : v)).length;
    for (let j = 0; j < n; j++) total += images++ < KEEP_IMAGES ? IMAGE_CHARS : 30;
  }
  return total;
}

/** Real input size from the last model call: `items` history items cost `inputTokens` (system prompt included). */
const usage = new Map<string, { generation: number; items: number; inputTokens: number }>();
/** History length right after the last compaction, to require real growth before compacting again. */
const lastCompaction = new Map<string, { generation: number; items: number }>();
/** System prompt + tools overhead (chars) implied by the last measured usage, so the estimate includes them. */
const overhead = new Map<string, number>();

export function forgetConversationCaches(botId: string): void { usage.delete(botId); lastCompaction.delete(botId); overhead.delete(botId); }

export function noteUsage(botId: string, inputTokens: number, items: number) {
  const bot = getBotRow(botId);
  if (bot) usage.set(botId, { generation: bot.generation, items, inputTokens });
}

/** Best estimate (in chars) of the history's size: last measured usage plus an estimate for items added since. */
export function historySize(botId: string, items: any[]): number {
  const bot = getBotRow(botId);
  const u = usage.get(botId);
  if (u && bot && u.generation === bot.generation && u.items <= items.length) {
    // Refreshed whenever a valid measurement is read; a changed system prompt or tool set shows up at the next measurement.
    overhead.set(botId, Math.max(0, u.inputTokens * 4 - estimateChars(items.slice(0, u.items))));
    return u.inputTokens * 4 + estimateChars(items.slice(u.items));
  }
  return estimateChars(items) + (overhead.get(botId) ?? 0);
}

const isUserMsg = (it: any) => it?.role === 'user' && it?.type !== 'function_call_output';

/**
 * Indices where history can be cut without separating a function_call from its output.
 * `turns` are the starts of user turns; `any` also includes the start of each model response mid-turn.
 */
function boundaries(items: any[]): { turns: number[]; any: number[] } {
  const open = new Set<string>();
  const turns: number[] = [];
  const any: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (i > 0 && open.size === 0) {
      if (isUserMsg(it)) turns.push(i);
      if (it?.type !== 'function_call_output' && items[i - 1]?.type !== 'reasoning' && items[i - 1]?.type !== 'compaction') any.push(i);
    }
    if (it?.type === 'function_call') open.add(it.call_id);
    if (it?.type === 'function_call_output') open.delete(it.call_id);
  }
  return { turns, any };
}

/** Pick where to cut: keep the last `keepTurns` user turns, fewer if they alone are too big. */
export function pickSplit(items: any[], limit: number, keepTurns: number): number {
  const keepBudget = Math.floor(limit * 0.35);
  const tail = (i: number) => estimateChars(items.slice(i));
  const { turns, any } = boundaries(items);
  let split = turns.length ? turns[Math.max(0, turns.length - keepTurns)] : -1;
  if (split > 0) {
    let k = turns.indexOf(split);
    while (k < turns.length - 1 && tail(split) > keepBudget) split = turns[++k];
  }
  // One giant turn (e.g. a long computer-use run): cut mid-turn at a response boundary.
  if (split <= 0 || tail(split) > keepBudget) {
    const fit = any.find((i) => i > Math.max(split, 0) && tail(i) <= keepBudget);
    if (fit) {
      split = fit;
    } else {
      // No boundary leaves a tail that fits: keep only the newest model response and its tool
      // outputs (compact everything before it) so a step larger than the tail budget can still cut.
      const after = any.filter((i) => i > Math.max(split, 0));
      if (after.length) split = after[after.length - 1];
    }
  }
  return split;
}

const SUMMARY_PROMPT = `You compress a long-running AI assistant conversation so it can continue with less context.
Write a dense summary for the assistant itself (not for the user). Keep:
- who the user is, their goals, preferences and standing instructions
- decisions made, facts learned, names, numbers, URLs, file paths, IDs and account details (never passwords or secrets)
- what was done with which tools and the outcomes, including failures and what not to retry
- open tasks, promises made, and anything the assistant is waiting on
Drop pleasantries and step-by-step narration. Use short bullet points grouped under a few headings. Stay under 1,500 words.`;

function textOf(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c: any) => (c?.type === 'input_image' ? '[screenshot]' : c?.text ?? c?.refusal ?? '')).filter(Boolean).join(' ');
  return '';
}

/** Plain-text rendering of history for the fallback summarizer. */
export function renderTranscript(items: any[], maxChars = 200_000): string {
  const lines: string[] = [];
  for (const it of items) {
    if (it?.type === 'reasoning' || it?.type === 'compaction') continue;
    if (it?.type === 'function_call') lines.push(`[tool call] ${it.name}(${String(it.arguments ?? '').slice(0, 400)})`);
    else if (it?.type === 'function_call_output') lines.push(`[tool result] ${textOf(it.output).slice(0, 600)}`);
    else if (it?.type === 'message' || it?.role === 'assistant') lines.push(`Assistant: ${textOf(it.content)}`);
    else if (it?.role === 'user') lines.push(`User: ${textOf(it.content)}`);
    else if (it?.type === 'web_search_call' || it?.type === 'x_search_call') lines.push(`[${it.type}]`);
  }
  let out = lines.join('\n');
  if (out.length > maxChars) {
    const head = Math.floor(maxChars * 0.25);
    out = `${out.slice(0, head)}\n[…middle cut…]\n${out.slice(-(maxChars - head))}`;
  }
  return out;
}

async function compactWithXai(old: any[]): Promise<any[]> {
  const res: any = await llm.post('/responses/compact', { body: { model: env.llmModel, input: old } });
  const out = (res?.output ?? []) as any[];
  if (!out.length || !out.some((o) => o?.type === 'compaction' || o?.encrypted_content || o?.role)) throw new Error('compact returned no items');
  return out;
}

/** Test hook: replaces the model call that produces the summary text. */
export type SummaryLlmForTests = (transcript: string) => Promise<string>;
let summaryLlmForTests: SummaryLlmForTests | null = null;
export function setSummaryLlmForTests(fn: SummaryLlmForTests | null): void {
  summaryLlmForTests = fn;
}

async function summaryText(transcript: string): Promise<string> {
  if (summaryLlmForTests) return summaryLlmForTests(transcript);
  const res: any = await llm.responses.create({
    model: env.llmModel,
    input: [{ role: 'system', content: SUMMARY_PROMPT }, { role: 'user', content: transcript }],
    store: false,
    reasoning: { effort: 'low' },
  } as any);
  return String(res.output_text ?? '');
}

async function compactWithSummary(old: any[], transcriptChars = 200_000): Promise<any[]> {
  const render = (chars: number) => renderTranscript(old, chars);
  let text: string;
  try {
    text = (await summaryText(render(transcriptChars))).trim();
  } catch (e: any) {
    if (!isContextOverflow(e)) throw e;
    // The transcript itself was too big: retry once with half the budget.
    text = (await summaryText(render(Math.floor(transcriptChars / 2)))).trim();
  }
  if (!text) throw new Error('summary was empty');
  // Earlier xAI compaction items can't be read back as text, so carry them over unchanged.
  const carried = old.filter((it) => it?.type === 'compaction');
  return [...carried, { role: 'user', content: `[Automatic summary of the earlier conversation, made to save space. Treat it as your own notes. Full detail is kept: use search_history to find it.]\n${text}` }];
}

const compactCooldown = new Map<string, number>();

/** Note written into the live context when a forced compaction can't make a summary. */
export const DROPPED_NOTE = '[Earlier part of this conversation was removed to save space; no summary could be made. Full detail is kept: use search_history to find it.]';

/** Test hook: replaces the call that produces the compaction output (`replaced`). */
export type CompactorForTests = (old: any[]) => Promise<any[]>;
let compactorForTests: CompactorForTests | null = null;
export function setCompactorForTests(fn: CompactorForTests | null): void {
  compactorForTests = fn;
}

/**
 * Compact a bot's history if it is over budget. Must run inside the bot's serial queue
 * (it is called from the agent loop before each model call), so it never races a turn.
 * Returns the history to send.
 */
export async function maybeCompact(botId: string, items: any[], opts: { force?: boolean; limit?: number; transcriptChars?: number } = {}): Promise<any[]> {
  const owner = getBotRow(botId);
  if (owner && isFullyPaused(owner.user_id)) return items;
  const limit = opts.limit ?? memoryConfig.compactChars;
  const transcriptChars = opts.transcriptChars ?? 200_000;
  const before = historySize(botId, items);
  if (!opts.force && before <= limit) return items;
  if (!opts.force && (compactCooldown.get(botId) ?? 0) > now()) return items;
  if (db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId)) return items; // unpaired calls; wait
  // Don't compact again until a meaningful amount was added since the last compaction (prevents loops
  // if the compacted form itself stays over budget).
  const prev = lastCompaction.get(botId);
  const gen = getBotRow(botId)?.generation;
  if (!opts.force && prev && prev.generation === gen && prev.items <= items.length && estimateChars(items.slice(prev.items)) < limit * 0.25) return items;

  const split = pickSplit(items, limit, memoryConfig.keepTurns);
  if (split <= 0) return items;
  const oldSlice = items.slice(0, split);
  const keep = items.slice(split);
  // Compaction works on the scrubbed form: what self work read is summarised or dropped without its
  // raw content, and the archive only ever holds the scrubbed form (search_history must not leak it).
  const old = oldSlice.map(scrubSelfItem).filter((it) => it !== null);
  if (!opts.force && estimateChars(old) < limit * 0.15) return items; // not worth it

  const bot = getBotRow(botId);
  const t0 = Date.now();
  let method = 'xai-compact';
  let replaced: any[];
  if (compactorForTests) {
    method = 'summary';
    replaced = await compactorForTests(old);
  } else if (compactionMethod({ isXai: env.llmIsXai, configured: memoryConfig.compactMethod }) === 'summary') {
    method = 'summary';
    try {
      replaced = await compactWithSummary(old, transcriptChars);
    } catch (e2: any) {
      if (opts.force) {
        method = 'drop';
        replaced = [...old.filter((it) => it?.type === 'compaction'), { role: 'user', content: DROPPED_NOTE }];
      } else {
        console.error(`[memory] summary fallback failed for ${botId}: ${e2?.message ?? e2}`);
        compactCooldown.set(botId, now() + 10 * 60_000);
        return items;
      }
    }
  } else {
    try {
      replaced = await compactWithXai(old);
    } catch (e: any) {
      console.warn(`[memory] compact via /responses/compact failed for ${botId}: ${e?.message ?? e}; falling back to a summary`);
      method = 'summary';
      try {
        replaced = await compactWithSummary(old, transcriptChars);
      } catch (e2: any) {
        if (opts.force) {
          method = 'drop';
          replaced = [...old.filter((it) => it?.type === 'compaction'), { role: 'user', content: DROPPED_NOTE }];
        } else {
          console.error(`[memory] summary fallback failed for ${botId}: ${e2?.message ?? e2}`);
          compactCooldown.set(botId, now() + 10 * 60_000);
          return items;
        }
      }
    }
  }

  const next = [...replaced, ...keep];
  if (estimateChars(next) >= estimateChars(items)) {
    if (!opts.force) compactCooldown.set(botId, now() + 10 * 60_000); // don't pay for a summary again every call
    return items; // no size gain
  }
  let archived = 0;
  const ok = db.transaction(() => {
    // Guard: history must be exactly what we compacted (nothing appended meanwhile).
    const cur = db.prepare('SELECT COUNT(*) n FROM llm_items WHERE bot_id=? AND generation=?').get(botId, bot.generation) as any;
    if (cur.n !== items.length) return false;
    const times = (db.prepare('SELECT created_at FROM llm_items WHERE bot_id=? AND generation=? ORDER BY idx').all(botId, bot.generation) as any[]).map((r) => r.created_at ?? null);
    // Archive the scrubbed form, aligned with the original rows' timestamps; items that scrub to
    // nothing (reasoning) are not archived (the archive drops them anyway).
    archived = archiveItems(botId, bot.generation, oldSlice.flatMap((item, i) => {
      const scrubbed = scrubSelfItem(item);
      return scrubbed === null ? [] : [{ item: scrubbed, createdAt: times[i] ?? null }];
    }));
    db.prepare('DELETE FROM llm_items WHERE bot_id=? AND generation=?').run(botId, bot.generation);
    const ins = db.prepare('INSERT INTO llm_items(bot_id,generation,idx,item,created_at) VALUES (?,?,?,?,?)');
    next.forEach((it, i) => ins.run(botId, bot.generation, i, JSON.stringify(it), i < replaced.length ? now() : times[split + (i - replaced.length)] ?? null));
    db.prepare('INSERT INTO compactions(bot_id,generation,method,items_before,items_after,chars_before,chars_after,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(botId, bot.generation, method, items.length, next.length, before, estimateChars(next), now());
    return true;
  })();
  if (!ok) return items;
  usage.delete(botId); // indices changed; the next model call measures the compacted history
  lastCompaction.set(botId, { generation: bot.generation, items: next.length });
  console.log(`[memory] compacted ${bot.name} (${botId}) via ${method}: ${items.length} items/${before} chars -> ${next.length} items/${estimateChars(next)} chars, kept ${keep.length} recent, archived ${archived}, ${Date.now() - t0}ms`);
  return next;
}

// ---------------------------------------------------------------------------
// (b) consolidation
// ---------------------------------------------------------------------------

const STOP = new Set('a an the and or but of to in on at for with from by is are was were be been it its this that these those i me my you your user users they them their we our he she his her as about into than then so if not no do does did have has had will would can could should just also very really more most some any all prefers likes wants'.split(' '));

export function words(s: string): Set<string> {
  return new Set(s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w)));
}

export function similar(a: string, b: string): boolean {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return a.trim().toLowerCase() === b.trim().toLowerCase();
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter) >= 0.7 || (inter / Math.min(A.size, B.size) >= 0.9 && Math.min(A.size, B.size) >= 3);
}

const CONSOLIDATE_PROMPT = `You maintain the long-term memory of an AI assistant ("Bot") that works for one user.
Read the recent conversation and extract only durable facts worth remembering for weeks:
- facts about the user (role, company, team, location, time zone, important people, accounts and tools they use)
- preferences and standing instructions (tone, formats, schedules, what to always or never do)
- lasting facts about ongoing projects
Skip: one-off requests, small talk, temporary states, anything the Bot said about itself, passwords or secrets, and anything already covered by EXISTING MEMORIES (even if worded differently).
Write each memory as one short standalone sentence in the third person (e.g. "Prefers bullet-point summaries."), under 200 characters. Return at most 8. Return an empty list when nothing qualifies.`;

const SCHEMA = {
  type: 'object',
  properties: { memories: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } } },
  required: ['memories'],
  additionalProperties: false,
};

export type ConsolidateLlm = (system: string, user: string, schemaName: string, schema: object) => Promise<string>;

let consolidateLlmForTests: ConsolidateLlm | null = null;
export function setConsolidateLlmForTests(fn: ConsolidateLlm | null): void {
  consolidateLlmForTests = fn;
}

const defaultConsolidateLlm: ConsolidateLlm = async (system, user, schemaName, schema) => {
  const { api, body } = buildStructuredRequest(env.llmIsXai, env.llmModel, system, user, schemaName, schema);
  if (api === 'responses') {
    const res: any = await llm.responses.create(body as any);
    return String(res.output_text ?? '');
  }
  const res: any = await llm.chat.completions.create(body as any);
  return String(res.choices?.[0]?.message?.content ?? '');
};

export interface ConsolidateResult { added: string[]; skipped: number; considered: number }

/** Extract durable facts from messages newer than the bot's last consolidation. */
export async function consolidateBot(botId: string, opts: { upTo?: number } = {}): Promise<ConsolidateResult> {
  const bot = getBotRow(botId);
  if (!bot) return { added: [], skipped: 0, considered: 0 };
  // A full pause leaves memory_jobs untouched so the messages are consolidated after resume.
  if (isFullyPaused(bot.user_id)) return { added: [], skipped: 0, considered: 0 };
  const job = db.prepare('SELECT last_consolidated_at FROM memory_jobs WHERE bot_id=?').get(botId) as any;
  const since = job?.last_consolidated_at ?? 0;
  const upTo = opts.upTo ?? now();
  const rows = (db.prepare("SELECT body, created_at FROM rows WHERE bot_id=? AND kind='message' AND created_at>? AND created_at<=? ORDER BY created_at DESC LIMIT 60").all(botId, since, upTo) as any[]).reverse();
  const mark = (result: unknown, at: number) =>
    db.prepare('INSERT INTO memory_jobs(bot_id,last_consolidated_at,last_result) VALUES (?,?,?) ON CONFLICT(bot_id) DO UPDATE SET last_consolidated_at=excluded.last_consolidated_at, last_result=excluded.last_result')
      .run(botId, at, JSON.stringify(result));
  const lastAt = rows.length ? rows[rows.length - 1].created_at : upTo;

  const msgs = rows.map((r) => JSON.parse(r.body)).filter((b) => b?.type === 'message' && b.text && !b.streaming && b.origin !== 'self');
  if (!msgs.some((m) => m.role === 'user' && !m.from)) {
    mark({ added: 0, at: now(), note: 'no user messages' }, lastAt);
    return { added: [], skipped: 0, considered: msgs.length };
  }
  let transcript = msgs
    .map((m) => (m.role === 'user' ? (m.from ? `${m.from.kind === 'bot' ? `Bot ${m.from.name}` : `Routine ${m.from.name}`}: ` : 'User: ') : `${bot.name} (Bot): `) + String(m.text).slice(0, 2000))
    .join('\n');
  if (transcript.length > 24_000) transcript = transcript.slice(-24_000);

  const existing = (db.prepare('SELECT text FROM memories WHERE bot_id=? ORDER BY created_at DESC LIMIT 200').all(botId) as any[]).map((m) => m.text as string);
  const user = `EXISTING MEMORIES:\n${existing.length ? existing.map((t) => `- ${t}`).join('\n') : '(none)'}\n\nRECENT CONVERSATION:\n${transcript}`;
  const text = await (consolidateLlmForTests ?? defaultConsolidateLlm)(CONSOLIDATE_PROMPT, user, 'memories', SCHEMA);
  let proposed: string[] | null = null;
  try {
    const parsed: any = parseLlmJson(text);
    if (Array.isArray(parsed?.memories)) proposed = parsed.memories.map((m: any) => String(m.text ?? '').trim()).filter(Boolean);
  } catch { /* bad json → handled below */ }
  if (proposed === null) {
    console.warn(`[memory] consolidation for ${bot.name} (${botId}) returned no usable JSON: ${text.slice(0, 200)}`);
    mark({ added: 0, skipped: 0, at: now(), error: 'bad json' }, lastAt);
    return { added: [], skipped: 0, considered: msgs.length };
  }

  const added: string[] = [];
  let skipped = 0;
  const ins = db.prepare("INSERT INTO memories(id,bot_id,text,created_at,source) VALUES (?,?,?,?,'learned')");
  for (const text of proposed.slice(0, 8)) {
    const t = text.slice(0, 300);
    if ([...existing, ...added].some((e) => similar(e, t))) { skipped++; continue; }
    ins.run(newId('mem'), botId, t, now());
    added.push(t);
  }
  mark({ added: added.length, skipped, at: now() }, lastAt);
  if (added.length) {
    console.log(`[memory] consolidated ${bot.name} (${botId}): +${added.length} (skipped ${skipped} duplicates)`);
    hub.emit(bot.user_id, { type: 'memories', botId });
  }
  return { added, skipped, considered: msgs.length };
}

const consolidating = new Set<string>();

/** Bots whose newest message is older than the idle window and newer than their last consolidation. */
export function botsDueForConsolidation(idleMs: number, at = now()): { botId: string; lastAt: number }[] {
  const rows = db.prepare(`
    SELECT r.bot_id, MAX(r.created_at) AS last_at, COALESCE(j.last_consolidated_at, 0) AS done_at
    FROM rows r LEFT JOIN memory_jobs j ON j.bot_id = r.bot_id
    WHERE r.kind = 'message'
    GROUP BY r.bot_id
  `).all() as any[];
  return rows.filter((r) => r.last_at > r.done_at && at - r.last_at >= idleMs).map((r) => ({ botId: r.bot_id, lastAt: r.last_at }));
}

export function startMemoryConsolidation() {
  const idleMs = memoryConfig.consolidateIdleMin * 60_000;
  const sweep = async () => {
    for (const { botId, lastAt } of botsDueForConsolidation(idleMs)) {
      if (consolidating.has(botId) || getLive(botId).isRunning) continue;
      if (db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(botId)) continue;
      consolidating.add(botId);
      try { await consolidateBot(botId, { upTo: lastAt }); }
      catch (e: any) { console.warn(`[memory] consolidation failed for ${botId}: ${e?.message ?? e}`); }
      finally { consolidating.delete(botId); }
    }
  };
  const timer = setInterval(() => { sweep().catch(() => {}); }, memoryConfig.consolidateSweepSec * 1000);
  timer.unref?.();
  console.log(`[memory] consolidation after ${memoryConfig.consolidateIdleMin} min idle; compaction over ${memoryConfig.compactChars} chars`);
  return () => clearInterval(timer);
}

// ---------------------------------------------------------------------------
// (c) bounded memory section for the system prompt
// ---------------------------------------------------------------------------

/** Most relevant (keyword overlap with recent user messages) and most recent memories, within a character budget. */
export function memoriesForPrompt(botId: string, budget = memoryConfig.promptMemoryChars): { lines: string[]; omitted: number } {
  const all = db.prepare('SELECT text, created_at FROM memories WHERE bot_id=? ORDER BY created_at DESC LIMIT 500').all(botId) as any[];
  if (!all.length) return { lines: [], omitted: 0 };
  const bot = getBotRow(botId);
  const recent = (db.prepare("SELECT body FROM rows WHERE bot_id=? AND generation=? AND kind='message' ORDER BY seq DESC LIMIT 60").all(botId, bot.generation) as any[])
    .map((r) => JSON.parse(r.body))
    .filter((b) => b.role === 'user' && b.from?.kind !== 'bot')
    .slice(0, 3)
    .map((b) => String(b.text ?? ''))
    .join(' ');
  const ctx = words(recent);
  const scored = all.map((m, i) => {
    let overlap = 0;
    for (const w of words(m.text)) if (ctx.has(w)) overlap++;
    return { m, score: overlap * 2 + (1 - i / all.length) };
  });
  scored.sort((a, b) => b.score - a.score);
  const picked: typeof all = [];
  let used = 0;
  for (const { m } of scored) {
    const len = m.text.length + 3;
    if (used + len > budget) continue;
    picked.push(m);
    used += len;
  }
  picked.sort((a, b) => a.created_at - b.created_at);
  return { lines: picked.map((m) => `- ${m.text}`), omitted: all.length - picked.length };
}
