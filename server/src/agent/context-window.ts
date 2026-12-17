import { env } from '../env.js';
import { getBotRow } from '../store.js';

// Server context window: learns the model's context length from the LLM server,
// sizes compaction, tool output and transcript budgets from it (main bots get
// more than their subagents), and detects overflow errors to recover from.

export const OUTPUT_RESERVE_TOKENS = 4096;
export const SUMMARY_RESERVE_TOKENS = 4500;

export type ContextBudget = {
  contextTokens: number | null;
  compactChars: number;
  stepOutputChars: number;
  transcriptChars: number;
};

const isPosInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;

export function parseContextTokens(body: unknown, model: string): number | null {
  const data = (body as any)?.data;
  if (!Array.isArray(data) || data.length === 0) return null;
  const entry = data.find((e: any) => e?.id === model) ?? (data.length === 1 ? data[0] : undefined);
  if (!entry) return null;
  for (const v of [entry.context_length, entry.context_window, entry.max_model_len, entry.meta?.n_ctx]) {
    if (isPosInt(v)) return v;
  }
  return null;
}

let lastGood: number | null = null;
let nextFetchAt = 0;
let inflight: Promise<number | null> | null = null;
let testOverride: number | null | undefined = undefined;

export function setContextTokensForTests(n: number | null | undefined): void {
  if (n === undefined) {
    testOverride = undefined;
    lastGood = null;
    nextFetchAt = 0;
    inflight = null;
  } else {
    testOverride = n;
  }
}

export async function contextTokens(opts: { refresh?: boolean } = {}): Promise<number | null> {
  if (testOverride !== undefined) return testOverride;
  if (env.llmIsXai) return null;
  const now = Date.now();
  if (inflight) return inflight;
  if (!opts.refresh && now < nextFetchAt) return lastGood;
  inflight = (async () => {
    let res: Response;
    try {
      res = await fetch(`${env.llmBaseUrl}/models`, {
        signal: AbortSignal.timeout(3000),
        headers: env.llmKey ? { Authorization: `Bearer ${env.llmKey}` } : {},
      });
    } catch (e: any) {
      nextFetchAt = Date.now() + 60_000;
      console.warn(`[context] model context lookup failed: ${e?.message ?? e}`);
      return lastGood;
    }
    let parsed: number | null = null;
    if (res.ok) {
      let json: unknown;
      try {
        json = await res.json();
      } catch {
        json = undefined;
      }
      parsed = parseContextTokens(json, env.llmModel);
    }
    if (res.ok && parsed !== null) {
      lastGood = parsed;
      nextFetchAt = Date.now() + 5 * 60_000;
    } else {
      nextFetchAt = Date.now() + 60_000;
      console.warn(`[context] model context lookup failed: ${res.ok ? 'no context length in response' : `HTTP ${res.status}`}`);
    }
    return lastGood;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

export function budgetFor(contextTokens: number | null, isSubagent: boolean, vars: NodeJS.ProcessEnv = process.env): ContextBudget {
  let envChars: number | undefined;
  const gt = vars.TASKBOT_COMPACT_TOKENS;
  const gc = vars.TASKBOT_COMPACT_CHARS;
  // Non-numeric values count as unset (like TASKBOT_SUBAGENT_COMPACT_TOKENS below).
  const gtNum = gt !== undefined && gt !== '' && Number.isFinite(Number(gt)) ? Number(gt) : undefined;
  const gcNum = gc !== undefined && gc !== '' && Number.isFinite(Number(gc)) ? Number(gc) : undefined;
  if (gtNum !== undefined && gtNum > 0) envChars = gtNum * 4;
  else if (gcNum !== undefined && gcNum > 0) envChars = gcNum;
  const fallback = envChars ?? 300_000;
  let subEnvChars: number | undefined;
  const gst = vars.TASKBOT_SUBAGENT_COMPACT_TOKENS;
  if (gst !== undefined && gst !== '' && Number.isFinite(Number(gst))) {
    const c = Number(gst) * 4;
    if (c > 0) subEnvChars = c;
  }
  if (contextTokens === null) {
    return {
      contextTokens: null,
      compactChars: isSubagent ? (subEnvChars ?? fallback) : fallback,
      stepOutputChars: 120_000,
      transcriptChars: 200_000,
    };
  }
  const usable = Math.max(1024, contextTokens - OUTPUT_RESERVE_TOKENS);
  const mainChars = Math.floor(usable * 0.55) * 4;
  const subChars = Math.floor(usable * 0.35) * 4;
  let compactChars: number;
  if (isSubagent) compactChars = subEnvChars ?? (envChars !== undefined ? Math.min(envChars, subChars) : subChars);
  else compactChars = envChars ?? mainChars;
  return {
    contextTokens,
    compactChars,
    stepOutputChars: Math.floor(usable * 0.25) * 4,
    transcriptChars: Math.max(8000, (usable - SUMMARY_RESERVE_TOKENS) * 2),
  };
}

export async function contextBudget(botId: string, opts: { refresh?: boolean } = {}): Promise<ContextBudget> {
  return budgetFor(await contextTokens(opts), getBotRow(botId)?.parent_bot_id != null);
}

export function isContextOverflow(e: unknown): boolean {
  if (e == null) return false;
  if (typeof e === 'object' && (typeof (e as any).status === 'number' || typeof (e as any).error?.status === 'number')) {
    if ((e as any).status === 429 || (e as any).error?.status === 429) return false; // rate limits are not overflows
  }
  if (typeof e !== 'object' && typeof e !== 'function') return String(e).match(/context length|context_length|max_context|maximum context|context window|prompt is too long|too many tokens/i) !== null;
  const o = e as any;
  if (o.code === 'context_length_exceeded') return true;
  if (o.error?.code === 'context_length_exceeded') return true;
  return String(o.message ?? '').match(/context length|context_length|max_context|maximum context|context window|prompt is too long|too many tokens/i) !== null;
}
