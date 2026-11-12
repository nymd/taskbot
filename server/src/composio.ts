import { Composio } from '@composio/core';
import { OpenAIResponsesProvider } from '@composio/openai';
import { db } from './db.js';
import { env } from './env.js';
import type { AppAccount, Toolkit } from './types.js';
import { innerToolCalls } from './app-accounts.js';

export const composio = new Composio({ apiKey: env.composioKey || 'unset', provider: new OpenAIResponsesProvider() });

export const composioEnabled = () => !!env.composioKey;

const REST = 'https://backend.composio.dev/api/v3.1';
async function rest<T = any>(path: string): Promise<T> {
  const res = await fetch(`${REST}${path}`, { headers: { 'x-api-key': env.composioKey } });
  if (!res.ok) throw new Error(`Composio ${path}: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

// ---------- catalog (user-independent, cached) ----------

type CatalogItem = Omit<Toolkit, 'connected'>;
let catalogCache: { at: number; items: CatalogItem[] } | null = null;

export async function catalog(): Promise<CatalogItem[]> {
  if (!composioEnabled()) return [];
  if (catalogCache && Date.now() - catalogCache.at < 3600_000) return catalogCache.items;
  const items: CatalogItem[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 3; page++) {
    const r = await rest<any>(`/toolkits?sort_by=usage&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const t of r.items ?? []) {
      items.push({
        slug: t.slug,
        name: t.name,
        logo: t.meta?.logo,
        description: t.meta?.description,
        categories: (t.meta?.categories ?? []).map((c: any) => c.name ?? c.id),
        managedAuth: (t.composio_managed_auth_schemes ?? []).length > 0,
        noAuth: !!t.no_auth,
      });
    }
    cursor = r.next_cursor;
    if (!cursor) break;
  }
  catalogCache = { at: Date.now(), items };
  return items;
}

export async function toolkitInfo(slug: string): Promise<CatalogItem | undefined> {
  return (await catalog()).find((t) => t.slug === slug);
}

// ---------- per-user connections ----------

export async function connectedToolkits(userId: string): Promise<Set<string>> {
  if (!composioEnabled()) return new Set();
  const r = await composio.connectedAccounts.list({ userIds: [userId], statuses: ['ACTIVE'] } as any);
  const items: any[] = (r as any).items ?? [];
  return new Set(items.map((i) => i.toolkit?.slug ?? i.toolkitSlug).filter(Boolean));
}

export async function connectionsDetail(userId: string) {
  if (!composioEnabled()) return [];
  const r = await composio.connectedAccounts.list({ userIds: [userId] } as any);
  return ((r as any).items ?? []).map((i: any) => ({ id: i.id, toolkit: i.toolkit?.slug ?? i.toolkitSlug, status: i.status }));
}

export async function disconnect(userId: string, toolkit: string) {
  for (const c of await connectionsDetail(userId)) {
    if (c.toolkit === toolkit) await composio.connectedAccounts.delete(c.id);
  }
  sessionCache.delete(userId);
}

// ---------- sessions (tool router) ----------

const sessionCache = new Map<string, any>();

export async function sessionFor(userId: string): Promise<any> {
  const cached = sessionCache.get(userId);
  if (cached) return cached;
  const row = db.prepare('SELECT session_id FROM composio_sessions WHERE user_id=?').get(userId) as any;
  let session: any;
  if (row) {
    try { session = await composio.use(row.session_id); } catch { session = null; }
  }
  if (!session) {
    session = await composio.create(userId, { manageConnections: false } as any);
    db.prepare('INSERT OR REPLACE INTO composio_sessions(user_id, session_id) VALUES (?,?)').run(userId, session.sessionId);
  }
  sessionCache.set(userId, session);
  return session;
}

/** Start a connect flow; returns the hosted Connect Link URL. */
export async function startConnect(userId: string, toolkit: string, callbackUrl: string, alias?: string): Promise<{ redirectUrl: string; connectedAccountId?: string }> {
  if (!composioEnabled()) throw new Error('Apps are off: set COMPOSIO_API_KEY');
  const session = await sessionFor(userId);
  const req = await session.authorize(toolkit, { callbackUrl });
  return { redirectUrl: req.redirectUrl, connectedAccountId: req.id };
}

/** OpenAI-Responses-format function tools for this user's Composio session (meta tools). */
export async function composioTools(userId: string): Promise<any[]> {
  if (!composioEnabled()) return [];
  try {
    const session = await sessionFor(userId);
    const tools = await session.tools();
    return Array.isArray(tools) ? tools : [];
  } catch (e) {
    console.warn('[composio] tools unavailable', (e as Error).message);
    return [];
  }
}

export async function executeComposio(userId: string, name: string, args: Record<string, unknown>) {
  if (!composioEnabled()) throw new Error('Apps are off: set COMPOSIO_API_KEY');
  const session = await sessionFor(userId);
  const r = await session.execute(name, args);
  return r as { data?: unknown; error?: unknown; resultType?: string; logId?: string };
}

/** Which inner tool slugs a Composio meta-tool call would run (for approval checks). */
export function innerToolSlugs(name: string, args: any): string[] {
  return innerToolCalls(name, args).map((c) => c.slug);
}

// ---------- multi-account connections (implemented in task 3) ----------

export interface AccountsApi {
  list(userId: string): Promise<any[]>;
  authorize(userId: string, toolkit: string, callbackUrl: string, alias?: string): Promise<{ id?: string; redirectUrl: string }>;
  setAlias(accountId: string, alias: string): Promise<void>;
  remove(accountId: string): Promise<void>;
  refresh(accountId: string, redirectUrl: string): Promise<{ redirectUrl: string }>;
}

export function setAccountsApiForTests(api: AccountsApi | null): void { /* task 3 */ }

export class AppAccountError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) { super(message); }
}

export async function listAccounts(userId: string): Promise<AppAccount[]> { throw new Error('not implemented'); }

export async function activeAccounts(userId: string): Promise<AppAccount[]> { throw new Error('not implemented'); }

export async function resolveAccount(userId: string, toolkit: string, account?: string): Promise<string | undefined> { throw new Error('not implemented'); }

export async function setAlias(userId: string, toolkit: string, accountId: string, alias: string): Promise<AppAccount> { throw new Error('not implemented'); }

export async function reconnectAccount(userId: string, toolkit: string, accountId: string, callbackUrl: string): Promise<{ redirectUrl: string }> { throw new Error('not implemented'); }

export async function disconnectAccount(userId: string, toolkit: string, accountId: string): Promise<void> { throw new Error('not implemented'); }

export function clearAccountCache(userId: string): void { /* task 3 */ }

const READ_RE = /_(GET|LIST|SEARCH|FETCH|FIND|READ|RETRIEVE|QUERY|LOOKUP|CHECK|DESCRIBE|VIEW|COUNT)(_|$)/;
export const isReadOnlySlug = (slug: string) => READ_RE.test(slug.toUpperCase());

// ---------- sign-in via Composio-managed Google (Gmail) connection ----------

export async function startGoogleLogin(provisionalUserId: string, callbackUrl: string) {
  if (!composioEnabled()) throw new Error('Apps are off: set COMPOSIO_API_KEY');
  const session = await composio.create(provisionalUserId, { manageConnections: false } as any);
  const req = await (session as any).authorize('gmail', { callbackUrl });
  return { redirectUrl: req.redirectUrl as string, connectedAccountId: req.id as string | undefined };
}

export async function googleProfile(connectedAccountId: string, userId: string): Promise<{ email: string; name?: string }> {
  const r: any = await composio.tools.proxyExecute({
    endpoint: 'https://gmail.googleapis.com/gmail/v1/users/me/profile',
    method: 'GET',
    connectedAccountId,
    userId,
  } as any);
  const data = r?.data ?? r;
  const email = data?.emailAddress ?? data?.email;
  if (!email) throw new Error(`Could not read Google profile: ${JSON.stringify(r).slice(0, 300)}`);
  return { email, name: undefined };
}

export async function deleteConnection(id: string) {
  try { await composio.connectedAccounts.delete(id); } catch { /* ignore */ }
}
