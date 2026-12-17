import type { ToolDef } from './tools.js';
import { PAGE_CHARS, TEXT_MAX, TITLE_MAX, readDeliverable as readDocument, saveDeliverable as saveDocument, listDeliverableTitles } from '../deliverables.js';

/**
 * The Bot id of the channel thread a turn runs in, or null for the user's main chat. Imported on
 * first use: a static import here would close channels -> agent/loop -> tools -> these tools.
 */
let scopeOf: ((botId: string | null | undefined) => string | null) | null = null;
async function channelScopeOf(botId: string | null | undefined): Promise<string | null> {
  if (!scopeOf) scopeOf = (await import('../channels.js')).channelScopeOf;
  return scopeOf(botId);
}

const SUMMARY = 'Worked on a document';

const saveDeliverable: ToolDef = {
  name: 'save_deliverable',
  description: `Write a document the user keeps and reviews: a report, notes, a plan, a data file, code. Without id this starts a new document at version 1; with id it adds a version to the document the user already has, and base_version must be the latest_version you last read with read_deliverable. The title is 1 to ${TITLE_MAX} characters and the text at most ${TEXT_MAX}; the newest 50 versions are kept.`,
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The document to add a version to. Leave it out to start a new document.' },
      base_version: { type: 'integer', description: 'The latest_version you last read for this document; required with id.' },
      title: { type: 'string' },
      text: { type: 'string' },
    },
    required: ['title', 'text'],
    additionalProperties: false,
  },
  activity: 'working',
  label: 'Saving a document',
  impl: async (a, ctx) => {
    const id = typeof a.id === 'string' && a.id.trim() !== '' ? a.id.trim() : undefined;
    const base = a.base_version === undefined || a.base_version === null ? undefined : Number(a.base_version);
    try {
      const saved = await saveDocument(ctx.userId, { id: id ?? null, baseVersion: base, title: a.title, text: a.text, botId: ctx.botId }, ctx.origin);
      return { output: JSON.stringify({ id: saved.id, version: saved.version, status: saved.status }), summary: SUMMARY };
    } catch (e: any) {
      return { output: String(e?.message ?? e), summary: SUMMARY };
    }
  },
};

const readDeliverableTool: ToolDef = {
  name: 'read_deliverable',
  description: `Read a document the user keeps. It comes back a page of at most ${PAGE_CHARS} characters at a time: read every page, one page per step, before you save a new version. base_version for save_deliverable is latest_version, not version.`,
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The document to read.' },
      offset: { type: 'integer', description: 'The character to start this page at; the next_offset of the page you last read.' },
    },
    required: ['id'],
    additionalProperties: false,
  },
  activity: 'working',
  label: 'Reading a document',
  impl: async (a, ctx) => {
    const id = typeof a.id === 'string' ? a.id.trim() : '';
    const offset = a.offset === undefined || a.offset === null ? 0 : Number(a.offset);
    try {
      return { output: JSON.stringify(readDocument(ctx.userId, id, ctx.origin, offset, await channelScopeOf(ctx.botId))), summary: SUMMARY };
    } catch (e: any) {
      return { output: String(e?.message ?? e), summary: SUMMARY };
    }
  },
};

const listDeliverables: ToolDef = {
  name: 'list_deliverables',
  description: 'List up to 50 documents the user keeps, newest first. A document nothing the user has accepted is listed without a title.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  activity: 'working',
  label: 'Listing documents',
  impl: async (_a, ctx) => {
    try {
      return { output: JSON.stringify(listDeliverableTitles(ctx.userId, ctx.origin, await channelScopeOf(ctx.botId))), summary: SUMMARY };
    } catch (e: any) {
      return { output: String(e?.message ?? e), summary: SUMMARY };
    }
  },
};

/** The document tools appended to the agent's tool list; a turn that is not the user's own sees proposals only as this user's accepted versions. */
export const DELIVERABLE_TOOLS: ToolDef[] = [saveDeliverable, readDeliverableTool, listDeliverables];
