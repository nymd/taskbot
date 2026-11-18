import { env } from '../env.js';
import type { ToolCtx, ToolDef } from './tools.js';
import { fetchPageDetailed } from './websearch.js';
import { browserRead, browserShot } from './browserfetch.js';
import { readerExtract } from './reader.js';

export interface PageFinding {
  url: string; ok: boolean; via: 'fetch' | 'browser' | 'screenshot' | 'none';
  relevant?: boolean; summary?: string; price?: string; shipping?: string; stock?: string; error?: string;
}
export interface ReadPagesDeps {
  fetchPage: typeof fetchPageDetailed; browserRead: typeof browserRead; browserShot: typeof browserShot;
  extract: typeof readerExtract;
}
export const READER_BROWSER_SLOTS = 2;
let testDeps: Partial<ReadPagesDeps> | null = null;
export function setReadPagesDepsForTests(d: Partial<ReadPagesDeps> | null): void { testDeps = d; }
export function readPagesEnabled(): boolean { return env.readerBaseUrl !== '' && env.searxngUrl !== ''; }
export async function readPages(_ctx: ToolCtx, urls: string[], _question: string, _onProgress?: (done: number, total: number) => void): Promise<PageFinding[]> {
  void testDeps;
  return urls.map((url) => ({ url, ok: false, via: 'none', error: 'not implemented' }));
}
export const readPagesTool: ToolDef = {
  name: 'read_pages',
  description: 'Read several web pages at once (not implemented yet).',
  parameters: { type: 'object', properties: { urls: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: env.readerMaxPages }, question: { type: 'string' } }, required: ['urls', 'question'], additionalProperties: false },
  activity: 'reading_web',
  label: 'Reading pages',
  impl: async () => ({ output: 'read_pages is not implemented yet', summary: 'Not implemented' }),
};
