import type { MeetingAttendee } from '../types.js';

/** Google Calendar/Docs access for meetings through app tools. Implemented in task 6. */

export type AppToolRunner = (userId: string, slug: string, args: Record<string, unknown>, account?: string) => Promise<any>;

let runnerForTests: AppToolRunner | null = null;

export function setAppToolRunnerForTests(fn: AppToolRunner | null): void {
  runnerForTests = fn;
}

export interface CalendarMatch { account: string | null; title: string; attendees: MeetingAttendee[] }

export async function findCalendarEvent(userId: string, startedAt: number, endedAt: number): Promise<CalendarMatch | null> {
  throw new Error('not implemented');
}

export async function publishNotes(userId: string, account: string | null, title: string, markdown: string): Promise<{ docId: string; url: string }> {
  throw new Error('not implemented');
}

export async function moveToNotesFolder(userId: string, account: string | null, docId: string): Promise<void> {
  throw new Error('not implemented');
}

export function unwrapAppResult(slug: string, r: any): any {
  throw new Error('not implemented');
}
