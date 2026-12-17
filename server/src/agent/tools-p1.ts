import type { ToolDef } from './tools.js';
import { db } from '../db.js';
import { env } from '../env.js';
import { parseWhen } from './history-search.js';
import { saveShared, listShared } from '../shared-memory.js';
import { createCommitment, listCommitments } from '../commitments.js';
import { getBriefingSettings } from '../briefings.js';

/**
 * The Bot id of the channel thread a turn runs in, or null for the user's main chat. Imported on
 * first use: a static import here would close channels -> agent/loop -> tools -> these tools.
 */
let scopeOf: ((botId: string | null | undefined) => string | null) | null = null;
async function channelScopeOf(botId: string | null | undefined): Promise<string | null> {
  if (!scopeOf) scopeOf = (await import('../channels.js')).channelScopeOf;
  return scopeOf(botId);
}

const MAX_PROPOSED = 100;
const RECALL_MAX = 30;
const RECALL_MAX_CHARS = 20000;
const LIST_MAX = 50;

const proposedSharedCount = (userId: string) =>
  (db.prepare("SELECT COUNT(*) AS n FROM shared_memories WHERE user_id=? AND status='proposed'").get(userId) as any).n;
const proposedCommitmentCount = (userId: string) =>
  (db.prepare("SELECT COUNT(*) AS n FROM commitments WHERE user_id=? AND status='proposed'").get(userId) as any).n;

/** A date the user typed means their own wall clock, not the server's; fall back to the server zone when they set no briefing timezone. */
const userTimezone = (userId: string) =>
  (db.prepare('SELECT 1 AS has FROM briefing_settings WHERE user_id=?').get(userId) ? getBriefingSettings(userId).timezone : env.desktopTimezone);

const rememberShared: ToolDef = {
  name: 'remember_shared',
  description:
    "Propose a fact that is shared by every Bot in the user's team (people, orgs, projects, preferences, facts about the user's world), which the user reviews under Memory and keeps or discards. Use it instead of remember when the fact is about the user or their team rather than your own working notes. To replace a memory the user already kept, pass its id as replaces_id; a proposal that replaces nothing needs no replaces_id.",
  parameters: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['person', 'org', 'project', 'preference', 'fact'] },
      subject: { type: 'string' },
      text: { type: 'string' },
      replaces_id: { type: 'string' },
    },
    required: ['kind', 'text'],
    additionalProperties: false,
  },
  activity: 'remembering',
  label: 'Proposing a shared memory',
  impl: async (a, ctx) => {
    if (proposedSharedCount(ctx.userId) >= MAX_PROPOSED) {
      return { output: `The user already has ${MAX_PROPOSED} shared-memory proposals waiting. They must review some before you can propose another.`, summary: 'Nothing proposed' };
    }
    if (a.replaces_id !== undefined && a.replaces_id !== null && String(a.replaces_id).trim() !== '') {
      const row = db.prepare("SELECT status FROM shared_memories WHERE id=? AND user_id=?").get(String(a.replaces_id).trim(), ctx.userId) as any;
      if (!row || row.status !== 'active') return { output: 'replaces_id must be the id of a memory the user has kept active.', summary: 'Nothing proposed' };
    }
    try {
      saveShared(
        ctx.userId,
        {
          kind: a.kind,
          subject: a.subject,
          text: typeof a.text === 'string' ? a.text : '',
          replacesId: a.replaces_id !== undefined && a.replaces_id !== null && String(a.replaces_id).trim() !== '' ? String(a.replaces_id).trim() : null,
          sourceBotId: ctx.botId,
        },
        'proposed',
      );
    } catch (e: any) {
      return { output: String(e?.message ?? e) };
    }
    return { output: 'Proposed. The user will see it under Memory and decide whether to keep it.', summary: 'Proposed a shared memory' };
  },
};

const recallShared: ToolDef = {
  name: 'recall_shared',
  description: "Search the shared memories the user has kept for your whole team. Only kept memories are visible; proposals the user has not decided on are not. Give words to search for, or nothing to list recent ones.",
  parameters: {
    type: 'object',
    properties: { query: { type: 'string' } },
    additionalProperties: false,
  },
  activity: 'remembering',
  label: 'Searching shared memory',
  impl: async (a, ctx) => {
    const query = typeof a.query === 'string' ? a.query.trim().toLowerCase() : '';
    const rows = listShared(ctx.userId, 'active');
    const hits = (query ? rows.filter((m) => m.subject.toLowerCase().includes(query) || m.text.toLowerCase().includes(query)) : rows).slice(0, RECALL_MAX);
    const parts: string[] = [];
    let used = 0;
    for (const h of hits) {
      const next = JSON.stringify({ id: h.id, kind: h.kind, subject: h.subject, text: h.text }).length + 1;
      if (parts.length > 0 && used + next > RECALL_MAX_CHARS) break;
      parts.push(JSON.stringify({ id: h.id, kind: h.kind, subject: h.subject, text: h.text }));
      used += next;
    }
    return { output: `[${parts.join(',')}]` };
  },
};

const trackCommitment: ToolDef = {
  name: 'track_commitment',
  description: "Propose a commitment to track. Use direction by_user when the user owes the counterparty (the user promised to do something); use direction to_user when the counterparty owes the user (someone promised the user something). The user reviews it under Objectives, Commitments and decides whether to track it. due_at is an ISO date like 2026-11-03 or 2026-11-03T14:00.",
  parameters: {
    type: 'object',
    properties: {
      direction: {
        type: 'string',
        enum: ['by_user', 'to_user'],
        description: 'by_user = the user owes the counterparty (the user promised to do something); to_user = the counterparty owes the user (someone promised the user something).',
      },
      counterparty: { type: 'string' },
      summary: { type: 'string' },
      due_at: { type: 'string' },
    },
    required: ['direction', 'summary'],
    additionalProperties: false,
  },
  activity: 'working',
  label: 'Proposing a commitment',
  impl: async (a, ctx) => {
    if (proposedCommitmentCount(ctx.userId) >= MAX_PROPOSED) {
      return { output: `The user already has ${MAX_PROPOSED} commitment proposals waiting. They must review some before you can propose another.`, summary: 'Nothing proposed' };
    }
    let dueAt: number | null | undefined;
    if (a.due_at !== undefined && a.due_at !== null && String(a.due_at).trim() !== '') {
      try {
        dueAt = parseWhen(String(a.due_at), userTimezone(ctx.userId)) ?? null;
      } catch (e: any) {
        return { output: String(e?.message ?? e), summary: 'Nothing proposed' };
      }
    }
    try {
      await createCommitment(
        ctx.userId,
        {
          direction: a.direction,
          counterparty: a.counterparty,
          summary: typeof a.summary === 'string' ? a.summary : '',
          dueAt: dueAt ?? null,
          botId: ctx.botId,
        },
        'proposed',
      );
    } catch (e: any) {
      return { output: String(e?.message ?? e) };
    }
    return { output: 'Proposed. The user will see it under Objectives, Commitments and decide whether to track it.', summary: 'Proposed a commitment' };
  },
};

const listCommitmentsTool: ToolDef = {
  name: 'list_commitments',
  description: 'List the commitments the user has chosen to track that are still open. Proposals and finished commitments are not included.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  activity: 'working',
  label: 'Checking commitments',
  impl: async (_a, ctx) => {
    const rows = listCommitments(ctx.userId, 'open', await channelScopeOf(ctx.botId)).slice(0, LIST_MAX);
    return { output: JSON.stringify(rows.map((c) => ({ id: c.id, direction: c.direction, counterparty: c.counterparty, summary: c.summary, dueAt: c.dueAt, status: c.status }))) };
  },
};

/** The shared-memory and commitment tools appended to the agent's tool list. Everything here stores proposals only. */
export const P1_TOOLS: ToolDef[] = [rememberShared, recallShared, trackCommitment, listCommitmentsTool];
