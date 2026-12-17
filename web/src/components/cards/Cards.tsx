import { useEffect, useState } from 'react';
import type { Bot, CardBody, Row } from '@shared/types';
import { api, openPopup } from '../../lib/api';
import { useStore } from '../../store';
import { prefillComposer } from '../Composer';
import { Icon } from '../Icon';
import { ToolkitLogo } from '../ToolkitLogo';

type Card<K extends CardBody['card']> = Extract<CardBody, { card: K }>;

/** The approval card's batch key list, declared optionally here because the shared type does not carry
 *  it. When the server reports it, it holds every policy key an "always" grant would store, which is
 *  more than one for a batch: a single tool's summary would misdescribe that grant. */
type ApprovalCardBody = Card<'approval'> & { keys?: string[] };

function useBusy() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setError(null);
    try { await fn(); } catch (e) { setError((e as Error).message || 'Something went wrong'); } finally { setBusy(null); }
  };
  return { busy, error, run };
}

const prettyTool = (s: string) => s.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

/** The exact tool a policy key names, without the "@account" part: "GMAIL_SEND_EMAIL" → "Gmail send email".
 *  The toolkit prefix reads as its display name, so "GOOGLECALENDAR_CREATE_EVENT" is "Google Calendar create event". */
const describeToolKey = (key: string) => {
  const tool = key.split('@')[0];
  const m = /^(google|microsoft)(?=[A-Z_])/i.exec(tool);
  if (m) {
    const rest = tool.slice(m[1].length).split('_').map((p) => p.toLowerCase()).join(' ');
    return `${humanizeToolkit(m[1].toLowerCase())}${rest ? ` ${rest}` : ''}`;
  }
  return tool.toLowerCase().split('_').map((p, i) => (i === 0 ? p.charAt(0).toUpperCase() + p.slice(1) : p)).join(' ');
};

/** A resolved or expired card's way back: fills the composer with a request for a fresh action.
 *  It never sends by itself; the user reviews and presses send. */
function RefillButton({ botId, text, label }: { botId: string; text: string; label: string }) {
  return (
    <div className="card__actions">
      <button type="button" className="btn btn--secondary btn--grow" onClick={() => prefillComposer(botId, text)}>{label}</button>
    </div>
  );
}
const KNOWN: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', hubspot: 'HubSpot', linkedin: 'LinkedIn', youtube: 'YouTube', clickup: 'ClickUp', googledocs: 'Google Docs', googledrive: 'Google Drive', googlesheets: 'Google Sheets', googlecalendar: 'Google Calendar', googletasks: 'Google Tasks', googlemeet: 'Google Meet' };
/** "googlecalendar" → "Google Calendar", "slack" → "Slack". */
export const humanizeToolkit = (slug: string) => KNOWN[slug.toLowerCase()] ?? slug.replace(/^(google|microsoft)(?=\w)/i, '$1 ').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

// ---------------- approval ----------------

const APPROVAL_OUTCOME: Record<string, string> = { allowed: 'Allowed once', always: 'Always allowed', denied: 'Not allowed', expired: 'Expired' };

export function ApprovalCard({ row, body, noComposer }: { row: Row; body: ApprovalCardBody; noComposer?: boolean }) {
  const { busy, error, run } = useBusy();
  const [confirmingAlways, setConfirmingAlways] = useState(false);
  const pending = body.status === 'pending';
  const decide = (d: 'allow' | 'always' | 'deny') => run(d, () => api.approve(body.approvalId, d));
  const name = body.toolkit ? humanizeToolkit(body.toolkit) : prettyTool(body.tool);
  // A self ask shows the complete arguments and never grants a permanent permission.
  const self = body.origin === 'self';
  // An "always" grant stores every key of the approval, not only the named tool, so a batch that
  // covers more than one key offers no "Always allow": one tool's summary would misdescribe it.
  const batched = (body.keys?.length ?? 1) > 1;
  // A card that names no tool offers no "Always allow": a coding-agent shell ask or a read-only
  // rule ask, where the gate asks again whatever a stored row says, so there is no standing grant
  // the card could describe.
  const namesNoTool = !body.tool;
  // In a task thread the server downgrades "always" to a one-off allow, so the card does not offer it.
  const canAlways = !self && !batched && !namesNoTool && !body.truncated && body.tool !== 'delegate_coding_task' && !noComposer;
  // The policy key names the exact tool, and may name the account it is granted on: "SLUG@account".
  const [toolSlug, toolAccount] = String(body.tool ?? '').split('@');
  // The server sends the label "Always allow" offers, ready to render: it names the tool and account
  // exactly as the grant stores them. A card stored before the label existed falls back to reading the key.
  const grantLabel = body.alwaysLabel ?? `${describeToolKey(toolSlug || body.tool)}${toolAccount ? ` on the ${toolAccount} account` : ''}`;
  return (
    <div className={`card approval-card${pending ? '' : ' is-resolved'}`}>
      <div className="card__head">
        <ToolkitLogo name={name} logo={body.toolkit ? `https://logos.composio.dev/api/${body.toolkit.toLowerCase()}` : undefined} size={44} />
        <div className="card__titles">
          <div className="card__title">{body.title}</div>
          <div className="card__sub">{name}</div>
        </div>
      </div>
      {self && <div className="approval-card__self">Taskbot wants to do this on its own initiative</div>}
      {body.detail && <pre className="approval-card__detail">{body.detail}</pre>}
      {pending ? (
        <>
          {body.truncated && <div className="approval-card__truncated">This request is too long to show in full. Only allow it if you know what it does.</div>}
          <div className="card__actions">
            <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => decide('deny')}>Don't allow</button>
            {canAlways && <button type="button" className="btn btn--secondary" disabled={!!busy} aria-expanded={confirmingAlways} onClick={() => setConfirmingAlways(!confirmingAlways)}>Always allow…</button>}
            <button type="button" className="btn btn--primary" disabled={!!busy} onClick={() => decide('allow')}>Allow once</button>
          </div>
          {/* The confirmation sits below the buttons, never under the first click: a double-click on
              "Always allow…" only opens and closes it; granting needs a click on the named control. */}
          {confirmingAlways && canAlways && (
            <div className="approval-card__always">
              <div className="approval-card__always-summary">
                This adds a standing rule for {grantLabel}: every time Taskbot uses it, it acts without asking again — on all your bots, in chat, in routines and in other conversations. It does not apply to work Taskbot starts on its own; those still ask. You can review or remove it under Settings → Permissions.
              </div>
              <div className="approval-card__always-actions">
                <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => setConfirmingAlways(false)}>Cancel</button>
                <button type="button" className="btn btn--primary" disabled={!!busy} onClick={() => decide('always')}>Always allow {grantLabel}</button>
              </div>
            </div>
          )}
          {error && <div className="card__error">{error}</div>}
        </>
      ) : (
        <>
          <div className={`card__outcome is-${body.status}`}>
            <Icon name={body.status === 'denied' || body.status === 'expired' ? 'close' : 'check'} size={12} opacity={0.7} />
            {APPROVAL_OUTCOME[body.status] ?? body.status}
          </div>
          {/* An allowed approval already ran: asking again would ask for the same thing twice. */}
          {(body.status === 'denied' || body.status === 'expired') && !noComposer && (
            <RefillButton botId={row.botId} text={`Ask again: ${body.title}`} label="Ask again" />
          )}
        </>
      )}
    </div>
  );
}

// ---------------- question ----------------

export function QuestionCard({ row, body, noComposer }: { row: Row; body: Card<'question'>; noComposer?: boolean }) {
  const { busy, error, run } = useBusy();
  const pending = body.status === 'pending';
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  return (
    <div className={`card question-card${pending ? '' : ' is-resolved'}`}>
      <div className="question-card__head">
        <div className="question-card__q">{body.question}</div>
        <div className="question-card__hint">{pending ? 'Pick an option or reply in your own words' : body.status === 'dismissed' ? 'Skipped' : 'Answered'}</div>
      </div>
      <div className="question-card__options">
        {body.options.map((opt, i) => {
          const chosen = body.answer === opt;
          return (
            <button
              key={i}
              type="button"
              className={`question-option${chosen ? ' is-chosen' : ''}`}
              disabled={!pending || !!busy}
              onClick={() => run(String(i), () => api.answer(row.botId, row.seq, opt))}
            >
              <span className="question-option__key">{letters[i] ?? i + 1}</span>
              <span className="question-option__label">{opt}</span>
              {chosen && <Icon name="check" size={12} opacity={0.6} style={{ marginLeft: 'auto', marginTop: 6 }} />}
            </button>
          );
        })}
      </div>
      {pending && (
        <div className="question-card__foot">
          <button type="button" className="link-btn" disabled={!!busy} onClick={() => run('dismiss', () => api.dismiss(row.botId, row.seq))}>Skip</button>
        </div>
      )}
      {!pending && body.answer == null && !noComposer && <RefillButton botId={row.botId} text={`Ask again: ${body.question}`} label="Ask again" />}
      {error && <div className="card__error">{error}</div>}
    </div>
  );
}

// ---------------- connect ----------------

export function ConnectCard({ row, body, noComposer }: { row: Row; body: Card<'connect'>; noComposer?: boolean }) {
  const { busy, error, run } = useBusy();
  const [waiting, setWaiting] = useState(false);
  const connectionsVersion = useStore((s) => s.connectionsVersion);
  const pending = body.status === 'pending';

  // Leave the "waiting" state once the server reports a connection change or the card resolves.
  useEffect(() => { setWaiting(false); }, [connectionsVersion, body.status]);

  const connect = () => run('connect', async () => {
    const popup = openPopup('about:blank');
    try {
      const { redirectUrl } = await api.connect(body.toolkit, row.botId, row.seq, body.alias);
      if (popup) popup.location.href = redirectUrl; else window.open(redirectUrl, '_blank');
      setWaiting(true);
    } catch (e) { popup?.close(); throw e; }
  });

  return (
    <div className={`card connect-card${pending ? '' : ' is-resolved'}`}>
      <div className="card__head">
        <ToolkitLogo name={body.toolkitName} logo={body.logo} size={44} />
        <div className="card__titles">
          <div className="card__title">Connect {body.toolkitName}{body.alias ? ` (${body.alias} account)` : ''}</div>
          <div className="card__sub">{body.reason}</div>
        </div>
      </div>
      {pending ? (
        <>
          <div className="card__actions">
            <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => run('skip', () => api.dismiss(row.botId, row.seq))}>Skip</button>
            <button type="button" className="btn btn--primary" disabled={!!busy} onClick={connect}>{waiting ? 'Waiting for sign-in…' : 'Connect'}</button>
          </div>
          {error && <div className="card__error">{error}</div>}
        </>
      ) : (
        <>
          <div className={`card__outcome is-${body.status}`}>
            <Icon name={body.status === 'connected' ? 'check' : 'close'} size={12} opacity={0.7} />
            {body.status === 'connected' ? `${body.toolkitName} connected` : 'Skipped'}
          </div>
          {body.status !== 'connected' && !noComposer && <RefillButton botId={row.botId} text={`Let's try connecting ${body.toolkitName} again.`} label="Reconnect" />}
        </>
      )}
    </div>
  );
}

// ---------------- draft (screen 02) ----------------

const CHANNEL_LABEL: Record<string, string> = { email: 'Email', slack: 'Slack', message: 'Chat' };

export function DraftCard({ row, body, noComposer }: { row: Row; body: Card<'draft'>; noComposer?: boolean }) {
  const { busy, error, run } = useBusy();
  const user = useStore((s) => s.user);
  const pending = body.status === 'pending';
  const [copied, setCopied] = useState(false);
  const copy = async () => { try { await navigator.clipboard.writeText(body.text); setCopied(true); setTimeout(() => setCopied(false), 1200); } catch { /* ignore */ } };
  const handle = user?.email ? `@${user.email.split('@')[0]}` : '';
  return (
    <div className={`card draft-card${pending ? '' : ' is-resolved'}`}>
      <div className="draft-card__head">
        <span className="draft-card__tile"><Icon name="chat_filled" size={18} color="#FFFFFF" /></span>
        <div className="draft-card__titles">
          <div className="draft-card__channel">{CHANNEL_LABEL[body.channel] ?? 'Message'}</div>
          <div className="draft-card__from">{handle}</div>
        </div>
        <button type="button" className="draft-card__copy" onClick={copy} aria-label="Copy draft" title={copied ? 'Copied' : 'Copy'}>
          <Icon name={copied ? 'check' : 'copy'} size={12} opacity={0.66} />
        </button>
      </div>
      <div className="draft-card__content">
        <div className="draft-card__to">
          <span className="draft-card__to-label">To</span>
          <span className="draft-card__to-avatar">{(body.to.trim()[0] ?? '?').toUpperCase()}</span>
          <span className="draft-card__to-name">{body.to}</span>
        </div>
        {body.subject && <div className="draft-card__subject">{body.subject}</div>}
        <div className="draft-card__text">{body.text}</div>
      </div>
      {pending ? (
        <div className="draft-card__actions">
          <button type="button" className="btn btn--secondary btn--grow" disabled={!!busy} onClick={() => run('discard', () => api.approve(body.approvalId, 'deny'))}>Discard</button>
          <button type="button" className="btn btn--primary btn--grow" disabled={!!busy} onClick={() => run('send', () => api.approve(body.approvalId, 'allow'))}>Send</button>
        </div>
      ) : (
        <>
          <div className={`card__outcome is-${body.status}`} style={{ padding: '0 16px 16px' }}>
            <Icon name={body.status === 'sent' ? 'check' : 'close'} size={12} opacity={0.7} />
            {body.status === 'sent' ? 'Sent' : 'Discarded'}
          </div>
          {body.status === 'discarded' && !noComposer && <RefillButton botId={row.botId} text={`Let's draft another message to ${body.to}.`} label="Draft again" />}
        </>
      )}
      {error && <div className="card__error" style={{ padding: '0 16px 12px' }}>{error}</div>}
    </div>
  );
}

// ---------------- login ----------------

export function LoginCard({ row, body, noComposer }: { row: Row; body: Card<'login'>; noComposer?: boolean }) {
  const { busy, error, run } = useBusy();
  const open = body.status === 'open';
  const finish = (kind: 'done' | 'cancel') => run(kind, () => (kind === 'done' ? api.loginDone(body.waitId) : api.loginCancel(body.waitId)));
  return (
    <div className={`card login-card${open ? '' : ' is-resolved'}`}>
      <div className="card__head">
        <ToolkitLogo name={body.site} size={44} />
        <div className="card__titles">
          <div className="card__title">Sign in to {body.site}</div>
          {body.reason && <div className="card__sub">{body.reason}</div>}
        </div>
      </div>
      {open ? (
        <>
          <div className="card__actions">
            <a className="link-btn" href={`/?screen=${encodeURIComponent(row.botId)}`}>Take over the screen</a>
            <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => finish('cancel')}>Cancel</button>
            <button type="button" className="btn btn--primary" disabled={!!busy} onClick={() => finish('done')}>Done</button>
          </div>
          <div className="approval-card__self">Taskbot can't see or use the computer until you press Done or Cancel. Never paste a password into the chat.</div>
          {error && <div className="card__error">{error}</div>}
        </>
      ) : (
        <>
          <div className={`card__outcome is-${body.status}`}>
            <Icon name={body.status === 'done' ? 'check' : 'close'} size={12} opacity={0.7} />
            {body.status === 'done' ? 'Signed in' : 'Cancelled'}
          </div>
          {body.status === 'cancelled' && !noComposer && <RefillButton botId={row.botId} text={`Let's try signing in to ${body.site} again.`} label="Sign in again" />}
        </>
      )}
    </div>
  );
}

/** A run of cards with no message between them: one short heading naming whose work they serve,
 *  then the cards themselves. The server does not attach a job name to cards, so the heading falls
 *  back to the bot the conversation is with. A single card gets no heading; rendering it through
 *  this component keeps its state when a second card turns it into a series. */
export function CardSeries({ rows, bot, noComposer }: { rows: Row[]; bot?: Bot; noComposer?: boolean }) {
  const cards = rows.map((r) => r.body).filter((b): b is Extract<CardBody, { type: 'card' }> => b.type === 'card');
  const allResolved = cards.length > 0 && cards.every((b) => b.status !== 'pending');
  return (
    <div className="card-series">
      {rows.length >= 2 && !allResolved && <div className="card-series__head">{bot ? `${bot.name} needs your input` : 'Needs your input'}</div>}
      {rows.map((r) => <CardRow key={r.seq} row={r} noComposer={noComposer} />)}
    </div>
  );
}

export function CardRow({ row, noComposer }: { row: Row; noComposer?: boolean }) {
  const b = row.body;
  if (b.type !== 'card') return null;
  switch (b.card) {
    case 'approval': return <ApprovalCard row={row} body={b} noComposer={noComposer} />;
    case 'question': return <QuestionCard row={row} body={b} noComposer={noComposer} />;
    case 'connect': return <ConnectCard row={row} body={b} noComposer={noComposer} />;
    case 'draft': return <DraftCard row={row} body={b} noComposer={noComposer} />;
    case 'login': return <LoginCard row={row} body={b} noComposer={noComposer} />;
    default: return null;
  }
}
