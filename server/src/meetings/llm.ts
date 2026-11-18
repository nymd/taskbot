import type { MeetingAttendee, MeetingNotes } from '../types.js';

/** LLM calls for meeting speaker naming and note extraction. Implemented in task 5. */

export type MeetingsLlm = (system: string, user: string, schemaName: string, schema: object) => Promise<unknown>;

let llmForTests: MeetingsLlm | null = null;

export function setMeetingsLlmForTests(fn: MeetingsLlm | null): void {
  llmForTests = fn;
}

export function parseLlmJson(text: string): unknown {
  throw new Error('not implemented');
}

export async function nameSpeakers(input: {
  transcript: string;
  labels: string[];
  attendees: MeetingAttendee[];
  userName: string;
  known: Record<string, string>;
}): Promise<Record<string, string | null>> {
  throw new Error('not implemented');
}

export async function extractNotes(input: {
  transcript: string;
  userName: string;
  title: string;
  attendees: MeetingAttendee[];
  startedAt: number;
}): Promise<MeetingNotes> {
  throw new Error('not implemented');
}
