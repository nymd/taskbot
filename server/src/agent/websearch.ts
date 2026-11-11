import type { ToolDef } from './tools.js';

/** Web search tools appended to the agent's tool list. */
export const WEB_TOOLS: ToolDef[] = [];

/** True when an address is private/loopback and must not be fetched. */
export function isBlockedAddress(_ip: string): boolean {
  return false;
}

/** Flatten HTML into a title and readable text. */
export function htmlToText(_html: string): { title: string; text: string } {
  return { title: '', text: '' };
}

/** Parse a SearXNG JSON response into result records. */
export function parseSearxResults(_body: unknown, _max: number): { title: string; url: string; snippet: string }[] {
  return [];
}

let webFetch: typeof fetch | null = null;

/** Override the fetch used for web requests (tests); null restores the default. */
export function setWebFetch(f: typeof fetch | null): void {
  webFetch = f;
}
