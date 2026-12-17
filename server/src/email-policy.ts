import { ITEM_SLUG_KEYS } from './permissions.js';
import { DISCOVERY_META_TOOLS, ITEM_LIST_KEYS } from './app-accounts.js';

/**
 * The owner's rule: a Bot never sends email for them. A send is blocked at the tool gate on every
 * origin, whatever a policy row, a permission rule or an "Always allow" says, and the model is told to
 * write a draft instead. `ALLOW_EMAIL_SEND=1` turns the whole rule off.
 *
 * A send is judged by its slug only. Composio's code-running and raw-API tools (workbench, remote
 * bash, proxy, ...) cannot be read for a send, so while the rule is on they are blocked outright,
 * whatever their arguments say.
 */
export const EMAIL_DRAFT_ONLY_OUTPUT =
  "Not sent: this user's rule is that you never send email for them. Prepare the mail as a draft instead (propose_email_draft while working on a task so the owner can review and press Send, otherwise GMAIL_CREATE_EMAIL_DRAFT in their mail account), then tell the user it is ready for them to review and send. Do not try to send it another way.";

export const EMAIL_COMPOSIO_RUNNER_OUTPUT =
  'Not run: this tool can run code or raw API calls, which is off while email is drafts-only. Use COMPOSIO_MULTI_EXECUTE_TOOL with a specific app tool, or your own shell for data work. Never send email.';

/** Toolkits whose mail tools this rule covers when their name carries a send. */
const SEND_TOOLKITS = ['GMAIL', 'OUTLOOK', 'GOOGLESUPER', 'MAILGUN', 'SENDGRID', 'RESEND'];
/** Toolkits whose name alone makes a send-or-reply slug a send. */
const MAIL_TOOLKITS = ['GMAIL', 'OUTLOOK', 'GOOGLESUPER'];
/** Toolkits whose send/reply/forward/campaign slugs are sends even when MAILGUN-style naming never appears. */
const SEND_VERB_TOOLKITS = ['POSTMARK', 'MAILCHIMP', 'MANDRILL', 'FRONT'];
/** Slugs that make the mailbox send by itself, blocked by exact name. */
const EXACT_SENDS = new Set([
  'GMAIL_UPDATE_VACATION_SETTINGS',
  'GOOGLESUPER_UPDATE_VACATION_SETTINGS',
  'GMAIL_UPDATE_AUTO_FORWARDING',
  'GOOGLESUPER_UPDATE_AUTO_FORWARDING',
  'GMAIL_CREATE_FILTER',
  'GOOGLESUPER_CREATE_FILTER',
  'GMAIL_UPDATE_FILTER',
  'GOOGLESUPER_UPDATE_FILTER',
  'OUTLOOK_CREATE_EMAIL_RULE',
  'OUTLOOK_UPDATE_EMAIL_RULE',
  'OUTLOOK_UPDATE_MAILBOX_SETTINGS',
]);
const READ_VERBS = new Set(['GET', 'LIST', 'SEARCH', 'FETCH', 'FIND']);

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
  const sendVerbKit = SEND_VERB_TOOLKITS.includes(t[0]);
  if (t.includes('SEND') && (starts || t.includes('EMAIL') || t.includes('EMAILS') || t.includes('MAIL'))) return true;
  if (sendVerbKit && t.length > 1 && ['SEND', 'REPLY', 'FORWARD'].includes(t[1])) return true;
  if (sendVerbKit && t[0] === 'FRONT' && (t.includes('SEND') || t.includes('REPLY') || t.includes('FORWARD')) && !t.includes('DRAFT')) return true;
  if (t[0] === 'FRONT' && t.length > 1 && t[1] === 'CREATE' && t[2] === 'MESSAGE' && t[3] === 'REPLY') return true;
  if (t[0] === 'FRONT' && s === 'FRONT_CREATE_MESSAGE') return true;
  if (mailKit && !t.includes('DRAFT') && (t.includes('REPLY') || t.includes('FORWARD'))) return true;
  return false;
}

/** Why the email rule blocks a call: a direct send, or a tool that runs code or raw API calls. */
export type EmailBlockKind = 'send' | 'runner';

function slugOf(item: any): string {
  for (const k of ITEM_SLUG_KEYS) {
    const v = item?.[k];
    // Only a real string is a slug: a number or an object must not count as readable.
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/**
 * A multi-execute call is only judged by its items when its shape can be fully read: a list key that
 * holds an array of objects, each with a non-empty string slug. Anything else — a JSON-string list, an
 * empty list, a slugless element, no list at all — is blocked as a runner: there is no safe way to run it.
 */
function multiKind(args: any): EmailBlockKind | null {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'runner';
  const present = ITEM_LIST_KEYS.filter((k) => (args as any)[k] !== undefined);
  if (!present.length) return 'runner';
  const slugs: string[] = [];
  for (const k of ITEM_LIST_KEYS) {
    const list = (args as any)[k];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length === 0) return 'runner';
    for (const el of list) {
      if (!el || typeof el !== 'object' || Array.isArray(el)) return 'runner';
      const slug = slugOf(el);
      if (!slug) return 'runner';
      slugs.push(slug.toUpperCase());
    }
  }
  let runner = false;
  for (const slug of slugs) {
    if (sendSlug(slug)) return 'send';
    // A runner inside the batch (REMOTE_WORKBENCH, PROXY_EXECUTE, a nested multi-execute, ...) is off outright.
    if (slug.startsWith('COMPOSIO_') && !DISCOVERY_META_TOOLS.has(slug)) runner = true;
  }
  return runner ? 'runner' : null;
}

/** Why the email rule blocks this call, or null when it does not block it. Read at call time. */
export function emailBlockKind(toolName: string, args: any): EmailBlockKind | null {
  if (process.env.ALLOW_EMAIL_SEND === '1') return null;
  const name = String(toolName ?? '').trim().toUpperCase();
  if (!name) return null;
  if (name === 'COMPOSIO_MULTI_EXECUTE_TOOL') return multiKind(args);
  if (sendSlug(name)) return 'send';
  if (name.startsWith('COMPOSIO_')) return DISCOVERY_META_TOOLS.has(name) ? null : 'runner';
  return null;
}

/** What the model is told, and the tool row summary, when the email rule blocks a call. */
export function emailBlock(toolName: string, args: any): { output: string; summary: string } | null {
  const kind = emailBlockKind(toolName, args);
  if (!kind) return null;
  return kind === 'send'
    ? { output: EMAIL_DRAFT_ONLY_OUTPUT, summary: 'Draft instead' }
    : { output: EMAIL_COMPOSIO_RUNNER_OUTPUT, summary: 'Not run' };
}

/** Does this call send email for the user? One send blocks the whole batch. */
export function emailSendBlocked(toolName: string, args: any): boolean {
  return emailBlockKind(toolName, args) !== null;
}

/**
 * A policy key that never gets a standing "Always allow" row while the rule is on: a send by the slug
 * rule, or a code-running COMPOSIO_* tool. A batch key keeps its row: a pure-draft batch is not blocked.
 */
export function emailKeyBlocked(slug: string): boolean {
  if (process.env.ALLOW_EMAIL_SEND === '1') return false;
  const s = String(slug ?? '').trim().toUpperCase();
  if (!s) return false;
  if (sendSlug(s)) return true;
  if (s.startsWith('COMPOSIO_') && s !== 'COMPOSIO_MULTI_EXECUTE_TOOL' && !DISCOVERY_META_TOOLS.has(s)) return true;
  return false;
}