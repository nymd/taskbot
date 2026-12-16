import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import './p1-schema.js';

export type CommitmentDirection = 'by_user' | 'to_user';
export type CommitmentStatus = 'proposed' | 'open' | 'done' | 'dropped';
export interface Commitment { id: string; direction: CommitmentDirection; counterparty: string; summary: string; dueAt: number | null; status: CommitmentStatus; createdAt: number; updatedAt: number }
export interface CommitmentInput { direction: CommitmentDirection; counterparty?: string; summary: string; dueAt?: number | null; botId?: string | null }
export interface CommitmentPatch { direction?: CommitmentDirection; counterparty?: string; summary?: string; dueAt?: number | null; status?: CommitmentStatus }

export function listCommitments(userId: string, status?: CommitmentStatus): Commitment[] {
  throw new Error('not implemented');
}

export function createCommitment(userId: string, input: CommitmentInput, status: CommitmentStatus): Commitment {
  throw new Error('not implemented');
}

export function updateCommitment(userId: string, id: string, patch: CommitmentPatch): Commitment | null {
  throw new Error('not implemented');
}

export function deleteCommitment(userId: string, id: string): boolean {
  throw new Error('not implemented');
}

export function commitmentsTick(at: number): void {
  // Stub: no tick behavior yet.
}

export function initCommitments(): void {
  setInterval(() => {
    try {
      commitmentsTick(Date.now());
    } catch (e: any) {
      console.warn('[commitments] tick failed:', e?.message ?? String(e));
    }
  }, 60_000).unref();
}

export const commitmentsApi = new Hono<AuthVars>();
commitmentsApi.use('*', requireUser);
commitmentsApi.all('*', (c) => c.json({ error: 'not implemented' }, 501));