import type { ToolDef } from './tools.js';
import { fileItem } from '../inbox.js';
import { channelScopeOf } from '../channels.js';
import type { InboxKind, InboxPriority } from '../types.js';

const KINDS: InboxKind[] = ['decision', 'finding', 'problem', 'commitment', 'opportunity', 'followup'];
const PRIORITIES: InboxPriority[] = ['urgent', 'normal', 'low'];
const isKind = (v: unknown): v is InboxKind => typeof v === 'string' && (KINDS as string[]).includes(v);
const isPriority = (v: unknown): v is InboxPriority => typeof v === 'string' && (PRIORITIES as string[]).includes(v);

const fileFinding: ToolDef = {
  name: 'file_finding',
  description:
    'Put something in the user\'s "Needs you" inbox so they see it later. Use it for anything the user should see or decide when they are back, instead of hoping they read it in chat. Always give a stable dedupe_key for the underlying matter (e.g. an email thread id or a document id) so a follow-up updates the same entry. Include a recommendation when the user has to decide. Reserve priority "urgent" for things that hurt if they go unseen today.',
  parameters: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: KINDS },
      priority: { type: 'string', enum: PRIORITIES },
      title: { type: 'string' },
      body: { type: 'string' },
      recommendation: { type: 'string' },
      source: { type: 'string' },
      dedupe_key: { type: 'string' },
      due_at: { type: 'string' },
      area: { type: 'string', enum: ['work', 'personal'] },
    },
    required: ['kind', 'title'],
    additionalProperties: false,
  },
  activity: 'working',
  label: 'Noting something for you',
  impl: async (a, ctx) => {
    if (typeof a.title !== 'string' || !a.title.trim()) return { output: 'file_finding needs a title', summary: 'Nothing noted' };
    if (!isKind(a.kind)) return { output: `file_finding needs a kind of ${KINDS.join(', ')}`, summary: 'Nothing noted' };
    const priority = a.priority === undefined || a.priority === null ? 'normal' : a.priority;
    if (!isPriority(priority)) return { output: `file_finding needs a priority of ${PRIORITIES.join(', ')}`, summary: 'Nothing noted' };
    // The approval inbox owns its own items: a finding may not collide with an approval's source or dedupe key.
    const source = typeof a.source === 'string' ? a.source.trim().toLowerCase() : '';
    const dedupeKey = typeof a.dedupe_key === 'string' ? a.dedupe_key.trim().toLowerCase() : '';
    if (source === 'approval' || dedupeKey.startsWith('approval:')) return { output: 'file_finding cannot use the reserved source "approval" or a dedupe_key starting with "approval:": those belong to the approval inbox.', summary: 'Nothing noted' };
    if (dedupeKey.startsWith('channel:')) return { output: 'file_finding cannot use a dedupe_key starting with "channel:": that prefix belongs to a channel and is added automatically.', summary: 'Nothing noted' };
    const channel = channelScopeOf(ctx.botId);
    const storedKey = typeof a.dedupe_key === 'string' && channel ? `channel:${channel}:${dedupeKey}` : typeof a.dedupe_key === 'string' ? a.dedupe_key : undefined;
    let dueAt: number | null | undefined;
    if (a.due_at !== undefined && a.due_at !== null && a.due_at !== '') {
      const n = typeof a.due_at === 'string' ? Date.parse(a.due_at) : NaN;
      if (!Number.isFinite(n)) return { output: 'file_finding could not read due_at: use an ISO 8601 date', summary: 'Nothing noted' };
      dueAt = n;
    }
    const { item, created } = fileItem(ctx.userId, {
      botId: ctx.botId,
      kind: a.kind,
      priority,
      title: a.title,
      body: typeof a.body === 'string' ? a.body : undefined,
      recommendation: typeof a.recommendation === 'string' ? a.recommendation : undefined,
      source: typeof a.source === 'string' ? a.source : undefined,
      dedupeKey: storedKey,
      dueAt,
      area: a.area === 'work' || a.area === 'personal' ? a.area : undefined,
    });
    return { output: JSON.stringify({ ok: true, id: item.id, created }), summary: created ? 'Noted for you' : 'Updated what you already had' };
  },
};

/** The inbox tools appended to the agent's tool list. */
export const INBOX_TOOLS: ToolDef[] = [fileFinding];
