import type { AppAccount, AppGroup, Bot, CollectionItem, ComputerState, ConversationSummary, FileInfo, LiveState, MeetingDetail, MeetingSummary, Routine, Row, Toolkit, User } from '@shared/types';

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new ApiError(res.status, msg);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export interface AppsResponse { apps: Toolkit[]; connected: string[]; categories: string[]; total: number; accounts: Record<string, AppAccount[]>; connectedApps?: Toolkit[]; groups?: AppGroup[] }

/** Attachment ids of a message or task reply; spread into the request body. */
export interface AttachmentIds { fileIds?: string[]; documentIds?: string[] }

export interface RoomMember { id: string; name: string; label: string; avatarShape: string; avatarColor: string }

export const api = {
  me: () => req<{ user: User | null; devLogin: boolean }>('GET', '/auth/me'),
  devLogin: (email: string, name?: string) => req<{ ok: true }>('POST', '/auth/dev', { email, name }),
  logout: () => req<{ ok: true }>('POST', '/auth/logout'),

  bots: () => req<{ bots: Bot[]; live: LiveState[] }>('GET', '/bots'),
  createBot: (b: Pick<Bot, 'name' | 'avatarShape' | 'avatarColor' | 'mode'>) => req<{ bot: Bot }>('POST', '/bots', b),
  markRead: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/read`),
  rows: (id: string) => req<{ generation: number; rows: Row[] }>('GET', `/bots/${id}/rows`),
  send: (id: string, text: string, extra?: AttachmentIds) => req<{ row: Row }>('POST', `/bots/${id}/messages`, { text, ...extra }),
  interrupt: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/interrupt`),
  fresh: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/fresh`),
  conversations: (id: string) => req<{ conversations: ConversationSummary[] }>('GET', `/bots/${id}/conversations`),
  openConversation: (id: string, generation: number) => req<{ ok: true; generation: number }>('POST', `/bots/${id}/conversations/${generation}/open`),
  deleteConversation: (id: string, generation: number) => req<{ ok: true }>('DELETE', `/bots/${id}/conversations/${generation}`),

  approve: (approvalId: string, decision: 'allow' | 'always' | 'deny') => req<{ ok: true }>('POST', `/approvals/${approvalId}`, { decision }),
  answer: (id: string, seq: number, answer: string) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/answer`, { answer }),
  dismiss: (id: string, seq: number) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/dismiss`),

  loginDone: (id: string) => req<{ ok: true }>('POST', `/login-waits/${encodeURIComponent(id)}/done`),
  loginCancel: (id: string) => req<{ ok: true }>('POST', `/login-waits/${encodeURIComponent(id)}/cancel`),

  deleteTask: (id: string) => req<{ ok: true }>('DELETE', `/tasks/${encodeURIComponent(id)}`),
  completeTask: (id: string) => req<{ ok: true }>('POST', `/tasks/${encodeURIComponent(id)}/done`),

  meetings: () => req<{ meetings: MeetingSummary[] }>('GET', '/meetings'),
  meeting: (id: string) => req<{ meeting: MeetingDetail }>('GET', `/meetings/${encodeURIComponent(id)}`),
  renameSpeaker: (id: string, label: string, name: string) => req<{ meeting: MeetingDetail }>('PATCH', `/meetings/${encodeURIComponent(id)}/speakers/${encodeURIComponent(label)}`, { name }),
  retryMeeting: (id: string) => req<{ ok: true }>('POST', `/meetings/${encodeURIComponent(id)}/retry`),
  deleteMeeting: (id: string) => req<{ ok: true }>('DELETE', `/meetings/${encodeURIComponent(id)}`),

  routines: (id: string) => req<{ routines: Routine[] }>('GET', `/bots/${id}/routines`),
  setRoutine: (rid: string, enabled: boolean) => req<{ routine: Routine }>('PATCH', `/routines/${rid}`, { enabled }),

  computer: () => req<{ computer: ComputerState }>('GET', '/computer'),
  ensureComputer: () => req<{ computer: ComputerState }>('POST', '/computer/ensure'),

  apps: (search = '', category = '') => req<AppsResponse>('GET', `/apps?search=${encodeURIComponent(search)}&category=${encodeURIComponent(category)}`),
  connect: (slug: string, botId?: string, seq?: number, alias?: string) => req<{ redirectUrl: string; connectedAccountId?: string }>('POST', `/apps/${slug}/connect`, { botId, seq, alias }),
  disconnect: (slug: string) => req<{ ok: true }>('DELETE', `/apps/${slug}`),
  renameAccount: (slug: string, id: string, alias: string) => req<{ account: AppAccount }>('PATCH', `/apps/${slug}/accounts/${encodeURIComponent(id)}`, { alias }),
  reconnectAccount: (slug: string, id: string) => req<{ redirectUrl: string }>('POST', `/apps/${slug}/accounts/${encodeURIComponent(id)}/reconnect`),
  disconnectAccount: (slug: string, id: string) => req<{ ok: true }>('DELETE', `/apps/${slug}/accounts/${encodeURIComponent(id)}`),

  roomMembers: (id: string) => req<{ members: RoomMember[] }>('GET', `/rooms/${id}/members`),
  setRoomMembers: (id: string, botIds: string[]) => req<{ ok: true; members: string[] }>('PUT', `/rooms/${id}/members`, { botIds }),
  createRoom: (name: string, botIds: string[]) => req<{ id: string }>('POST', '/rooms', { name, botIds }),
};

/** Uploaded files and the earlier-results collection. `upload` is multipart, so it is its own
 *  fetch without a Content-Type header (the browser sets the multipart boundary). */
export const filesApi = {
  upload: async (file: File): Promise<FileInfo> => {
    const body = new FormData();
    body.append('file', file);
    const res = await fetch('/api/files', { method: 'POST', credentials: 'include', body });
    if (!res.ok) {
      let msg = res.statusText;
      try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
      throw new ApiError(res.status, msg);
    }
    return ((await res.json()) as { file: FileInfo }).file;
  },
  get: (id: string) => req<{ file: FileInfo }>('GET', `/files/${encodeURIComponent(id)}`),
  remove: (id: string) => req<{ ok: true }>('DELETE', `/files/${encodeURIComponent(id)}`),
  collection: (q: string) => req<{ items: CollectionItem[] }>('GET', `/review/collection?q=${encodeURIComponent(q.slice(0, 200))}`),
};

/** Open a Composio redirect in a centered popup. */
export function openPopup(url: string) {
  const w = 520, h = 680;
  const left = window.screenX + (window.outerWidth - w) / 2;
  const top = window.screenY + (window.outerHeight - h) / 2;
  return window.open(url, 'taskbot-connect', `width=${w},height=${h},left=${left},top=${top}`);
}
