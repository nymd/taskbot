import type { MeetingAttendee, MeetingNotes, MeetingSegment } from '../types.js';

/** Pure transcript helpers: merging, voiceprint matching, display names, rendering. Implemented in task 4. */

export function mergeSegments(segments: MeetingSegment[]): MeetingSegment[] {
  throw new Error('not implemented');
}

export function cosine(a: number[], b: number[]): number {
  throw new Error('not implemented');
}

export function matchVoiceprints(
  speakers: Record<string, { embedding: number[] }>,
  prints: { name: string; embedding: number[] }[],
  threshold: number,
): Record<string, { name: string; score: number }> {
  throw new Error('not implemented');
}

export function displayName(label: string, speakers: Record<string, { name: string | null }>, userName: string): string {
  throw new Error('not implemented');
}

export function transcriptText(segments: MeetingSegment[], speakers: Record<string, { name: string | null }>, userName: string): string {
  throw new Error('not implemented');
}

export function notesMarkdown(m: {
  title: string;
  startedAt: number;
  endedAt: number;
  app: string;
  attendees: MeetingAttendee[];
  notes: MeetingNotes;
  transcript: string;
  timeZone: string;
}): string {
  throw new Error('not implemented');
}
