import type { ToolDef } from './tools.js';

/** Web search tools appended to the agent's tool list. */
export const WEB_TOOLS: ToolDef[] = [];

/** True when a host resolves to a private/loopback address and must not be fetched. */
export function isBlockedAddress(_host: string): boolean {
  return false;
}

/** Flatten HTML into a title and readable text. */
export function htmlToText(_html: string): { title: string; text: string } {
  return { title: '', text: '' };
}

/** Parse a SearXNG JSON response into result records. */
export function parseSearxResults(_json: unknown): { title: string; url: string; snippet: string }[] {
  return [];
}

let webFetch: typeof fetch | null = null;

/** Override the fetch used for web requests (tests); null restores the default. */
export function setWebFetch(f: typeof fetch | null): void {
  webFetch = f;
}
