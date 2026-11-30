import type OpenAI from 'openai';
import { llmClient } from '../llm.js';
import { env } from '../env.js';
import type { MeetingAttendee, MeetingNotes, MeetingActionItem, MeetingMention, MeetingResponse } from '../types.js';
import { buildStructuredRequest, parseLlmJson } from '../agent/llm-compat.js';
import { ModelUnavailableError, modelLeaseEnabled, noteModelUnavailable, requireLlmModel } from './model-lease.js';

/** LLM calls for meeting speaker naming and note extraction. */

export type MeetingsLlm = (system: string, user: string, schemaName: string, schema: object) => Promise<unknown>;

let llmForTests: MeetingsLlm | null = null;

export function setMeetingsLlmForTests(fn: MeetingsLlm | null): void {
  llmForTests = fn;
}

let client: OpenAI | null = null;

export function setMeetingsLlmClientForTests(c: OpenAI | null): void {
  client = c;
}

export const buildMeetingsRequest = buildStructuredRequest;
export { parseLlmJson };

/** A 404 whose text mentions a model means the server stopped serving LLM_MODEL. */
export function isMissingModelError(e: any): boolean {
  return e?.status === 404 && /model/i.test(String(e?.message ?? ''));
}

/** A connection-level error or 502/503 means the engine died mid-request, with the model gone. */
export function isModelGoneError(e: any): boolean {
  const name = e?.name;
  if (name === 'APIConnectionError' || name === 'APIConnectionTimeoutError') return true;
  const code = e?.code;
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET') return true;
  return e?.status === 502 || e?.status === 503;
}

const defaultLlm: MeetingsLlm = async (system, user, schemaName, schema) => {
  await requireLlmModel();
  if (!client) client = llmClient(600_000);
  const { api, body } = buildMeetingsRequest(env.llmIsXai, env.llmModel, system, user, schemaName, schema);
  try {
    if (api === 'responses') {
      const res: any = await (client as any).responses.create(body as any);
      return parseLlmJson(String(res.output_text ?? ''));
    }
    const res: any = await (client as any).chat.completions.create(body as any);
    return parseLlmJson(String(res.choices?.[0]?.message?.content ?? ''));
  } catch (e: any) {
    if (modelLeaseEnabled() && (isMissingModelError(e) || isModelGoneError(e))) {
      noteModelUnavailable();
      throw new ModelUnavailableError(String(e?.message ?? e));
    }
    throw e;
  }
};

async function callLlm(system: string, user: string, schemaName: string, schema: object): Promise<unknown> {
  return (llmForTests ?? defaultLlm)(system, user, schemaName, schema);
}

function labelLine(label: string): string {
  return /^S\d+$/.test(label) ? `Speaker ${label.slice(1)} (label ${label})` : label;
}

export function responseLabel(r: MeetingResponse | null | undefined): string | null {
  switch (r) {
    case 'accepted':
      return 'yes';
    case 'declined':
      return 'no';
    case 'tentative':
      return 'maybe';
    case 'needsAction':
      return 'no response';
    case null:
      return 'no response';
    default:
      return null;
  }
}

const GROUP_LOCAL_PARTS = new Set(['all', 'team', 'everyone', 'staff', 'dev', 'eng', 'info']);

function emailNameHint(email: string): string | null {
  const local = email.split('@')[0] ?? '';
  const parts = local
    .split(/[._\-+]/)
    .map((p) => p.replace(/[0-9]/g, ''))
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase());
  if (parts.length === 0) return null;
  return parts.join(' ');
}

function isGroupAddress(email: string): boolean {
  const local = (email.split('@')[0] ?? '').toLowerCase();
  return GROUP_LOCAL_PARTS.has(local);
}

function candidateLine(a: MeetingAttendee): string {
  if (a.name) return `${a.name} <${a.email}>`;
  const hint = emailNameHint(a.email);
  if (hint) return `${hint} (from email) <${a.email}>`;
  return `? <${a.email}>`;
}

const SPEAKER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['speakers'],
  properties: {
    speakers: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'name', 'evidence'],
        properties: {
          label: { type: 'string' },
          name: { type: ['string', 'null'] },
          evidence: { type: 'string' },
        },
      },
    },
  },
} as const;

export async function nameSpeakers(input: {
  transcript: string;
  labels: string[];
  attendees: MeetingAttendee[];
  userName: string;
  known: Record<string, string>;
}): Promise<Record<string, string | null>> {
  const { transcript, labels, attendees, userName, known } = input;
  if (labels.length === 0) return {};

  const knownNames = Object.values(known).filter((n): n is string => Boolean(n));
  const candidates = attendees.filter((a) => {
    if (a.self) return false;
    if (isGroupAddress(a.email)) return false;
    if (a.name) {
      const ln = a.name.toLowerCase();
      if (ln === userName.toLowerCase()) return false;
      if (knownNames.some((k) => k.toLowerCase() === ln)) return false;
      return true;
    }
    return true;
  });

  const system = [
    'You name speakers in a meeting transcript.',
    'The candidate people are the attendees not already used; names already taken (from voiceprints and the user) are not available.',
    'A candidate name marked "(from email)" is a name derived from the attendee\'s email address; it counts as a candidate name.',
    'Only name a speaker when the transcript shows it: they are addressed by name right before speaking, they introduce themselves, the next speaker replies to them by name ("I get what you\'re saying, Takwa", "thanks, Bart") right after their turn, or they are greeted or asked by name ("Is it Takwa?") and the next turn answers as that person.',
    'Also name a speaker when the call has exactly one remaining candidate attendee and exactly one unnamed speaker (then set evidence to "only remaining attendee").',
    'Evidence quotes the transcript line that shows the identity.',
    'If you cannot tell who a speaker is, set name to null.',
    'Never invent names. Never give two labels the same name.',
  ].join('\n');

  const user = [
    'LABELS TO NAME:',
    ...labels.map(labelLine),
    '',
    'CANDIDATE ATTENDEES:',
    ...(candidates.length ? candidates.map(candidateLine) : ['(none)']),
    '',
    'NAMES ALREADY TAKEN:',
    knownNames.length ? knownNames.join(', ') : '(none)',
    `user: ${userName}`,
    '',
    'TRANSCRIPT:',
    transcript,
  ].join('\n');

  const raw = await callLlm(system, user, 'speaker_names', SPEAKER_SCHEMA);
  const result: Record<string, string | null> = {};
  for (const l of labels) result[l] = null;

  const requested = new Set(labels);
  const speakers = Array.isArray((raw as any)?.speakers) ? (raw as any).speakers : [];
  const assigned: Record<string, string> = {};
  for (const sp of speakers) {
    const label = String(sp?.label ?? '');
    if (!requested.has(label)) continue;
    const evidence = String(sp?.evidence ?? '').trim();
    if (!evidence) continue;
    if (sp?.name == null) continue;
    const name = String(sp.name).trim();
    if (name.length < 1 || name.length > 80) continue;
    const ln = name.toLowerCase();
    if (ln === userName.toLowerCase()) continue;
    if (knownNames.some((k) => k.toLowerCase() === ln)) continue;
    assigned[label] = name;
  }

  const count: Record<string, number> = {};
  for (const name of Object.values(assigned)) {
    const ln = name.toLowerCase();
    count[ln] = (count[ln] ?? 0) + 1;
  }
  for (const [label, name] of Object.entries(assigned)) {
    if ((count[name.toLowerCase()] ?? 0) > 1) continue;
    result[label] = name;
  }
  return result;
}

const NOTES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'headline', 'summary', 'decisions', 'facts', 'actionItems', 'mentions'],
  properties: {
    title: { type: 'string' },
    headline: { type: 'string' },
    summary: { type: 'string' },
    decisions: { type: 'array', items: { type: 'string' } },
    facts: { type: 'array', items: { type: 'string' } },
    actionItems: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['owner', 'task', 'due', 'mine', 'evidence'],
        properties: {
          owner: { type: 'string' },
          task: { type: 'string' },
          due: { type: ['string', 'null'] },
          mine: { type: 'boolean' },
          evidence: { type: 'string' },
        },
      },
    },
    mentions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'url', 'said', 'query'],
        properties: {
          name: { type: 'string' },
          url: { type: ['string', 'null'] },
          said: { type: 'string' },
          query: { type: 'string' },
        },
      },
    },
  },
} as const;

export async function extractNotes(input: {
  transcript: string;
  userName: string;
  title: string;
  attendees: MeetingAttendee[];
  startedAt: number;
}): Promise<MeetingNotes> {
  const { transcript, userName, title, attendees, startedAt } = input;

  const system = [
    `You write meeting notes for ${userName}.`,
    'summary: 3-6 sentences.',
    'decisions: things agreed in the meeting.',
    'facts: things worth remembering later (numbers, dates, names, status); each one self-contained.',
    `actionItems: owner is the person's name as it appears in the transcript ("Unknown" if unclear); due is the stated deadline or null; set mine to true only when ${userName} committed to it in their own words, or someone asked ${userName} to do it and it was not refused; evidence is the exact transcript line.`,
    `Lines from ${userName} may include remarks made while muted; do not turn asides into action items.`,
    `title: use the given title when it is non-empty, otherwise write a 3-8 word title.`,
    'headline: 3-8 words saying what this meeting covered (not the calendar title).',
    'mentions: software tools, products, services, apps and websites named in the call (not people, not companies named only as someone\'s employer, and not the meeting app itself unless it was discussed); at most 20. name: as usually written; url: only when the address was spoken or spelled out in the transcript, else null; said: 1-2 sentences on what was said about it; query: a web search that would find its official page.',
  ].join('\n');

  const day = new Intl.DateTimeFormat('en-CA', { timeZone: env.desktopTimezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(startedAt));
  const user = [
    `DATE: ${day}`,
    `TITLE: ${title}`,
    'ATTENDEES:',
    ...(attendees.length
      ? attendees.map((a) => {
          let line = `${a.name ?? '(no name)'} <${a.email}>`;
          const rl = responseLabel(a.response);
          if (rl) line += ` (${rl})`;
          if (a.organizer) line += ' (organizer)';
          return line;
        })
      : ['(none)']),
    '',
    'TRANSCRIPT:',
    transcript,
  ].join('\n');

  const raw = await callLlm(system, user, 'meeting_notes', NOTES_SCHEMA);
  const r = raw as any;

  const modelTitle = String(r?.title ?? '').trim();
  const finalTitle = title.trim() || modelTitle || 'Meeting';

  const decisions = (Array.isArray(r?.decisions) ? r.decisions : [])
    .map((d: any) => String(d ?? '').trim())
    .filter(Boolean)
    .slice(0, 20);

  const facts = (Array.isArray(r?.facts) ? r.facts : [])
    .map((f: any) => String(f ?? '').trim())
    .filter(Boolean)
    .slice(0, 30);

  const actionItems: MeetingActionItem[] = (Array.isArray(r?.actionItems) ? r.actionItems : [])
    .map((it: any) => ({
      owner: String(it?.owner ?? '').trim(),
      task: String(it?.task ?? '').trim(),
      due: it?.due == null ? null : String(it.due).trim() || null,
      mine: Boolean(it?.mine),
      evidence: String(it?.evidence ?? '').trim(),
    }))
    .filter((it: MeetingActionItem) => it.task)
    .slice(0, 40);

  const seenMentions = new Set<string>();
  const fold = (s: string) => s.replace(/\s+/g, ' ');
  const mentions: MeetingMention[] = (Array.isArray(r?.mentions) ? r.mentions : [])
    .map((mt: any) => {
      const name = fold(String(mt?.name ?? '').trim());
      const said = fold(String(mt?.said ?? '').trim());
      if (!name || !said) return null;
      let url: string | null = null;
      const rawUrl = String(mt?.url ?? '').trim();
      if (/^https?:\/\//i.test(rawUrl)) {
        url = rawUrl;
      } else if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(rawUrl)) {
        url = `https://${rawUrl}`;
        const bare = rawUrl.toLowerCase();
        const lastDot = bare.lastIndexOf('.');
        const lastLabel = lastDot >= 0 ? bare.slice(lastDot + 1) : '';
        const dotted = lastDot >= 0 ? bare.slice(0, lastDot + 1) + lastLabel : bare;
        if (bare === name.toLowerCase() || (!bare.includes('/') && ['js', 'ts', 'py', 'rs', 'go', 'net'].includes(lastLabel) && name.toLowerCase().includes(dotted))) {
          url = null;
        }
      }
      return { name, url, said, query: String(mt?.query ?? '').trim() || name };
    })
    .filter((mt: MeetingMention | null): mt is MeetingMention => mt !== null)
    .filter((mt: MeetingMention) => {
      const key = mt.name.toLowerCase();
      if (seenMentions.has(key)) return false;
      seenMentions.add(key);
      return true;
    })
    .slice(0, 20);

  return {
    title: finalTitle,
    headline: String(r?.headline ?? '').trim(),
    summary: String(r?.summary ?? '').trim(),
    decisions,
    facts,
    actionItems,
    mentions,
  };
}
