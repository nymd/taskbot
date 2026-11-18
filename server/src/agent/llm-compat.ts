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

/**
 * Build the request for a structured (JSON schema) completion. Local OpenAI-compatible
 * servers ignore `text.format` on /responses, so they get a chat-completions call with
 * `response_format` instead.
 */
export function buildStructuredRequest(
  isXai: boolean,
  model: string,
  system: string,
  user: string,
  schemaName: string,
  schema: object,
): { api: 'responses' | 'chat'; body: Record<string, unknown> } {
  if (isXai) {
    return {
      api: 'responses',
      body: {
        model,
        input: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        text: { format: { type: 'json_schema', name: schemaName, schema, strict: true } },
        reasoning: { effort: 'low' },
        store: false,
      },
    };
  }
  return {
    api: 'chat',
    body: {
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      response_format: { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } },
      reasoning_effort: 'low',
    },
  };
}

function firstJsonObject(s: string): string | null {
  const start = s.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

/** Parse a JSON object out of raw model text: bare JSON, a ``` fence, or the first balanced `{...}` block. */
export function parseLlmJson(text: string): unknown {
  let s = text.trim();
  if (s.startsWith('```')) s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    return JSON.parse(s);
  } catch {
    const block = firstJsonObject(s);
    if (block !== null) {
      try {
        return JSON.parse(block);
      } catch {
        /* fall through */
      }
    }
    throw new Error('meeting LLM returned invalid JSON');
  }
}
