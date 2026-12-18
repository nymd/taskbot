import type { AutonomyActivity, CatchUpMode, MissedRun, Objective, PermissionRule, ResumePreview, ScannerSettings } from '@shared/types';
import { req as apiReq } from '../../lib/api';

/** Small client for the objectives/autonomy/scanner/permissions endpoints. Throws the response's error string on non-2xx, and also when the body is not the expected JSON (a built app answers unmatched /api GETs with index.html). */
async function req<T>(method: string, path: string, body: unknown, key: keyof T): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the server');
  }
  let data: unknown = null;
  try { data = await res.json(); } catch { /* not json */ }
  if (!res.ok) {
    const msg = data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string' ? (data as { error: string }).error : res.statusText || `Request failed (${res.status})`;
    throw new Error(msg);
  }
  if (!data || typeof data !== 'object' || !(key in (data as object))) throw new Error(`Unexpected response from ${path}`);
  return data as T;
}

export const objectivesApi = {
  list: () => req<{ objectives: Objective[] }>('GET', '/objectives', undefined, 'objectives'),
  setStatus: (id: string, status: 'active' | 'paused' | 'canceled') => req<{ objective: Objective }>('PATCH', `/objectives/${encodeURIComponent(id)}`, { status }, 'objective'),
  remove: (id: string) => req<{ ok: true }>('DELETE', `/objectives/${encodeURIComponent(id)}`, undefined, 'ok'),
};

export const autonomyApi = {
  get: () => req<{ paused: boolean; fullyPaused: boolean }>('GET', '/autonomy', undefined, 'paused'),
  set: (paused: boolean) => req<{ paused: boolean }>('PUT', '/autonomy', { paused }, 'paused'),
  activity: () => req<{ activity: AutonomyActivity[] }>('GET', '/autonomy/activity?limit=100', undefined, 'activity'),
  /** The full-pause and resume calls use the shared `req`, which keeps the status on ApiError: a 409 has to be told apart from other failures. */
  fullPause: () => apiReq<{ fullyPaused: true }>('POST', '/autonomy/full-pause'),
  resumePreview: () => apiReq<ResumePreview>('GET', '/autonomy/resume-preview'),
  resume: (run: string[], discard: string[]) => apiReq<{ fullyPaused: false }>('POST', '/autonomy/resume', { run, discard }),
};

export const missedApi = {
  list: () => apiReq<{ items: MissedRun[]; modes: Record<string, CatchUpMode> }>('GET', '/missed'),
  run: (id: string) => apiReq<{ ok: true }>('POST', `/missed/${encodeURIComponent(id)}/run`),
  skip: (id: string) => apiReq<{ ok: true }>('POST', `/missed/${encodeURIComponent(id)}/skip`),
  setMode: (routineId: string, mode: CatchUpMode) => apiReq<{ ok: true }>('PUT', `/missed/routines/${encodeURIComponent(routineId)}`, { mode }),
};

export const budgetApi = {
  get: () => req<{ perDay: number; usedToday: number }>('GET', '/autonomy-budget', undefined, 'perDay'),
  set: (perDay: number) => req<{ perDay: number; usedToday: number }>('PUT', '/autonomy-budget', { perDay }, 'perDay'),
};

export const scannerApi = {
  get: () => req<ScannerSettings>('GET', '/scanner', undefined, 'enabled'),
  set: (settings: ScannerSettings) => req<ScannerSettings>('PUT', '/scanner', settings, 'enabled'),
  now: () => req<{ started: boolean }>('POST', '/scanner/now', undefined, 'started'),
};

export const permissionsApi = {
  list: () => req<{ rules: PermissionRule[] }>('GET', '/permissions', undefined, 'rules'),
  add: (rule: { slug: string; account: string; recipient: string; mode: PermissionRule['mode']; unattended: boolean }) => req<{ rule: PermissionRule }>('POST', '/permissions', rule, 'rule'),
  remove: (id: string) => req<{ ok: true }>('DELETE', `/permissions/${encodeURIComponent(id)}`, undefined, 'ok'),
};
