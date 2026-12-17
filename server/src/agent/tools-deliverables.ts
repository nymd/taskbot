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

/** The task a turn's thread belongs to, from the thread and never from the arguments; null when
 *  the turn does not run on a task thread or its helper. Imported on first use like channelScopeOf. */
let threadFns: { threadRootOf: (botId: string | null | undefined) => string | null; taskOfThread: (botId: string) => any | null } | null = null;
async function taskOfBot(botId: string | null | undefined): Promise<string | null> {
  if (!threadFns) threadFns = await import('../task-threads.js');
  const root = threadFns.threadRootOf(botId);
  if (!root) return null;
  return threadFns.taskOfThread(root)?.id ?? null;
}

const SUMMARY = 'Worked on a document';

const saveDeliverable: ToolDef = {
  name: 'save_deliverable',
  description: `Write a document the user keeps and reviews: a report, notes, a plan, a data file, code. Without id this starts a new document at version 1; with id it adds a version to the document the user already has, and base_version must be the latest_version you last read with read_deliverable. The title is 1 to ${TITLE_MAX} characters and the text at most ${TEXT_MAX}; the newest 50 versions are kept. Use format 'csv' for spreadsheet data. When figures or facts in the document come from the user's files, list those files in sources so the user can see where the document came from.`,
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'The document to add a version to. Leave it out to start a new document.' },
      base_version: { type: 'integer', description: 'The latest_version you last read for this document; required with id.' },
      title: { type: 'string' },
      text: { type: 'string' },
      format: { type: 'string', enum: ['markdown', 'csv'], description: "How the text is formatted: 'markdown' (the default) or 'csv' for spreadsheet data." },
      sources: {
        type: 'array',
        maxItems: 20,
        description: 'The files this document draws from: each {file_id, label}, where label names the file in one line of at most 100 characters. At most 20.',
        items: {
          type: 'object',
          properties: { file_id: { type: 'string' }, label: { type: 'string' } },
          required: ['file_id', 'label'],
          additionalProperties: false,
        },
      },
    },
    required: ['title', 'text'],
    additionalProperties: false,
  },
  activity: 'working',
  label: 'Saving a document',
  impl: async (a, ctx) => {
    const id = typeof a.id === 'string' && a.id.trim() !== '' ? a.id.trim() : undefined;
    const base = a.base_version === undefined || a.base_version === null ? undefined : Number(a.base_version);
    // Present fields pass through untouched, even when invalid, so saveDeliverable refuses them;
    // undefined only when the field was left out.
    const format = a.format === undefined || a.format === null ? undefined : a.format;
    const sources = a.sources === undefined || a.sources === null
      ? undefined
      : Array.isArray(a.sources)
        ? a.sources.map((s: any) => ({
          fileId: typeof s?.file_id === 'string' ? s.file_id : typeof s?.fileId === 'string' ? s.fileId : '',
          label: typeof s?.label === 'string' ? s.label : '',
        }))
        : a.sources;
    try {
      const saved = await saveDocument(ctx.userId, { id: id ?? null, baseVersion: base, title: a.title, text: a.text, format, sources: sources as any, taskId: await taskOfBot(ctx.botId), botId: ctx.botId }, ctx.origin);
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
