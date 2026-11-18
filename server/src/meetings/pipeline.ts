/** The meeting pipeline runner: transcribe, name, extract, save, publish. Implemented in task 7. */

export function startMeetings(): void {
  throw new Error('not implemented');
}

export function kickMeetings(): void {
  throw new Error('not implemented');
}

export function setTranscriberForTests(t: { submit(id: string): Promise<void>; status(id: string): Promise<{ status: string; error?: string } | null> } | null): void {
  throw new Error('not implemented');
}

export function setPollMsForTests(ms: number): void {
  throw new Error('not implemented');
}

export async function runMeetingOnce(id: string): Promise<void> {
  throw new Error('not implemented');
}
