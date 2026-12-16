import { callItems } from './permissions.js';
import { ITEM_LIST_KEYS } from './app-accounts.js';

/**
 * The owner's rule: a Bot never sends email for them. A send is blocked at the tool gate on every
 * origin, whatever a policy row, a permission rule or an "Always allow" says, and the model is told to
 * write a draft instead. `ALLOW_EMAIL_SEND=1` turns the whole rule off.
 */
export const EMAIL_DRAFT_ONLY_OUTPUT =
  "Not sent: this user's rule is that you never send email for them. Create a draft instead (for Gmail GMAIL_CREATE_EMAIL_DRAFT, with the thread id for a reply), then tell the user it is in their Drafts to review and send. Do not try to send it another way.";

/** Toolkits whose mail tools this rule covers when their name carries a send. */
const SEND_TOOLKITS = ['GMAIL', 'OUTLOOK', 'GOOGLESUPER', 'MAILGUN', 'SENDGRID', 'RESEND'];
/** Toolkits whose name alone makes a send-or-reply slug a send. */
const MAIL_TOOLKITS = ['GMAIL', 'OUTLOOK', 'GOOGLESUPER'];
/** Slugs that make the mailbox send by itself, blocked by exact name. */
const EXACT_SENDS = new Set([
  'GMAIL_UPDATE_VACATION_SETTINGS',
  'GOOGLESUPER_UPDATE_VACATION_SETTINGS',
  'GMAIL_UPDATE_AUTO_FORWARDING',
  'GOOGLESUPER_UPDATE_AUTO_FORWARDING',
]);
const READ_VERBS = new Set(['GET', 'LIST', 'SEARCH', 'FETCH', 'FIND']);
const DISCOVERY_TOOLS = new Set(['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS', 'COMPOSIO_WAIT_FOR_CONNECTIONS']);

/** A Composio meta-tool that runs code or raw API calls, so its arguments can send mail themselves. */
function isMetaRunner(name: string): boolean {
  return name.startsWith('COMPOSIO_') && name !== 'COMPOSIO_MULTI_EXECUTE_TOOL' && !DISCOVERY_TOOLS.has(name);
}

/** Is this tool slug a send? Whole `_`-separated tokens only; `SEND_AS` is a setting, not a send. */
export function sendSlug(slug: string): boolean {
  const s = String(slug ?? '').trim().toUpperCase();
  if (!s) return false;
  if (EXACT_SENDS.has(s)) return true;
  const t = s.split('_');
  if (t.length > 1 && READ_VERBS.has(t[1])) return false;
  for (let i = 0; i + 1 < t.length; i++) if (t[i] === 'SEND' && t[i + 1] === 'AS') return false;
  const starts = SEND_TOOLKITS.includes(t[0]);
  const mailKit = MAIL_TOOLKITS.includes(t[0]);
  if (t.includes('SEND') && (starts || t.includes('EMAIL') || t.includes('EMAILS') || t.includes('MAIL'))) return true;
  if (mailKit && !t.includes('DRAFT') && (t.includes('REPLY') || t.includes('FORWARD'))) return true;
  return false;
}

/** The text of an argument scan: slug-shaped words that are sends, plus the raw API shapes that send mail. */
function scanText(s: unknown): boolean {
  if (typeof s !== 'string' || !s) return false;
  if (/\bsmtplib\b/i.test(s) || /\bsendmail\b/i.test(s) || /drafts\/send/i.test(s)) return true;
  if (/messages\/[A-Za-z0-9_{}:.$-]+\/(send|reply|replyall|forward)\b/i.test(s) || /messages\/send\b/i.test(s)) return true;
  for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+/g)) if (sendSlug(m[0])) return true;
  return false;
}

/** A multi-execute call whose list keys are all arrays of objects: the shape the item parse understands. */
function parseableShape(args: any): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const present = ITEM_LIST_KEYS.filter((k) => (args as any)[k] !== undefined);
  if (!present.length) return false;
  for (const k of ITEM_LIST_KEYS) {
    const list = (args as any)[k];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return false;
    for (const el of list) if (!el || typeof el !== 'object' || Array.isArray(el)) return false;
  }
  return true;
}

function multiSend(args: any): boolean {
  if (!parseableShape(args)) return scanText(JSON.stringify(args ?? null));
  const items = callItems('COMPOSIO_MULTI_EXECUTE_TOOL', args);
  if (!items.length) return scanText(JSON.stringify(args ?? null));
  for (const it of items) {
    const slug = String(it.slug ?? '').trim().toUpperCase();
    // A slugless item cannot be judged: fall back to the argument scan over the whole call.
    if (!slug) return scanText(JSON.stringify(args ?? null));
    if (sendSlug(slug)) return true;
    // A runner inside the batch (REMOTE_WORKBENCH, PROXY_EXECUTE, ...) can send from inside its arguments.
    if (isMetaRunner(slug) && scanText(JSON.stringify(it.item ?? it.arguments ?? null))) return true;
  }
  return false;
}

/** Does this call send email for the user? One send blocks the whole batch. */
export function emailSendBlocked(toolName: string, args: any): boolean {
  if (process.env.ALLOW_EMAIL_SEND === '1') return false;
  const name = String(toolName ?? '').trim().toUpperCase();
  if (!name) return false;
  if (name === 'COMPOSIO_MULTI_EXECUTE_TOOL') return multiSend(args);
  if (sendSlug(name)) return true;
  if (isMetaRunner(name)) return scanText(JSON.stringify(args ?? null));
  return false;
}