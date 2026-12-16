import { Hono } from 'hono';
import { requireUser, type AuthVars } from './lib/auth.js';
import './p1-schema.js';

export interface BriefingSettings { morningEnabled: boolean; morningTime: string; eveningEnabled: boolean; eveningTime: string; weeklyEnabled: boolean; weeklyDay: number; weeklyTime: string; prepEnabled: boolean; prepLeadMin: number; conflictsEnabled: boolean; followupEnabled: boolean; timezone: string }

export function getBriefingSettings(userId: string): BriefingSettings {
  throw new Error('not implemented');
}

export function setBriefingSettings(userId: string, patch: Partial<BriefingSettings>): BriefingSettings {
  throw new Error('not implemented');
}

export function briefingsTick(at: number): void {
  // Stub: no tick behavior yet.
}

export function initBriefings(): void {
  setInterval(() => {
    try {
      briefingsTick(Date.now());
    } catch (e: any) {
      console.warn('[briefings] tick failed:', e?.message ?? String(e));
    }
  }, 60_000).unref();
}

export const briefingsApi = new Hono<AuthVars>();
briefingsApi.use('*', requireUser);
briefingsApi.all('*', (c) => c.json({ error: 'not implemented' }, 501));