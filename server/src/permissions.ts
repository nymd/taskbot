import { Hono } from 'hono';
import { requireCookieUser, requireUser, type AuthVars } from './lib/auth.js';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import type { PermissionRule } from './types.js';
import type { Origin } from './agent/origin.js';
import { normalizeComposioArgs, ITEM_LIST_KEYS } from './app-accounts.js';

/** /api/permissions: standing permission rules scoped by tool, account and recipient. */
export const permissionsApi = new Hono<AuthVars>();
permissionsApi.use('*', requireUser);

const SLUG_RE = /^[A-Z0-9_]+\*?$/;
const MODES = new Set(['always_allow', 'needs_approval', 'blocked']);
const MAX_RULES = 200;

/** A whole string is one bare address or `display <addr>` with nothing after `>`; anything else is null. */
export function parseAddress(s: string): string | null {
  if (typeof s !== 'string') return null;
  const t = s.trim();
  const ADDR = /^[^\s@<>",;]+@[^\s@<>",;]+$/;
  if (ADDR.test(t)) return /[^\x20-\x7E]/.test(t) ? null : t.toLowerCase();
  const m = /^([^<>@\"",;]*)\s*<([^<>@\"",;]+@[^<>@\"",;]+)>$/.exec(t);
  if (!m) return null;
  const display = m[1].trim();
  if (/[<>@\"",;]/.test(display)) return null;
  if (!ADDR.test(m[2])) return null;
  if (/[^\x20-\x7E]/.test(m[2])) return null;
  return m[2].toLowerCase();
}

const DEST_KEYS = ['to', 'cc', 'bcc', 'recipient_email', 'extra_recipients'];
const EXTRA_KEYS = new Set(['subject', 'body', 'is_html', 'user_id']);

/** Recipient addresses of a call, only when the shape is fully understood: null otherwise. */
export function recipientsForAllow(args: unknown): string[] | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const out: string[] = [];
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    const key = k.toLowerCase();
    if (DEST_KEYS.includes(key)) {
      if (v === null || v === undefined) continue;
      if (typeof v === 'string') {
        for (const piece of v.split(',')) {
          const p = piece.trim();
          if (!p) continue;
          const addr = parseAddress(p);
          if (!addr) return null;
          out.push(addr);
        }
      } else if (Array.isArray(v)) {
        for (const piece of v) {
          if (typeof piece !== 'string') return null;
          const p = piece.trim();
          if (!p) continue;
          const addr = parseAddress(p);
          if (!addr) return null;
          out.push(addr);
        }
      } else return null;
    } else if (EXTRA_KEYS.has(key)) {
      if (key === 'subject' && (typeof v !== 'string' || /[\r\n]/.test(v))) return null;
      if (key === 'body' && typeof v !== 'string') return null;
      if (key === 'is_html' && typeof v !== 'boolean') return null;
      if (key === 'user_id' && v !== 'me') return null;
    } else return null;
  }
  return out.length ? out : null;
}

/** Every email-like substring of a value, lowercased: for block/ask matching, which must be generous. */
export function recipientsMentioned(args: unknown): string[] {
  const found: string[] = [];
  const walk = (v: any): void => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(/[^\s@<>",;:]+@[^\s@<>",;:]+/g)) found.push(m[0].toLowerCase());
    } else if (Array.isArray(v)) {
      for (const x of v) walk(x);
    } else if (v && typeof v === 'object') {
      for (const x of Object.values(v)) walk(x);
    }
  };
  walk(args);
  return found;
}

/** A stored rule as the decision functions see it. */
export interface Rule { slug: string; account: string; recipient: string; mode: 'always_allow' | 'needs_approval' | 'blocked'; unattended: boolean }

const DISCOVERY = new Set(['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS']);
export const ITEM_SLUG_KEYS = ['tool_slug', 'slug', 'name', 'tool'];

/** Rule items of a call, gathered from EVERY array under the three list keys; slugless items keep an empty slug.
 *  `item` is the untouched original object of a batch element, so matching never drops keys the rebuild omits. */
export function callItems(name: string, args: any): { slug: string; account?: string; arguments: any; item: any }[] {
  if (name === 'COMPOSIO_MULTI_EXECUTE_TOOL') {
    let norm: any = args;
    try { norm = normalizeComposioArgs(name, args); } catch { norm = args; }
    const out: { slug: string; account?: string; arguments: any; item: any }[] = [];
    if (norm && typeof norm === 'object') {
      for (const k of ITEM_LIST_KEYS) {
        const list = norm[k];
        if (!Array.isArray(list)) continue;
        for (const t of list) {
          if (!t || typeof t !== 'object') continue;
          let slug = '';
          for (const sk of ITEM_SLUG_KEYS) {
            if (t[sk] !== undefined && t[sk] !== null && String(t[sk]).trim()) { slug = String(t[sk]).trim(); break; }
          }
          const account = typeof t.account === 'string' && t.account.trim() ? t.account.trim() : undefined;
          out.push({ slug, ...(account ? { account } : {}), arguments: t.arguments, item: t });
        }
      }
    }
    return out;
  }
  const account = typeof (args as any)?.account === 'string' && (args as any).account.trim() ? (args as any).account.trim() : undefined;
  return [{ slug: String(name).toUpperCase(), ...(account ? { account } : {}), arguments: args, item: args }];
}

/** The exact shape an allow requires: one non-empty list, every element tool_slug-only with object arguments. */
function allowItems(name: string, args: any): { slug: string; account?: string; arguments: any }[] | null {
  if (name !== 'COMPOSIO_MULTI_EXECUTE_TOOL') return null; // a direct call is never well-formed for allow
  let norm: any = args;
  try { norm = normalizeComposioArgs(name, args); } catch { return null; }
  if (!norm || typeof norm !== 'object') return null;
  const present = ITEM_LIST_KEYS.filter((k) => norm[k] !== undefined);
  if (present.length !== 1) return null;
  const list = norm[present[0]];
  if (!Array.isArray(list) || !list.length) return null;
  const out: { slug: string; account?: string; arguments: any }[] = [];
  for (const t of list) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
    if (typeof t.tool_slug !== 'string' || !t.tool_slug.trim()) return null;
    if (t.slug !== undefined || t.name !== undefined || t.tool !== undefined || t.args !== undefined) return null;
    if (!t.arguments || typeof t.arguments !== 'object' || Array.isArray(t.arguments)) return null;
    const account = typeof t.account === 'string' && t.account.trim() ? t.account.trim() : undefined;
    out.push({ slug: t.tool_slug.trim(), ...(account ? { account } : {}), arguments: t.arguments });
  }
  return out;
}

function slugMatches(ruleSlug: string, itemSlug: string): boolean {
  const s = itemSlug.toUpperCase();
  const rule = ruleSlug.toUpperCase();
  if (!s) return false;
  if (rule.endsWith('*')) {
    const prefix = rule.slice(0, -1);
    if (!prefix.endsWith('_')) return false; // the * must come after an underscore: GMAIL_* never means GMAILSEND*
    return s.startsWith(prefix);
  }
  return s === rule;
}

/** A block/ask rule matches the item when slug, recipient scope and (narrowed) account all let it through. */
function restricts(r: Rule, item: { slug: string; account?: string; item: any }): boolean {
  if (!slugMatches(r.slug, item.slug)) return false;
  // The account never narrows a block or ask (it can be spelled as alias, id or omitted), except when
  // the rule names an account and the item names a different literal (non-id) account.
  if (r.account !== '*') {
    const a = item.account;
    if (a !== undefined && !r.account.startsWith('ca_') && !a.trim().toLowerCase().startsWith('ca_') && a.trim().toLowerCase() !== r.account) return false;
  }
  // The rule's recipient as a substring of the lowercased JSON text of the ORIGINAL item, keys included,
  // so an unrelated email in the call cannot switch the rule off; recipient * matches anything.
  if (r.recipient !== '*' && !JSON.stringify(item.item ?? item).toLowerCase().includes(r.recipient)) return false;
  return true;
}

/** An allow rule matches only a fully understood, unambiguous single-tool batch item addressed exactly to the rule's recipient. */
function permits(r: Rule, item: { slug: string; account?: string; arguments: any }, wellFormed: boolean, origin: Origin): boolean {
  if (r.recipient === '*' || r.slug.includes('*')) return false;
  if (!wellFormed) return false;
  if (r.mode !== 'always_allow') return false;
  if (r.slug.toUpperCase() !== item.slug.toUpperCase()) return false;
  if (item.slug.toUpperCase().startsWith('COMPOSIO')) return false;
  if (r.account !== '*' && item.account === undefined) return false;
  if (r.account !== '*' && item.account !== undefined && item.account.trim().toLowerCase() !== r.account) return false;
  if (origin === 'self' && !r.unattended) return false;
  const rc = recipientsForAllow(item.arguments);
  if (!rc || !rc.length) return false;
  return rc.every((x) => x === r.recipient);
}

export interface RuleDecision { decision: 'allow' | 'ask' | 'block'; slugs: string[] }

/** The decision the user's standing rules give this call; null when they say nothing (or the tool is built-in/discovery). */
export function ruleDecision(userId: string, origin: Origin, toolName: string, args: any, isBuiltin?: (name: string) => boolean): RuleDecision | null {
  const rows = db.prepare('SELECT slug, account, recipient, mode, unattended FROM permission_rules WHERE user_id=?').all(userId) as any[];
  if (!rows.length) return null;
  // Built-ins and discovery tools are never rule-scoped, checked here on the real path (not just when
  // the caller supplies a callback).
  if (DISCOVERY.has(toolName) || (isBuiltin ? isBuiltin(toolName) : false)) return null;
  const rules: Rule[] = rows.map((r) => ({ slug: String(r.slug).toUpperCase(), account: String(r.account).toLowerCase(), recipient: String(r.recipient).toLowerCase(), mode: r.mode, unattended: !!r.unattended }));
  const items = callItems(toolName, args);
  if (!items.length) return null;
  const wf = allowItems(toolName, args);
  const blocked = rules.filter((r) => r.mode === 'blocked' && items.some((it) => restricts(r, it)));
  if (blocked.length) return { decision: 'block', slugs: [] };
  const askSlugs = new Set<string>();
  let asked = false;
  for (const r of rules) {
    if (r.mode !== 'needs_approval') continue;
    for (const it of items) {
      if (restricts(r, it)) { asked = true; askSlugs.add(it.slug.toUpperCase()); }
    }
  }
  if (asked) return { decision: 'ask', slugs: [...askSlugs] };
  const allowRules = rules.filter((r) => r.mode === 'always_allow');
  if (allowRules.length && items.every((it) => allowRules.some((r) => permits(r, it, wf !== null, origin)))) {
    return { decision: 'allow', slugs: [] };
  }
  return null;
}

function toRule(r: any): PermissionRule {
  return { id: r.id, slug: r.slug, account: r.account, recipient: r.recipient, mode: r.mode, unattended: !!r.unattended, createdAt: r.created_at };
}

permissionsApi.get('/', (c) => {
  const rows = db.prepare('SELECT * FROM permission_rules WHERE user_id=? ORDER BY created_at, id').all(c.get('user').id) as any[];
  return c.json({ rules: rows.map(toRule) });
});

permissionsApi.post('/', requireCookieUser, async (c) => {
  const user = c.get('user');
  let b: any;
  try { b = await c.req.json(); } catch { return c.json({ error: 'invalid body' }, 400); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return c.json({ error: 'invalid body' }, 400);
  const { slug, account, recipient, mode, unattended } = b;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return c.json({ error: 'slug must be uppercase letters, digits and underscores, with a trailing * allowed only after an underscore' }, 400);
  const acct = typeof account === 'string' ? account.trim() : account;
  const rcpt = typeof recipient === 'string' ? recipient.trim() : recipient;
  if (typeof acct !== 'string' || !((acct === '*' ? true : acct.length > 0 && acct.length <= 320))) return c.json({ error: 'account must be * or a non-empty string up to 320 characters' }, 400);
  if (typeof rcpt !== 'string' || !((rcpt === '*' ? true : rcpt.length > 0 && rcpt.length <= 320))) return c.json({ error: 'recipient must be * or a non-empty string up to 320 characters' }, 400);
  if (typeof mode !== 'string' || !MODES.has(mode)) return c.json({ error: 'mode must be always_allow, needs_approval or blocked' }, 400);
  if (typeof unattended !== 'boolean') return c.json({ error: 'unattended must be a boolean' }, 400);
  if (mode === 'always_allow' && (slug.includes('*') || slug.toUpperCase().startsWith('COMPOSIO') || rcpt === '*')) {
    return c.json({ error: 'an always_allow rule needs a full slug (no *), a non-COMPOSIO slug and a literal recipient' }, 400);
  }
  const stored: PermissionRule = {
    id: '',
    slug: slug.toUpperCase(),
    account: acct === '*' ? '*' : acct.toLowerCase(),
    recipient: rcpt === '*' ? '*' : rcpt.toLowerCase(),
    mode: mode as PermissionRule['mode'],
    unattended,
    createdAt: now(),
  };
  if ((db.prepare('SELECT COUNT(*) AS n FROM permission_rules WHERE user_id=?').get(user.id) as any).n >= MAX_RULES) {
    return c.json({ error: `at most ${MAX_RULES} rules per user` }, 400);
  }
  stored.id = newId('pr');
  db.prepare('INSERT INTO permission_rules(id,user_id,slug,account,recipient,mode,unattended,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(stored.id, user.id, stored.slug, stored.account, stored.recipient, stored.mode, stored.unattended ? 1 : 0, stored.createdAt);
  return c.json({ rule: stored });
});

permissionsApi.delete('/:id', requireCookieUser, (c) => {
  const user = c.get('user');
  const r = db.prepare('DELETE FROM permission_rules WHERE id=? AND user_id=?').run(c.req.param('id'), user.id);
  if (!r.changes) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});
