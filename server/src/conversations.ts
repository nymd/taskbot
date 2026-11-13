import type { ConversationSummary } from './types.js';

export type ConvResult<T> = { ok: true; value: T } | { ok: false; status: 400 | 404 | 409; error: string };

export function listConversations(botId: string): ConversationSummary[] { return []; } // implemented in the next task

export function openConversation(botId: string, generation: number): ConvResult<{ generation: number }> { return { ok: false, status: 404, error: 'not found' }; } // implemented in the next task

export function deleteConversation(botId: string, generation: number): ConvResult<null> { return { ok: false, status: 404, error: 'not found' }; } // implemented in the next task
