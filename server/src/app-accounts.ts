import type { AppAccount } from './types.js';

export const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function validAlias(s: unknown): s is string {
  return typeof s === 'string' && ALIAS_RE.test(s);
}

export const MAX_ACCOUNTS_PER_TOOLKIT = 5;
export const MULTI_ACCOUNT = { enable: true, maxAccountsPerToolkit: 5, requireExplicitSelection: true } as const;
export const LIVE_STATUSES = ['ACTIVE', 'EXPIRED'] as const;
export const STALE_STATUSES = ['INITIALIZING', 'INITIATED', 'FAILED'] as const;

/** Map a Composio connectedAccounts.list item to an AppAccount. Never copies credentials. */
export function toAccount(item: any): AppAccount {
  const account: AppAccount = {
    id: String(item.id),
    toolkit: String(item.toolkit?.slug ?? item.toolkitSlug ?? '').toLowerCase(),
    alias: typeof item.alias === 'string' && item.alias !== '' ? item.alias : null,
    status: String(item.status ?? ''),
  };
  if (typeof item.state?.val?.displayName === 'string') account.displayName = item.state.val.displayName;
  if (typeof item.createdAt === 'string') account.createdAt = item.createdAt;
  return account;
}

export function accountLabel(a: AppAccount): string {
  return a.alias ?? a.id;
}

export function pickAccount(accounts: AppAccount[], toolkit: string, account?: string): string | undefined {
  const candidates = accounts.filter((a) => a.toolkit === toolkit && a.status === 'ACTIVE');
  const labels = candidates.length ? candidates.map(accountLabel).join(', ') : 'none';
  const want = typeof account === 'string' ? account.trim() : '';
  if (want) {
    const lower = want.toLowerCase();
    const hit = candidates.find((a) => a.alias?.toLowerCase() === lower) ?? candidates.find((a) => a.id === want);
    if (hit) return hit.id;
    throw new Error(`No ${toolkit} account "${want}". Connected: ${labels}`);
  }
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0].id;
  throw new Error(`Several ${toolkit} accounts are connected (${labels}); say which one with account.`);
}

export interface ConnectPlan {
  relabel: { id: string; alias: string }[];
  remove: string[];
  error?: { status: 400 | 409; message: string };
}

export function planConnect(accounts: AppAccount[], toolkit: string, alias?: string): ConnectPlan {
  const ofToolkit = accounts.filter((a) => a.toolkit === toolkit);
  const live = ofToolkit.filter((a) => (LIVE_STATUSES as readonly string[]).includes(a.status));
  const fail = (status: 400 | 409, message: string): ConnectPlan => ({ relabel: [], remove: [], error: { status, message } });
  if (alias !== undefined && !validAlias(alias)) return fail(400, 'Labels use a-z, 0-9, - and _ (max 32 characters).');
  if (live.length > 0 && alias === undefined) return fail(400, `Give this account a label: ${toolkit} already has an account.`);
  if (live.length >= MAX_ACCOUNTS_PER_TOOLKIT) return fail(409, `${toolkit} already has ${MAX_ACCOUNTS_PER_TOOLKIT} accounts.`);
  if (alias !== undefined && live.some((a) => a.alias === alias)) return fail(409, `${toolkit} already has an account labelled "${alias}".`);
  const remove = alias !== undefined
    ? ofToolkit.filter((a) => a.alias === alias && (STALE_STATUSES as readonly string[]).includes(a.status)).map((a) => a.id)
    : [];
  const removeSet = new Set(remove);
  const used = new Set<string>(live.map((a) => a.alias).filter((x): x is string => !!x));
  for (const a of ofToolkit) {
    if (a.alias && (STALE_STATUSES as readonly string[]).includes(a.status) && !removeSet.has(a.id)) used.add(a.alias);
  }
  if (alias !== undefined) used.add(alias);
  const relabel: { id: string; alias: string }[] = [];
  for (const a of live) {
    if (a.alias) continue;
    let n = 1;
    const label = () => (n === 1 ? 'main' : `main-${n}`);
    while (used.has(label())) n++;
    used.add(label());
    relabel.push({ id: a.id, alias: label() });
  }
  return { relabel, remove };
}

/** Composio meta-tools that only discover; they run no connected tool, so they need no approval. */
export const DISCOVERY_META_TOOLS = new Set(['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS', 'COMPOSIO_WAIT_FOR_CONNECTIONS']);

export const ITEM_LIST_KEYS = ['tools', 'tool_calls', 'actions'] as const;

/**
 * Models often put the account selector inside an item's `arguments`; Composio only reads it at the item level.
 * Returns a copy of `args` with such selectors moved up. Items that already name an account are left as they are.
 */
export function normalizeComposioArgs(name: string, args: any): any {
  if (name !== 'COMPOSIO_MULTI_EXECUTE_TOOL' || !args || typeof args !== 'object') return args;
  const key = ITEM_LIST_KEYS.find((k) => args[k] !== undefined);
  if (!key || !Array.isArray(args[key])) return args;
  let changed = false;
  const list = args[key].map((t: any) => {
    if (!t || typeof t !== 'object') return t;
    if (typeof t.account === 'string' && t.account.trim()) return t;
    const inner = t.arguments;
    if (!inner || typeof inner !== 'object' || typeof inner.account !== 'string' || !inner.account.trim()) return t;
    const { account, ...rest } = inner;
    changed = true;
    return { ...t, account: account.trim(), arguments: rest };
  });
  return changed ? { ...args, [key]: list } : args;
}

/** Inner tool calls a Composio meta-tool call would run, with the optional account selector. */
export function innerToolCalls(name: string, args: any): { slug: string; account?: string }[] {
  if (name === 'COMPOSIO_MULTI_EXECUTE_TOOL') {
    args = normalizeComposioArgs(name, args);
    const list = args?.tools ?? args?.tool_calls ?? args?.actions ?? [];
    const calls: { slug: string; account?: string }[] = [];
    for (const t of Array.isArray(list) ? list : []) {
      const slug = String(t.tool_slug ?? t.slug ?? t.name ?? t.tool ?? '');
      if (!slug) continue;
      const account = typeof t.account === 'string' ? t.account.trim() : '';
      calls.push(account ? { slug, account } : { slug });
    }
    return calls;
  }
  // Non-discovery COMPOSIO_* meta-tools (e.g. REMOTE_WORKBENCH, REMOTE_BASH_TOOL, PROXY_EXECUTE) run code or raw API calls that can reach any connected tool, so they must go through approval as themselves.
  if (name.startsWith('COMPOSIO_')) return DISCOVERY_META_TOOLS.has(name) ? [] : [{ slug: name }];
  return [{ slug: name }];
}

export function describeAccounts(accounts: AppAccount[]): string {
  const byToolkit = new Map<string, AppAccount[]>();
  for (const a of accounts) {
    if (a.status !== 'ACTIVE') continue;
    const list = byToolkit.get(a.toolkit) ?? [];
    list.push(a);
    byToolkit.set(a.toolkit, list);
  }
  const parts: string[] = [];
  for (const [toolkit, list] of byToolkit) {
    parts.push(list.length === 1 ? toolkit : `${toolkit} (accounts: ${list.map(accountLabel).join(', ')})`);
  }
  return parts.join(', ');
}

export function toolkitForTrigger(triggerSlug: string, toolkits: string[]): string {
  let best = '';
  for (const t of toolkits) {
    if (t.length > best.length && triggerSlug.toUpperCase().startsWith(`${t.toUpperCase()}_`)) best = t;
  }
  if (best) return best.toLowerCase();
  return triggerSlug.split('_')[0].toLowerCase();
}
