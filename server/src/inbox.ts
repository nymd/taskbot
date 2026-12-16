import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import type { InboxItem, InboxKind, InboxPriority, InboxStatus } from './types.js';

export interface NewInboxItem {
  botId?: string | null;
  kind: InboxKind;
  priority?: InboxPriority;
  title: string;
  body?: string;
  recommendation?: string;
  source?: string;
  dedupeKey?: string;
  dueAt?: number | null;
}

export function fileItem(_userId: string, input: NewInboxItem): { item: InboxItem; created: boolean } {
  const item: InboxItem = {
    id: '',
    botId: input.botId ?? null,
    kind: input.kind,
    priority: input.priority ?? 'normal',
    title: input.title,
    body: input.body ?? '',
    recommendation: input.recommendation ?? '',
    source: input.source ?? '',
    dedupeKey: input.dedupeKey ?? '',
    dueAt: input.dueAt ?? null,
    status: 'open',
    snoozedUntil: null,
    createdAt: 0,
    updatedAt: 0,
  };
  return { item, created: false };
}

export function listItems(_userId: string, _opts?: { status?: InboxStatus; limit?: number }): InboxItem[] {
  return [];
}

export function resolveByKey(_userId: string, _dedupeKey: string): void {}

export function initInbox(): void {}

/** /api/inbox: attention inbox (stub). */
export const inboxApi = new Hono<AuthVars>();
inboxApi.use('*', requireUser);
