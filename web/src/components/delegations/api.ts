export type DelegationExecutor = 'subagent' | 'claude-code' | 'codex';
export type DelegationStatus = 'waiting' | 'running' | 'review' | 'accepted' | 'rejected' | 'failed';

export interface Delegation {
  id: string;
  executor: DelegationExecutor;
  project: string;
  brief: string;
  dependsOn: string[];
  status: DelegationStatus;
  result: string;
  startedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** Small client for the delegations endpoints. Throws the response's error string on non-2xx, and also when the body is not the expected JSON (a built app answers unmatched /api GETs with index.html). */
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

export const delegationsApi = {
  list: () => req<{ items: Delegation[] }>('GET', '/delegations', undefined, 'items'),
  accept: (id: string) => req<{ item: Delegation }>('POST', `/delegations/${encodeURIComponent(id)}/accept`, undefined, 'item'),
  reject: (id: string) => req<{ item: Delegation }>('POST', `/delegations/${encodeURIComponent(id)}/reject`, undefined, 'item'),
  cancel: (id: string) => req<{ item: Delegation }>('POST', `/delegations/${encodeURIComponent(id)}/cancel`, undefined, 'item'),
};