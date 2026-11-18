import type OpenAI from 'openai';
import { llmClient } from '../llm.js';
import { env } from '../env.js';
import type { MeetingAttendee, MeetingNotes, MeetingActionItem } from '../types.js';

/** LLM calls for meeting speaker naming and note extraction. */

export type MeetingsLlm = (system: string, user: string, schemaName: string, schema: object) => Promise<unknown>;

let llmForTests: MeetingsLlm | null = null;

export function setMeetingsLlmForTests(fn: MeetingsLlm | null): void {
  llmForTests = fn;
}

let client: OpenAI | null = null;

export function buildMeetingsRequest(
  isXai: boolean,
  model: string,
  system: string,
  user: string,
  schemaName: string,
  schema: object,
): { api: 'responses' | 'chat'; body: Record<string, unknown> } {
  if (isXai) {
    return {
      api: 'responses',
      body: {
        model,
        input: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        text: { format: { type: 'json_schema', name: schemaName, schema, strict: true } },
        reasoning: { effort: 'low' },
        store: false,
      },
    };
  }
  return {
    api: 'chat',
    body: {
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      response_format: { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } },
      reasoning_effort: 'low',
    },
  };
}

const defaultLlm: MeetingsLlm = async (system, user, schemaName, schema) => {
  if (!client) client = llmClient(600_000);
  const { api, body } = buildMeetingsRequest(env.llmIsXai, env.llmModel, system, user, schemaName, schema);
  if (api === 'responses') {
    const res: any = await (client as any).responses.create(body as any);
    return parseLlmJson(String(res.output_text ?? ''));
  }
  const res: any = await (client as any).chat.completions.create(body as any);
  return parseLlmJson(String(res.choices?.[0]?.message?.content ?? ''));
};

async function callLlm(system: string, user: string, schemaName: string, schema: object): Promise<unknown> {
  return (llmForTests ?? defaultLlm)(system, user, schemaName, schema);
}

function firstJsonObject(s: string): string | null {
  const start = s.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

export function parseLlmJson(text: string): unknown {
  let s = text.trim();
  if (s.startsWith('```')) s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(s);
  } catch {
    const block = firstJsonObject(s);
    if (block !== null) {
      try {
        return JSON.parse(block);
      } catch {
        /* fall through */
      }
    }
    throw new Error('meeting LLM returned invalid JSON');
  }
}

function labelLine(label: string): string {
  return /^S\d+$/.test(label) ? `Speaker ${label.slice(1)} (label ${label})` : label;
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
    if (a.name) {
      const ln = a.name.toLowerCase();
      if (ln === userName.toLowerCase()) return false;
      if (knownNames.some((k) => k.toLowerCase() === ln)) return false;
    }
    return true;
  });

  const system = [
    'You name speakers in a meeting transcript.',
    'The candidate people are the attendees not already used; names already taken (from voiceprints and the user) are not available.',
    'Only name a speaker when the transcript shows it: they are addressed by name right before speaking, they introduce themselves, or the call has exactly one remaining candidate attendee and exactly one unnamed speaker (then set evidence to "only remaining attendee").',
    'Otherwise quote the transcript line that shows the identity as evidence.',
    'If you cannot tell who a speaker is, set name to null.',
    'Never invent names. Never give two labels the same name.',
  ].join('\n');

  const user = [
    'LABELS TO NAME:',
    ...labels.map(labelLine),
    '',
    'CANDIDATE ATTENDEES:',
    ...(candidates.length ? candidates.map((a) => `${a.name ?? '(no name)'} <${a.email}>`) : ['(none)']),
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
  required: ['title', 'summary', 'decisions', 'facts', 'actionItems'],
  properties: {
    title: { type: 'string' },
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
  ].join('\n');

  const day = new Intl.DateTimeFormat('en-CA', { timeZone: env.desktopTimezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(startedAt));
  const user = [
    `DATE: ${day}`,
    `TITLE: ${title}`,
    'ATTENDEES:',
    ...(attendees.length ? attendees.map((a) => `${a.name ?? '(no name)'} <${a.email}>`) : ['(none)']),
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

  return { title: finalTitle, summary: String(r?.summary ?? '').trim(), decisions, facts, actionItems };
}
