import type { InboxItem, InboxSettings } from '@shared/types';

export class InboxApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function req<T>(method: string, path: string, body?: unknown, key?: keyof T): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data: unknown = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const msg = data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string' ? (data as { error: string }).error : res.statusText;
    throw new InboxApiError(res.status, msg || res.statusText);
  }
  if (key !== undefined && (data === null || typeof data !== 'object' || !(key in data))) {
    throw new InboxApiError(res.status, `Unexpected response from ${path}`);
  }
  return data as T;
}

export interface ApprovalRecord {
  id: string;
  botId: string;
  status: 'pending' | 'allowed' | 'always' | 'denied' | 'expired';
  origin: 'user' | 'routine' | 'self';
  title: string;
  tool: string;
  detail: string;
  paused: boolean;
}

export const inboxApi = {
  list: () => req<{ items: InboxItem[] }>('GET', '/inbox?status=open', undefined, 'items'),
  approval: (id: string) => req<{ approval: ApprovalRecord }>('GET', `/approvals/${encodeURIComponent(id)}`, undefined, 'approval'),
  update: (id: string, p: { status: InboxItem['status']; snoozedUntil?: number }) => req<{ item: InboxItem }>('PATCH', `/inbox/${encodeURIComponent(id)}`, p, 'item'),
  settings: () => req<InboxSettings>('GET', '/inbox/settings'),
  saveSettings: (s: InboxSettings) => req<InboxSettings>('PUT', '/inbox/settings', s),
  pushKey: () => req<{ publicKey: string }>('GET', '/push/key', undefined, 'publicKey'),
  pushSubscribe: (endpoint: string) => req<{ ok: true }>('POST', '/push/subscribe', { endpoint }, 'ok'),
  pushUnsubscribe: (endpoint: string) => req<{ ok: true }>('DELETE', '/push/subscribe', { endpoint }, 'ok'),
};
