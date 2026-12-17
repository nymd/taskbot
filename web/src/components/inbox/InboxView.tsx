import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Bot, InboxItem, InboxPriority, InboxSettings } from '@shared/types';
import { relativeShort, clock } from '../../lib/time';
import { useConfigUI, useVersion } from '../../configStore';
import { useFormFactor, useStore } from '../../store';
import { AreaTag, areaOf } from '../AreaTag';
import { AREA_FILTER_LABEL, AreaFilter, AreaFilterBar, matchesAreaFilter, useAreaFilter } from '../areaFilter';
import { Glyph } from '../config/glyphs';
import { Icon } from '../Icon';
import { Switch, shortDate } from '../config/ui';
import { inboxApi } from './inboxApi';
import { ApprovalInline } from './ApprovalInline';
import { useChannels } from '../channels/channelsStore';
import '../config/ui';
import './inbox.css';

function openChannel(id: string) {
  const st = useStore.getState();
  st.set({ mobilePane: 'chat' });
  useConfigUI.getState().setView('channel');
  useChannels.getState().select(id);
}

const KIND_LABEL: Record<InboxItem['kind'], string> = {
  decision: 'Decision',
  finding: 'Finding',
  problem: 'Problem',
  commitment: 'Commitment',
  opportunity: 'Opportunity',
  followup: 'Follow-up',
};

const GROUPS: { priority: InboxPriority; label: string }[] = [
  { priority: 'urgent', label: 'Urgent' },
  { priority: 'normal', label: 'Normal' },
  { priority: 'low', label: 'Low' },
];

/**
 * Only purely informational briefings go to Updates. Everything that asks for a decision stays on top: a
 * self approval, an unanswered request, a blocked objective, a problem a bot files (interrupted, stalled,
 * connection needs reconnecting), a due commitment, a delegation review and a bot's own drafts, questions
 * and reviews filed through file_finding. The server has no "is this a decision" flag, so the client reads
 * the item's kind, source and dedupe key; the allowlist below errs toward the top when unsure.
 */
function asksForDecision(i: InboxItem): boolean {
  if (i.source === 'approval' || i.source === 'approval-expired') return true;
  if (i.source === 'objective' && i.kind === 'problem') return true;
  if (i.source === 'reliability' || i.source === 'connection' || i.source === 'commitment' || i.source === 'delegation') return true;
  if (i.kind === 'decision') return !i.dedupeKey.startsWith('approval-expired:');
  if (i.kind === 'problem' || i.kind === 'commitment') return true;
  if ((i.kind === 'finding' || i.kind === 'followup' || i.kind === 'opportunity') && i.dedupeKey.startsWith('briefing:')) return false;
  if (i.kind === 'finding' || i.kind === 'followup' || i.kind === 'opportunity') return true;
  return false;
}

/** Approval and decision items always pass the area filter: their area is null and would otherwise vanish. */
function passesFilter(i: InboxItem, area: AreaFilter): boolean {
  if (area === 'all') return true;
  if (i.source === 'approval' || i.kind === 'decision') return true;
  return matchesAreaFilter(areaOf(i), area);
}

function useInbox(): { items: InboxItem[] | null; error: string | null; retry: () => void } {
  const v = useVersion('inbox');
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  useEffect(() => {
    let alive = true;
    inboxApi.list()
      .then((r) => { if (alive) { setItems(r.items); setError(null); } })
      .catch((e: unknown) => { if (alive) { setItems(null); setError(e instanceof Error ? e.message : 'Could not load your inbox.'); } });
    return () => { alive = false; };
  }, [v, attempt]);
  return { items, error, retry };
}

async function patchItem(item: InboxItem, status: InboxItem['status'], snoozedUntil?: number) {
  await inboxApi.update(item.id, snoozedUntil !== undefined ? { status, snoozedUntil } : { status });
  useConfigUI.getState().bump('inbox');
}

function reloadInbox() {
  useConfigUI.getState().bump('inbox');
}

function snoozeTargets(now: Date): { label: string; at: number }[] {
  const hour = new Date(now.getTime() + 3_600_000);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  const week = new Date(now.getTime() + 7 * 86_400_000);
  return [{ label: '1 hour', at: hour.getTime() }, { label: 'Tomorrow 9:00', at: tomorrow.getTime() }, { label: '1 week', at: week.getTime() }];
}

/** "Jordan", "the #research thread", "the bot" — the account or person an item is about, if any. */
function sourceOf(item: InboxItem, bots: Bot[]): string | null {
  if (!item.botId) return null;
  const bot = bots.find((b) => b.id === item.botId);
  return bot?.name ?? null;
}

/** One or two short lines from the item body: the first sentence or line that is not empty. */
function firstLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const match = flat.match(/^.{0,120}?[.!?](?=\s|$)/);
  return (match ? match[0] : flat).slice(0, 140);
}

function decisionTitle(i: InboxItem): string {
  const m = i.title.match(/^(?:the )?(.+?) is waiting for your approval$/);
  if (m) return `Review ${m[1]}'s approval request`;
  const d = i.title.match(/^Due: (.+)$/);
  if (d) return `Handle: ${d[1]}`;
  const r = i.title.match(/^(.+?) needs your review$/);
  if (r) return `Review ${r[1]}`;
  return i.title;
}

function ItemRow({ item, bots, botList }: { item: InboxItem; bots: Set<string>; botList: Bot[] }) {
  const [open, setOpen] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bot = item.botId ? bots.has(item.botId) ? item.botId : null : null;
  const botId = item.botId;
  const channel = useChannels((s) => (botId ? s.channels.find((c) => c.thread.id === botId) ?? null : null));
  // For an approval item the server treats Done and Dismiss alike (both deny the approval), so only a
  // single explicit Decline is offered.
  const isApproval = item.source === 'approval';
  const approvalId = item.dedupeKey.startsWith('approval:') ? item.dedupeKey.slice('approval:'.length) : null;
  // An approval whose arguments exceed MAX_APPROVAL_DETAIL 404s on GET /api/approvals/:id, so its Review
  // button could only fail: the server writes the "too large to show here" sentence into the item body.
  // Only the exact sentence counts — a self item's body is the request's own arguments, so model-written
  // text must not be able to hide the button. Such an item has no decision pair (Review is suppressed),
  // so the row's Decline stays visible for it.
  const unreviewable = isApproval && item.body === 'Waiting for your answer. This request is too large to show here: open the chat to answer it.';
  const [reviewing, setReviewing] = useState(false);
  const [approvalPairVisible, setApprovalPairVisible] = useState(false);
  const [reviewSettled, setReviewSettled] = useState(false);
  const run = async (fn: () => Promise<void>) => { setBusy(true); setError(null); try { await fn(); } catch (e) { setError(e instanceof Error ? e.message : 'Could not update this item.'); } finally { setBusy(false); } };
  const source = sourceOf(item, botList);
  // "Open the chat to see the full action…" is only honest when the row has no inline Review of its own.
  // Every approval row that can be reviewed keeps its own Review button, so the generic line is dropped
  // there; the unreviewable one (arguments too large to show here) still needs it.
  const hasInlineReview = !!approvalId && !unreviewable;
  const recommendation = item.recommendation && !(hasInlineReview && item.recommendation === 'Open the chat to see the full action and allow or decline it.')
    ? item.recommendation
    : firstLine(item.body);
  return (
    <div className={`inbox-row area-stripe is-${areaOf(item) ?? 'none'}${open ? ' is-open' : ''}`}>
      <button type="button" className="inbox-row__open" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className={`inbox-row__chev${open ? ' is-open' : ''}`} aria-hidden><Icon name={open ? 'chev_down' : 'chev_right'} size={14} /></span>
        <span className="inbox-row__text">
          <span className="inbox-row__title">{decisionTitle(item)}</span>
          <span className="inbox-row__meta">
            <span className={`inbox-chip is-${item.priority}`}>{KIND_LABEL[item.kind]}</span>
            {source && <span className="inbox-row__source">{source}</span>}
            {item.dueAt !== null && <><span aria-hidden>·</span><span className="inbox-row__due">Due {shortDate(item.dueAt)}{new Date(item.dueAt).toDateString() === new Date().toDateString() ? ` ${clock(item.dueAt)}` : ''}</span></>}
            <span aria-hidden>·</span>
            <span>{relativeShort(item.createdAt) === 'now' ? 'just now' : `${relativeShort(item.createdAt)} ago`}</span>
          </span>
          {recommendation && <span className="inbox-row__reason">{recommendation}</span>}        </span>
      </button>
      <span className="inbox-row__area">
        <AreaTag row={item} target={{ kind: 'inbox', id: item.id }} value={areaOf(item)} size="sm" />
      </span>
      {open && (
        <div className="inbox-row__body">
          {/* Safe actions first, in one sticky block with the header above them, so a long briefing cannot
              push them away and nothing slides out from under the other. */}
          <div className="inbox-row__pin">
            <div className="inbox-row__safe">
              {!reviewing && (
                snoozeOpen ? (
                  snoozeTargets(new Date()).map((t) => (
                    <button key={t.label} type="button" className="cfg-btn cfg-btn--secondary inbox-row__action" disabled={busy} onClick={() => { setSnoozeOpen(false); run(() => patchItem(item, 'snoozed', t.at)); }}>{t.label}</button>
                  ))
                ) : (
                  <button type="button" className="cfg-btn cfg-btn--secondary inbox-row__action" disabled={busy} onClick={() => setSnoozeOpen(true)}>Snooze</button>
                )
              )}
              {item.botId && (
                <button
                  type="button"
                  className="cfg-btn cfg-btn--secondary inbox-row__action"
                  disabled={!bot && !channel}
                  title={bot || channel ? undefined : 'This Bot is no longer available'}
                  aria-label={bot || channel ? `Open the conversation with ${source ?? 'the bot'}` : undefined}
                  onClick={() => {
                    if (channel) openChannel(channel.id);
                    else if (bot) { useStore.getState().selectBot(bot); useConfigUI.getState().setView('chat'); }
                  }}
                >
                  Open chat
                </button>
              )}
            </div>
          </div>
          {item.body && !reviewing && <div className="inbox-row__text-block">{item.body}</div>}
          {reviewing && approvalId && <ApprovalInline approvalId={approvalId} onDecided={reloadInbox} onPairStateChange={setApprovalPairVisible} onReviewChange={setReviewSettled} />}
          {!reviewing && !reviewSettled && recommendation && (
            <div className="inbox-row__rec">
              <div className="inbox-row__rec-label">Recommendation</div>
              {recommendation}
            </div>
          )}
          <div className="inbox-row__actions">
            {approvalId && !reviewing && !unreviewable && <button type="button" className="cfg-btn cfg-btn--secondary inbox-row__action" onClick={() => { setOpen(true); setReviewing(true); }}>Review</button>}
            {approvalId && !approvalPairVisible && (
              <button type="button" className="cfg-btn cfg-btn--secondary inbox-row__action" disabled={busy} onClick={() => run(() => patchItem(item, 'dismissed'))}>Decline</button>
            )}
            {!isApproval && !reviewing && <button type="button" className="cfg-btn cfg-btn--secondary inbox-row__action" disabled={busy} onClick={() => run(() => patchItem(item, 'done'))}>Done</button>}
            {!isApproval && !reviewing && <button type="button" className="cfg-btn cfg-btn--secondary inbox-row__action" disabled={busy} onClick={() => run(() => patchItem(item, 'dismissed'))}>Dismiss</button>}
          </div>
          {error && <div className="inbox-row__error" role="alert">{error}</div>}
        </div>
      )}
    </div>
  );
}

const browserZone = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : '';

/** The server validates the working window and timezone together; turn its raw message into a sentence. */
function friendlySaveError(e: unknown, timezone: string): string {
  const raw = e instanceof Error ? e.message : '';
  if (raw.includes('must be HH:MM') || raw.includes('real zone')) {
    return `"${timezone.trim() || '(empty)'}" isn't a timezone. Use a name like ${browserZone || 'America/New_York'}.`;
  }
  return raw || 'Could not save settings.';
}

/**
 * Delivery settings behind one bell button. The header keeps a single quiet status line; the panel is a
 * popover, so it never competes with the list or shows up when it has nothing to say.
 */
function DeliveryBell() {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<InboxSettings | null>(null);
  const [draft, setDraft] = useState<InboxSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const load = useCallback(() => {
    setLoading(true);
    setLoadFailed(false);
    inboxApi.settings()
      .then((s) => { setSettings(s); setDraft(s); })
      .catch(() => setLoadFailed(true))
      .finally(() => setLoading(false));
  }, []);
  useEffect(load, [load]);
  const retryLoad = useCallback(() => { setLoadFailed(false); load(); }, [load]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const save = async () => {
    if (!draft) return;
    setBusy(true); setError(null); setSaved(false);
    try { await inboxApi.saveSettings(draft); setSettings(draft); setSaved(true); }
    catch (e) { setError(friendlySaveError(e, draft.timezone)); }
    finally { setBusy(false); }
  };
  const status = settings ? `${settings.workStart}–${settings.workEnd}` : loadFailed ? 'Working hours unknown' : 'Loading…';
  return (
    <div className="inbox-delivery" ref={ref}>
      <div className="inbox-delivery__status">Urgent alerts only · {status}</div>
      <button
        type="button"
        className="inbox-delivery__bell"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Delivery settings"
        title="Delivery settings"
      >
        <Icon name="bell" size={16} opacity={0.7} />
      </button>
      {open && (
        <div className="inbox-settings" role="dialog" aria-label="Delivery settings">
          <h2 className="inbox-settings__heading">When we send urgent pushes</h2>
          <p className="inbox-settings__hint">Outside these hours, urgent items wait until your working window opens before you are pushed.</p>
          <div className="inbox-settings__body">
            <div className="inbox-strip__row">
              <div className="inbox-strip__hours">
                <label className="inbox-strip__label" htmlFor="inbox-work-start">Working hours</label>
                <div className="inbox-strip__hours-controls">
                  <input id="inbox-work-start" type="time" className="text-input" aria-label="Working hours start" value={draft?.workStart ?? ''} disabled={!draft || busy} onChange={(e) => draft && setDraft({ ...draft, workStart: e.target.value })} />
                  <span className="inbox-strip__to">to</span>
                  <input id="inbox-work-end" type="time" className="text-input" aria-label="Working hours end" value={draft?.workEnd ?? ''} disabled={!draft || busy} onChange={(e) => draft && setDraft({ ...draft, workEnd: e.target.value })} />
                </div>
              </div>
              <div className="inbox-strip__field">
                <label className="inbox-strip__label" htmlFor="inbox-timezone">Timezone</label>
                <input id="inbox-timezone" type="text" className="text-input" value={draft?.timezone ?? ''} disabled={!draft || busy} onChange={(e) => draft && setDraft({ ...draft, timezone: e.target.value })} />
              </div>
              {browserZone && settings && browserZone !== settings.timezone && (
                <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setDraft({ ...draft ?? { workStart: '08:00', workEnd: '18:00', timezone: '' }, timezone: browserZone })}>Use {browserZone}</button>
              )}
              <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy || !draft} onClick={save}>Save</button>
            </div>
            {loadFailed && (
              <div className="inbox-approval__loaderror" role="alert">
                <span>Could not load your settings.</span>
                <button type="button" className="cfg-btn cfg-btn--secondary inbox-row__action" onClick={retryLoad}>Retry</button>
              </div>
            )}
            {error && !loadFailed && <div className="inbox-strip__msg" role="alert">{error}</div>}
            {!error && saved && <div className="inbox-strip__msg is-ok">Saved.</div>}
            <PushToggle />
          </div>
        </div>
      )}
    </div>
  );
}

function b64urlToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const pad = b64.replace(/-/g, '+').replace(/_/g, '/');
  const padded = pad + '='.repeat((4 - (pad.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function pushSupported(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window;
}

function PushToggle() {
  const [supported] = useState(pushSupported);
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (!supported) { setOn(false); return; }
    navigator.serviceWorker.getRegistration()
      .then((reg) => (reg ? reg.pushManager.getSubscription() : null))
      .then((sub) => { if (alive) setOn(!!sub); })
      .catch(() => { if (alive) setOn(false); });
    return () => { alive = false; };
  }, [supported]);
  const turnOff = async (sub: PushSubscription | null) => {
    if (sub) { await inboxApi.pushUnsubscribe(sub.endpoint).catch(() => {}); await sub.unsubscribe().catch(() => {}); }
    setOn(false);
  };
  const toggle = async (next: boolean) => {
    setBusy(true); setError(null);
    try {
      if (!next) {
        const reg = await navigator.serviceWorker.getRegistration();
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        await turnOff(sub);
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') { setOn(false); setError(permission === 'denied' ? 'Notifications are blocked for this site.' : 'Notification permission was not granted.'); return; }
      const reg = await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      const { publicKey } = await inboxApi.pushKey();
      let sub = await reg.pushManager.getSubscription();
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(publicKey) });
      try {
        await inboxApi.pushSubscribe(sub.endpoint);
        setOn(true);
      } catch (e) {
        await sub.unsubscribe().catch(() => {});
        setOn(false);
        setError(e instanceof Error ? e.message : 'Could not register this device for push.');
      }
    } catch (e) {
      setOn(false);
      setError(e instanceof Error ? e.message : 'Could not turn on notifications.');
    } finally {
      setBusy(false);
    }
  };
  if (!supported) return <div className="inbox-strip__note">Push needs HTTPS (or localhost).</div>;
  return (
    <div>
      <div className="inbox-strip__push">
        <Switch on={!!on} disabled={busy || on === null} onChange={toggle} label="Notify me on this device" />
        <span>Notify me on this device</span>
      </div>
      {error && <div className="inbox-strip__msg" role="alert">{error}</div>}
    </div>
  );
}

/** Full inbox view in the main column (sidebar → Needs you). */
export function InboxView() {
  const formFactor = useFormFactor();
  const bots = useStore((s) => s.bots);
  const { items, error, retry } = useInbox();
  const [area, setAreaFilter] = useAreaFilter('inbox');
  const botIds = new Set(bots.map((b) => b.id));
  const open = useMemo(() => (items ?? []).filter((i) => i.status === 'open'), [items]);
  const shown = useMemo(() => open.filter((i) => passesFilter(i, area)), [open, area]);
  const asking = useMemo(() => shown.filter(asksForDecision), [shown]);
  const updates = useMemo(() => shown.filter((i) => !asksForDecision(i)), [shown]);
  // The hidden count speaks only of the decision list: an informational briefing kept out of the area filter
  // is not an item that "needs you", so it must not be counted.
  const hiddenAsking = useMemo(
    () => open.filter((i) => !passesFilter(i, area) && asksForDecision(i)).length,
    [open, area],
  );
  return (
    <main className="chat tasks-view tasks-view--inbox">
      <header className="tasks-view__header">
        {formFactor === 'phone' && (
          <button
            type="button"
            className="back-btn"
            onClick={() => { useStore.getState().set({ mobilePane: 'list' }); useConfigUI.getState().setView('chat'); }}
            aria-label="Back to bots"
            title="Back to bots"
          >
            <Glyph name="arrow_left" size={18} opacity={0.8} />
          </button>
        )}
        <div className="tasks-view__title">Needs you</div>
        <DeliveryBell />
      </header>
      <div className="tasks-view__area-bar">
        <AreaFilterBar value={area} onChange={setAreaFilter} label="Filter your inbox by area" />
      </div>
      <div className="tasks-view__scroll">
        <div className="tasks-view__inner">
          {error && (
            <div className="inbox-error" role="alert">
              <span>{error}</span>
              <button type="button" className="cfg-btn cfg-btn--secondary inbox-row__action" onClick={retry}>Retry</button>
            </div>
          )}
          {items === null && !error && <div className="cfg-empty">Loading…</div>}
          {items !== null && !error && area !== 'all' && hiddenAsking > 0 && (
            <div className="inbox-filter-note">
              <span>The {AREA_FILTER_LABEL[area]} filter is hiding {hiddenAsking === 1 ? 'an item' : `${hiddenAsking} items`} that need you.</span>
              <button type="button" className="cfg-btn cfg-btn--secondary inbox-row__action" onClick={() => setAreaFilter('all')}>Show all</button>
            </div>
          )}
          {items !== null && shown.length === 0 && !error && (
            <div className="tasks-empty">
              <Icon name="star" size={28} opacity={0.35} />
              {area !== 'all' && hiddenAsking > 0 ? (
                <div className="tasks-empty__title">No {AREA_FILTER_LABEL[area].toLowerCase()} items</div>
              ) : (
                <div className="tasks-empty__title">Nothing needs you right now.</div>
              )}
            </div>
          )}
          {asking.length > 0 && GROUPS.map((g) => {
            const group = asking.filter((i) => i.priority === g.priority);
            if (group.length === 0) return null;
            return (
              <section key={g.priority} className="inbox-section">
                <div className={`inbox-section__label${g.priority === 'urgent' ? ' is-urgent' : ''}`}>{g.label}</div>
                {group.map((item) => <ItemRow key={item.id} item={item} bots={botIds} botList={bots} />)}
              </section>
            );
          })}
          {updates.length > 0 && (
            <section className="inbox-section inbox-section--updates">
              <div className="inbox-section__label">Updates</div>
              <p className="inbox-section__note">Briefings and other notes — nothing here is waiting on an answer.</p>
              {updates.map((item) => <ItemRow key={item.id} item={item} bots={botIds} botList={bots} />)}
            </section>
          )}
        </div>
      </div>
    </main>
  );
}

/**
 * The badge counts only items that still wait on the user — the same set shown on top, not the informational
 * Updates — so one blocked job is one notice, never two requests. The list is filtered to `open`, which the
 * server already keeps free of resolved items.
 */
export function InboxIsland() {
  const view = useConfigUI((s) => s.view);
  const { items } = useInbox();
  const waiting = items?.filter(asksForDecision).length ?? 0;
  return (
    <button type="button" className={`sidebar-island${view === 'inbox' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView(view === 'inbox' ? 'chat' : 'inbox')} title="Needs you" aria-pressed={view === 'inbox'}>
      <span className="sidebar-island__icon"><Icon name="star" size={18} /></span>
      <span className="sidebar-island__label">Needs you</span>
      {waiting > 0 && <span className="sidebar-island__count" aria-label={`${waiting} for you`}>{waiting}</span>}
    </button>
  );
}
