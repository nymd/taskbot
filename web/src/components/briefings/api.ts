export type CommitmentStatus = 'proposed' | 'open' | 'done' | 'dropped';
/** Who owes whom: by_user = the user owes the counterparty, to_user = the counterparty owes the user. */
export type CommitmentDirection = 'by_user' | 'to_user';

export interface Commitment {
  id: string;
  direction: CommitmentDirection;
  counterparty: string;
  summary: string;
  dueAt: number | null;
  status: CommitmentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface BriefingSettings {
  morningEnabled: boolean;
  morningTime: string;
  eveningEnabled: boolean;
  eveningTime: string;
  weeklyEnabled: boolean;
  weeklyDay: number;
  weeklyTime: string;
  prepEnabled: boolean;
  prepLeadMin: number;
  conflictsEnabled: boolean;
  followupEnabled: boolean;
  timezone: string;
}

/** Small client for the commitments/briefings endpoints. Throws the response's error string on non-2xx, and also when the body is not the expected JSON (a built app answers unmatched /api GETs with index.html). */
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

export const commitmentsApi = {
  list: () => req<{ items: Commitment[] }>('GET', '/commitments', undefined, 'items'),
  add: (c: { direction: CommitmentDirection; counterparty: string; summary: string; dueAt: number | null }) => req<{ item: Commitment }>('POST', '/commitments', c, 'item'),
  setStatus: (id: string, status: CommitmentStatus) => req<{ item: Commitment }>('PATCH', `/commitments/${encodeURIComponent(id)}`, { status }, 'item'),
  remove: (id: string) => req<{ ok: true }>('DELETE', `/commitments/${encodeURIComponent(id)}`, undefined, 'ok'),
};

export const briefingsApi = {
  get: () => req<{ settings: BriefingSettings }>('GET', '/briefings/settings', undefined, 'settings'),
  set: (settings: BriefingSettings) => req<{ settings: BriefingSettings }>('PUT', '/briefings/settings', settings, 'settings'),
};