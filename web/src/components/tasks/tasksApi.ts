import type { Task } from '@shared/types';
import { req, type AttachmentIds } from '../../lib/api';

/**
 * A task as the two-pane workspace shows it. `area` and the rest are fields the server
 * branch adds later; until then they may be absent and are treated as empty.
 */
export type WorkspaceTask = Omit<Task, 'state'> & {
  state: Task['state'] | 'ready';
  /** The bot that owns the task. Distinct from `threadBotId`, which may be a hidden thread bot. */
  botId?: string;
  area?: 'work' | 'personal' | null;
  summary?: string;
  description?: string;
  dueAt?: number | null;
  source?: 'gmail' | 'gdrive' | 'meeting' | null;
  important?: boolean;
  threadBotId?: string | null;
};

export interface TaskDraft {
  id: string;
  taskId: string;
  account: string | null;
  accountId: string | null;
  from: string | null;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  threadId: string | null;
  rev: number;
  attempt: number;
  status: 'draft' | 'sending' | 'unknown' | 'failed' | 'sent' | 'discarded';
  error: string | null;
  updatedAt: number;
}

/** True when the drafts include one written and waiting to be reviewed or sent, as on the Tasks screen. */
export function draftReady(drafts: TaskDraft[]): boolean {
  return drafts.some((d) => d.status === 'draft' || d.status === 'failed' || d.status === 'unknown');
}

export interface TaskDraftPatch {
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
}

export const tasksApi = {
  create: (title: string) => req<{ task: WorkspaceTask }>('POST', '/tasks', { title }),
  start: (id: string) => req<{ task: WorkspaceTask }>('POST', `/tasks/${encodeURIComponent(id)}/start`),
  reply: (id: string, text: string, extra?: AttachmentIds) => req<{ task: WorkspaceTask }>('POST', `/tasks/${encodeURIComponent(id)}/reply`, { text, ...extra }),
  drafts: (taskId: string) => req<{ drafts: TaskDraft[] }>('GET', `/tasks/${encodeURIComponent(taskId)}/drafts`),
  updateDraft: (id: string, rev: number, patch: TaskDraftPatch) => req<{ draft: TaskDraft }>('PATCH', `/task-drafts/${encodeURIComponent(id)}`, { rev, ...patch }),
  sendDraft: (draft: TaskDraft, checkedSent?: true) => req<{ draft: TaskDraft }>('POST', `/task-drafts/${encodeURIComponent(draft.id)}/send`, checkedSent ? { rev: draft.rev, accountId: draft.accountId, attempt: draft.attempt, checkedSent: true } : { rev: draft.rev, accountId: draft.accountId, attempt: draft.attempt }),
  discardDraft: (id: string, rev: number) => req<{ draft: TaskDraft }>('POST', `/task-drafts/${encodeURIComponent(id)}/discard`, { rev }),
};