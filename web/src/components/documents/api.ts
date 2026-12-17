/** Client for the deliverables and review-collection endpoints. Throws ApiError(status, message) on non-2xx — so a 409 stale base_version is told apart from a 400 — and also when the body is not the expected JSON (a built app answers unmatched /api GETs with index.html). */

import { ApiError } from '../../lib/api';
import type { CollectionItem } from '@shared/types';

export type DeliverableStatus = 'proposed' | 'accepted';
export type DeliverableOrigin = 'user' | 'routine' | 'self';
export type DeliverableFormat = 'markdown' | 'csv';

export interface DocSource {
  fileId: string;
  label: string;
}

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
  format: DeliverableFormat;
  sources: DocSource[];
  createdAt: number;
}

export interface DeliverableDetail {
  item: DeliverableSummary;
  versions: DeliverableVersion[];
}

export interface SavedVersion {
  id: string;
  version: number;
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
    throw new ApiError(0, 'Could not reach the server');
  }
  let data: unknown = null;
  try { data = await res.json(); } catch { /* not json */ }
  if (!res.ok) {
    const msg = data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string' ? (data as { error: string }).error : res.statusText || `Request failed (${res.status})`;
    throw new ApiError(res.status, msg);
  }
  if (!data || typeof data !== 'object' || !(key in (data as object))) throw new ApiError(res.status, `Unexpected response from ${path}`);
  return data as T;
}

export const documentsApi = {
  list: () => req<{ items: DeliverableSummary[] }>('GET', '/deliverables', undefined, 'items'),
  get: (id: string) => req<DeliverableDetail>('GET', `/deliverables/${encodeURIComponent(id)}`, undefined, 'versions'),
  edit: (id: string, baseVersion: number, title: string, text: string) => req<SavedVersion>('POST', `/deliverables/${encodeURIComponent(id)}/versions`, { baseVersion, title, text }, 'version'),
  restore: (id: string, version: number, baseVersion: number) => req<SavedVersion>('POST', `/deliverables/${encodeURIComponent(id)}/versions/${encodeURIComponent(String(version))}/restore`, { baseVersion }, 'version'),
  accept: (id: string, version: number) => req<{ ok: true }>('POST', `/deliverables/${encodeURIComponent(id)}/versions/${encodeURIComponent(String(version))}/accept`, undefined, 'ok'),
  remove: (id: string) => req<{ ok: true }>('DELETE', `/deliverables/${encodeURIComponent(id)}`, undefined, 'ok'),
  collection: (q: string) => req<{ items: CollectionItem[] }>('GET', `/review/collection?q=${encodeURIComponent(q)}`, undefined, 'items'),
};