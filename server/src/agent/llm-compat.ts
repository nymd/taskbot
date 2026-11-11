import { sha256 } from '../lib/ids.js';

/**
 * The decisions that depend on whether we talk to xAI or a local OpenAI-compatible
 * server. Pure: no env, no db, so they can be unit tested.
 */

/** xAI-only built-in tools; SearXNG replaces them when configured. */
export function builtinToolsFor(o: { isXai: boolean; searxngUrl: string }): any[] {
  return o.isXai && !o.searxngUrl ? [{ type: 'web_search' }, { type: 'x_search' }] : [];
}

/** Request fields only xAI accepts (or only makes sense for). */
export function xaiBodyFields(o: { isXai: boolean; botId: string; generation: number; userId: string }): Record<string, unknown> {
  if (!o.isXai) return {};
  return {
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: `grokbot:${o.botId}:${o.generation}`,
    safety_identifier: sha256(o.userId).slice(0, 32),
  };
}

export function compactionMethod(o: { isXai: boolean; configured: string }): 'summary' | 'xai-compact' {
  return !o.isXai || o.configured === 'summary' ? 'summary' : 'xai-compact';
}

export function toolImagesMode(raw: string | undefined): 'output' | 'message' {
  return (raw ?? '').trim() === 'message' ? 'message' : 'output';
}
