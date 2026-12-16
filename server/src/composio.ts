import { Composio } from '@composio/core';
import { OpenAIResponsesProvider } from '@composio/openai';
import { db } from './db.js';
import { env } from './env.js';
import type { AppAccount, Toolkit } from './types.js';
import { innerToolCalls, LIVE_STATUSES, MULTI_ACCOUNT, pickAccount, planConnect, STALE_STATUSES, toAccount, validAlias } from './app-accounts.js';
import { disableLegacyRoutinesForToolkit, disableRoutinesForAccounts } from './triggers.js';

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
  return new Set((await activeAccounts(userId)).map((a) => a.toolkit));
}

export async function connectionsDetail(userId: string) {
  if (!composioEnabled()) return [];
  return (await listAccounts(userId)).map((a) => ({ id: a.id, toolkit: a.toolkit, status: a.status }));
}

export async function disconnect(userId: string, toolkit: string) {
  await withLock(`${userId}:${toolkit}`, async () => {
    clearAccountCache(userId);
    const ids = (await listAccounts(userId)).filter((a) => a.toolkit === toolkit).map((a) => a.id);
    for (const id of ids) await accountsApi.remove(id);
    disableRoutinesForAccounts(ids);
    disableLegacyRoutinesForToolkit(userId, toolkit);
    clearAccountCache(userId);
    sessionCache.delete(userId);
  });
}

// ---------- sessions (tool router) ----------

const sessionCache = new Map<string, any>();
const updateFailures = new Map<string, number>();

export async function sessionFor(userId: string): Promise<any> {
  const cached = sessionCache.get(userId);
  if (cached) return cached;
  const row = db.prepare('SELECT session_id FROM composio_sessions WHERE user_id=?').get(userId) as any;
  let session: any;
  if (row) {
    try { session = await composio.use(row.session_id); } catch { session = null; }
  }
  if (session) {
    try {
      await session.update({ multiAccount: MULTI_ACCOUNT } as any);
      updateFailures.delete(userId);
    } catch (e: any) {
      const status: unknown = e?.status ?? e?.cause?.status ?? e?.statusCode ?? e?.cause?.statusCode;
      if (typeof status === 'number' && status >= 400 && status < 500 && status !== 409 && status !== 429) {
        updateFailures.delete(userId);
        session = null;
      } else {
        const fails = (updateFailures.get(userId) ?? 0) + 1;
        if (fails >= 3) {
          updateFailures.delete(userId);
          session = null;
        } else {
          updateFailures.set(userId, fails);
          console.warn('[composio] session update failed, will retry');
          return session;
        }
      }
    }
  }
  if (!session) {
    session = await composio.create(userId, { manageConnections: false, multiAccount: MULTI_ACCOUNT } as any);
    db.prepare('INSERT OR REPLACE INTO composio_sessions(user_id, session_id) VALUES (?,?)').run(userId, session.sessionId);
  }
  sessionCache.set(userId, session);
  return session;
}

/** Narrow a user's tool-wide always-allow rows for a toolkit to one account (tool -> tool@label). */
function narrowAlwaysAllowToAccount(userId: string, toolkit: string, label: string): void {
  db.prepare(
    `UPDATE policies SET tool = tool || '@' || ? WHERE user_id=? AND mode='always_allow' AND tool LIKE ? ESCAPE '\\' AND instr(tool,'@')=0`,
  ).run(label, userId, `${toolkit.toUpperCase()}\\_%`);
}

/** Once a toolkit really has a second live account, scope the user's tool-wide always-allow rows to the first one. */
export async function narrowAlwaysAllowForSecondAccount(userId: string, toolkit: string, newAccountId: string): Promise<void> {
  await withLock(`${userId}:${toolkit}`, async () => {
    clearAccountCache(userId);
    const live = (await listAccounts(userId)).filter((a) => a.toolkit === toolkit && (LIVE_STATUSES as readonly string[]).includes(a.status));
    if (live.length !== 2) return;
    if (!live.some((a) => a.id === newAccountId)) return;
    const other = live.find((a) => a.id !== newAccountId);
    if (!other?.alias) return;
    narrowAlwaysAllowToAccount(userId, toolkit, other.alias);
  });
}

/** Start a connect flow; returns the hosted Connect Link URL. */
export async function startConnect(userId: string, toolkit: string, callbackUrl: string, alias?: string): Promise<{ redirectUrl: string; connectedAccountId?: string }> {
  if (!composioEnabled()) throw new Error('Apps are off: set COMPOSIO_API_KEY');
  return withLock(`${userId}:${toolkit}`, async () => {
    clearAccountCache(userId);
    const accounts = await listAccounts(userId);
    const plan = planConnect(accounts, toolkit, alias);
    if (plan.error) throw new AppAccountError(plan.error.message, plan.error.status);
    for (const r of plan.relabel) await accountsApi.setAlias(r.id, r.alias, toolkit);
    for (const id of plan.remove) await accountsApi.remove(id);
    const res = await accountsApi.authorize(userId, toolkit, callbackUrl, alias);
    clearAccountCache(userId);
    return { redirectUrl: res.redirectUrl, connectedAccountId: res.id };
  });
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
  if (executeForTests) return executeForTests(userId, name, args);
  if (!composioEnabled()) throw new Error('Apps are off: set COMPOSIO_API_KEY');
  const session = await sessionFor(userId);
  const r = await session.execute(name, args);
  return r as { data?: unknown; error?: unknown; resultType?: string; logId?: string };
}

/** The Composio execute call of a turn is replaced by this function in tests (no network). */
export type ExecuteForTests = (userId: string, name: string, args: Record<string, unknown>) => Promise<{ data?: unknown; error?: unknown; resultType?: string; logId?: string }>;
let executeForTests: ExecuteForTests | null = null;
export function setComposioExecuteForTests(fn: ExecuteForTests | null): void {
  executeForTests = fn;
}

/** Which inner tool slugs a Composio meta-tool call would run (for approval checks). */
export function innerToolSlugs(name: string, args: any): string[] {
  return innerToolCalls(name, args).map((c) => c.slug);
}

// ---------- multi-account connections ----------

export interface AccountsApi {
  list(userId: string): Promise<any[]>;
  authorize(userId: string, toolkit: string, callbackUrl: string, alias?: string): Promise<{ id?: string; redirectUrl: string }>;
  setAlias(accountId: string, alias: string, toolkit?: string): Promise<void>;
  remove(accountId: string): Promise<void>;
  refresh(accountId: string, redirectUrl: string): Promise<{ redirectUrl: string }>;
}

const realAccountsApi: AccountsApi = {
  async list(userId) {
    const items: any[] = [];
    let cursor: string | undefined;
    for (;;) {
      const r: any = await composio.connectedAccounts.list({ userIds: [userId], limit: 100, ...(cursor ? { cursor } : {}) } as any);
      items.push(...((r as any)?.items ?? []));
      cursor = (r as any)?.nextCursor ?? (r as any)?.next_cursor;
      if (!cursor) break;
    }
    return items;
  },
  async authorize(userId, toolkit, callbackUrl, alias) {
    const session = await sessionFor(userId);
    const req: any = await session.authorize(toolkit, { callbackUrl, ...(alias ? { alias } : {}) });
    return { id: req.id, redirectUrl: req.redirectUrl };
  },
  async setAlias(accountId, alias, toolkit) {
    const path = `/connected_accounts/${accountId}`;
    const res = await fetch(`${REST}${path}`, {
      method: 'PATCH',
      headers: { 'x-api-key': env.composioKey, 'content-type': 'application/json' },
      body: JSON.stringify({ alias }),
    });
    if (!res.ok) {
      const text = await res.text();
      if (res.status === 400) {
        let code: unknown;
        let message = text;
        try {
          const j = JSON.parse(text);
          code = j?.error?.code ?? j?.code;
          message = String(j?.error?.message ?? j?.message ?? text);
        } catch { /* keep raw text */ }
        if (code === 600 || /already/i.test(message)) {
          throw new AppAccountError(`${toolkit ?? ''} already has an account labelled "${alias}".`.trim(), 409);
        }
      }
      throw new Error(`Composio ${path}: ${res.status} ${text}`);
    }
  },
  async remove(accountId) {
    await composio.connectedAccounts.delete(accountId);
  },
  async refresh(accountId, redirectUrl) {
    const res: any = await (composio.connectedAccounts as any).refresh(accountId, { redirectUrl });
    return { redirectUrl: res?.redirect_url ?? res?.redirectUrl ?? '' };
  },
};

let accountsApi: AccountsApi = realAccountsApi;

export function setAccountsApiForTests(api: AccountsApi | null): void {
  accountsApi = api ?? realAccountsApi;
  accountCache.clear();
  sessionCache.clear();
}

export class AppAccountError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) { super(message); }
}

const ACCOUNT_TTL_MS = 30_000;
const accountCache = new Map<string, { at: number; accounts: AppAccount[] }>();
const accountCacheGen = new Map<string, number>();

export function clearAccountCache(userId: string): void {
  accountCache.delete(userId);
  accountCacheGen.set(userId, (accountCacheGen.get(userId) ?? 0) + 1);
}

export async function listAccounts(userId: string): Promise<AppAccount[]> {
  if (!composioEnabled()) return [];
  const hit = accountCache.get(userId);
  if (hit && Date.now() - hit.at < ACCOUNT_TTL_MS) return hit.accounts;
  const gen = accountCacheGen.get(userId) ?? 0;
  const accounts = (await accountsApi.list(userId)).map(toAccount);
  if ((accountCacheGen.get(userId) ?? 0) === gen) accountCache.set(userId, { at: Date.now(), accounts });
  return accounts;
}

export async function activeAccounts(userId: string): Promise<AppAccount[]> {
  return (await listAccounts(userId)).filter((a) => a.status === 'ACTIVE');
}

export async function resolveAccount(userId: string, toolkit: string, account?: string): Promise<string | undefined> {
  return pickAccount(await listAccounts(userId), toolkit, account);
}

const locks = new Map<string, Promise<unknown>>();

export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const chain = next.then(() => {}, () => {});
  locks.set(key, chain);
  chain.finally(() => { if (locks.get(key) === chain) locks.delete(key); });
  return next;
}

async function ownedAccount(userId: string, toolkit: string, accountId: string): Promise<AppAccount> {
  clearAccountCache(userId);
  const account = (await listAccounts(userId)).find((a) => a.id === accountId && a.toolkit === toolkit);
  if (!account) throw new AppAccountError('No such account', 404);
  return account;
}

export async function setAlias(userId: string, toolkit: string, accountId: string, alias: string): Promise<AppAccount> {
  return withLock(`${userId}:${toolkit}`, async () => {
    const account = await ownedAccount(userId, toolkit, accountId);
    const want = alias.toLowerCase().trim();
    if (!validAlias(want)) throw new AppAccountError('Labels use a-z, 0-9, - and _ (max 32 characters).', 400);
    if (account.alias === want) return account;
    const taken = (await listAccounts(userId)).some(
      (a) => a.id !== account.id && a.toolkit === toolkit && (LIVE_STATUSES as readonly string[]).includes(a.status) && a.alias === want,
    );
    if (taken) throw new AppAccountError(`${toolkit} already has an account labelled "${want}".`, 409);
    const stale = (await listAccounts(userId)).filter(
      (a) => a.id !== account.id && a.toolkit === toolkit && a.alias === want && (STALE_STATUSES as readonly string[]).includes(a.status),
    );
    for (const s of stale) await accountsApi.remove(s.id);
    await accountsApi.setAlias(account.id, want, toolkit);
    clearAccountCache(userId);
    return { ...account, alias: want };
  });
}

export async function reconnectAccount(userId: string, toolkit: string, accountId: string, callbackUrl: string): Promise<{ redirectUrl: string }> {
  return withLock(`${userId}:${toolkit}`, async () => {
    const account = await ownedAccount(userId, toolkit, accountId);
    if (account.status !== 'ACTIVE' && account.status !== 'EXPIRED') throw new AppAccountError('This account cannot be reconnected.', 409);
    const res = await accountsApi.refresh(accountId, callbackUrl);
    clearAccountCache(userId);
    return { redirectUrl: res.redirectUrl };
  });
}

export async function disconnectAccount(userId: string, toolkit: string, accountId: string): Promise<void> {
  return withLock(`${userId}:${toolkit}`, async () => {
    await ownedAccount(userId, toolkit, accountId);
    await accountsApi.remove(accountId);
    disableRoutinesForAccounts([accountId]);
    clearAccountCache(userId);
    sessionCache.delete(userId);
  });
}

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
