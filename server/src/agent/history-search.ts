export interface HistoryHit {
  ref: string;
  at: number | null;
  source: 'chat' | 'archive';
  generation: number;
  current: boolean;
  who: string;
  snippet: string;
}

export interface HistoryEntry {
  ref: string;
  at: number | null;
  who: string;
  text: string;
  hit: boolean;
}

export interface HistoryPage {
  ref: string;
  at: number | null;
  who: string;
  text: string;
  offset: number;
  nextOffset: number | null;
  total: number;
}

export function ftsQuery(text: string, mode: 'and' | 'or'): string | null {
  throw new Error('not implemented');
}

export function parseWhen(
  s: string | undefined,
  timeZone: string,
  opts?: { end?: boolean }
): number | undefined {
  throw new Error('Use a date like 2026-11-03 or 2026-11-03T14:00');
}

export function searchHistory(
  botId: string,
  opts: { query?: string; after?: number; before?: number; limit?: number }
): HistoryHit[] {
  throw new Error('not implemented');
}

export function readHistory(botId: string, ref: string, around?: number): HistoryEntry[] | null {
  throw new Error('not implemented');
}

export function readHistoryEntry(botId: string, ref: string, offset?: number): HistoryPage | null {
  throw new Error('not implemented');
}
