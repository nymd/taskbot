import './p1-schema.js';

export interface CalEvent { id: string; icalUid: string; account: string | null; start: number; end: number; allDay: boolean; declined: boolean; free: boolean }

export function findConflicts(events: CalEvent[]): [CalEvent, CalEvent][] {
  return [];
}

export async function calendarTick(at: number): Promise<void> {
  // Stub: no tick behavior yet.
}

export function initCalendarWatch(): void {
  setInterval(() => {
    calendarTick(Date.now()).catch((e: any) => {
      console.warn('[calendar-watch] tick failed:', e?.message ?? String(e));
    });
  }, 60_000).unref();
}