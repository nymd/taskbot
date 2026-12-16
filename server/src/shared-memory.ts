import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import './p1-schema.js';

export type MemoryKind = 'person' | 'org' | 'project' | 'preference' | 'fact';
export type MemoryStatus = 'active' | 'proposed' | 'outdated';
export interface SharedMemory { id: string; kind: MemoryKind; subject: string; text: string; status: MemoryStatus; replacesId: string | null; createdAt: number; updatedAt: number; stale: boolean }
export interface SharedMemoryInput { kind: MemoryKind; subject?: string; text: string; replacesId?: string | null; sourceBotId?: string | null }
export interface SharedMemoryPatch { kind?: MemoryKind; subject?: string; text?: string; status?: MemoryStatus }

export function listShared(userId: string, status?: MemoryStatus): SharedMemory[] {
  throw new Error('not implemented');
}

export function saveShared(userId: string, input: SharedMemoryInput, status: MemoryStatus): SharedMemory {
  throw new Error('not implemented');
}

export function updateShared(userId: string, id: string, patch: SharedMemoryPatch): SharedMemory | null {
  throw new Error('not implemented');
}

export function deleteShared(userId: string, id: string): boolean {
  throw new Error('not implemented');
}

export function sharedForPrompt(userId: string): string[] {
  return [];
}

export function sharedMemoryTick(): void {
  // Stub: no tick behavior yet.
}

export function initSharedMemory(): void {
  setInterval(() => {
    try {
      sharedMemoryTick();
    } catch (e: any) {
      console.warn('[shared-memory] tick failed:', e?.message ?? String(e));
    }
  }, 60_000).unref();
}

export const sharedMemoryApi = new Hono<AuthVars>();
sharedMemoryApi.use('*', requireUser);
sharedMemoryApi.all('*', (c) => c.json({ error: 'not implemented' }, 501));