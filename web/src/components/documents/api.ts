/** Client for the deliverables endpoints. Throws the response's error string on non-2xx, and also when the body is not the expected JSON (a built app answers unmatched /api GETs with index.html). */

export type DeliverableStatus = 'proposed' | 'accepted';
export type DeliverableOrigin = 'user' | 'routine' | 'self';

export interface DeliverableSummary {
  id: string;
  title: string;
  latestVersion: number;
  latestStatus: DeliverableStatus;
  updatedAt: number;
}

export interface DeliverableVersion {
  version: number;
  title: string;
  text: string;
  origin: DeliverableOrigin;
  status: DeliverableStatus;
  createdAt: number;
}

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

export const documentsApi = {
  list: () => req<{ items: DeliverableSummary[] }>('GET', '/deliverables', undefined, 'items'),
  get: (id: string) => req<{ item: DeliverableSummary; versions: DeliverableVersion[] }>('GET', `/deliverables/${encodeURIComponent(id)}`, undefined, 'versions'),
  accept: (id: string, version: number) => req<{ ok: true }>('POST', `/deliverables/${encodeURIComponent(id)}/versions/${encodeURIComponent(String(version))}/accept`, undefined, 'ok'),
  remove: (id: string) => req<{ ok: true }>('DELETE', `/deliverables/${encodeURIComponent(id)}`, undefined, 'ok'),
};