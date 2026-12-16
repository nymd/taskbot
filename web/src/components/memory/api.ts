/** Client for the shared-memory endpoints. Throws the response's error string on non-2xx, and also when the body is not the expected JSON (a built app answers unmatched /api GETs with index.html). */

export type SharedMemoryKind = 'person' | 'org' | 'project' | 'preference' | 'fact';
export type SharedMemoryStatus = 'proposed' | 'active' | 'outdated';

export const MEMORY_KINDS: SharedMemoryKind[] = ['person', 'org', 'project', 'preference', 'fact'];

export interface SharedMemory {
  id: string;
  kind: SharedMemoryKind;
  subject: string;
  text: string;
  status: SharedMemoryStatus;
  /** Bots may only propose; the user turns a proposal into an active entry. */
  proposedBy: string;
  replacesId: string | null;
  /** Set once something newer supersedes this entry. */
  stale: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface SharedMemoryDraft {
  kind: SharedMemoryKind;
  subject: string;
  text: string;
}

export type SharedMemoryPatch = Partial<SharedMemoryDraft> & { status?: SharedMemoryStatus };

export const MEMORY_STATUS_LABEL: Record<SharedMemoryStatus, string> = { proposed: 'Proposed', active: 'Active', outdated: 'Outdated' };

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

export const memoryApi = {
  list: () => req<{ memories: SharedMemory[] }>('GET', '/shared-memory', undefined, 'memories'),
  add: (draft: SharedMemoryDraft) => req<{ memory: SharedMemory }>('POST', '/shared-memory', draft, 'memory'),
  update: (id: string, patch: SharedMemoryPatch) => req<{ memory: SharedMemory }>('PATCH', `/shared-memory/${encodeURIComponent(id)}`, patch, 'memory'),
  remove: (id: string) => req<{ ok: true }>('DELETE', `/shared-memory/${encodeURIComponent(id)}`, undefined, 'ok'),
};
