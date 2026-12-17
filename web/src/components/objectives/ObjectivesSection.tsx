import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { InboxItem, Objective, ObjectiveStep } from '@shared/types';
import { useConfigUI, useVersion } from '../../configStore';
import { useStore } from '../../store';
import { objectivesApi } from './api';
import { inboxApi } from '../inbox/inboxApi';
import { Glyph } from '../config/glyphs';
import { Icon } from '../Icon';
import { ConfirmButton, nextRunLabel } from '../config/ui';

const FINISHED: Objective['status'][] = ['done', 'canceled'];
const PAUSABLE: Objective['status'][] = ['active', 'waiting', 'verifying'];
const RESUMABLE: Objective['status'][] = ['paused', 'blocked'];

function statusLabel(s: Objective['status']): string {
  return s === 'blocked' ? 'Blocked' : s.charAt(0).toUpperCase() + s.slice(1);
}

export function SectionError({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  if (!error) return null;
  return (
    <div className="obj-section__error">
      <span className="cfg-error cfg-error--small">{error}</span>
      <button type="button" className="link-btn link-btn--small" onClick={onRetry}>Retry</button>
    </div>
  );
}

export function Section({ title, children, error, onRetry }: { title: string; children: ReactNode; error: string | null; onRetry: () => void }) {
  return (
    <section className="obj-section">
      <div className="obj-section__head">
        <div className="section-label">{title}</div>
        <SectionError error={error} onRetry={onRetry} />
      </div>
      {children}
    </section>
  );
}

/** Open items linked to an objective, newest first. The server files an inbox item (source "objective") whenever an objective is blocked, so a blocker usually has a linked request. */
export function useObjectiveInboxItems(): InboxItem[] | null {
  const v = useVersion('inbox');
  const [items, setItems] = useState<InboxItem[] | null>(null);
  useEffect(() => {
    let alive = true;
    inboxApi.list()
      .then((r) => { if (alive) setItems(r.items.filter((i) => i.source === 'objective' && i.status === 'open')); })
      .catch(() => { if (alive) setItems([]); });
    return () => { alive = false; };
  }, [v]);
  return items;
}

/** A blocked objective files an inbox item whose dedupe key is `objective:<id>:<hash>`. */
function blockerItemFor(items: InboxItem[] | null, o: Objective): InboxItem | null {
  if (!items || o.status !== 'blocked' || !o.blocker) return null;
  const prefix = `objective:${o.id}:`;
  const match = items.find((i) => i.dedupeKey.startsWith(prefix) && i.body === o.blocker) ?? items.find((i) => i.dedupeKey.startsWith(prefix));
  return match ?? null;
}

export function useObjectives() {
  const v = useVersion('objectives');
  const [objectives, setObjectives] = useState<Objective[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    let alive = true;
    objectivesApi.list()
      .then((r) => { if (alive) { setObjectives(r.objectives); setError(null); } })
      .catch((e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, []);
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => {
    cleanup.current?.();
    cleanup.current = reload();
    return () => cleanup.current?.();
  }, [v, reload]);
  return { objectives, error, reload: useCallback(() => { cleanup.current?.(); cleanup.current = reload(); }, [reload]), setError };
}

/** Scroll position of the objectives list, kept while the user reviews a blocker elsewhere. */
let savedScrollTop: number | null = null;
let scrollObserver: MutationObserver | null = null;

export function saveObjectivesScroll() {
  const el = document.querySelector<HTMLElement>('.tasks-view__scroll');
  if (el) savedScrollTop = el.scrollTop;
}

export function stopWaitingForScroll() {
  scrollObserver?.disconnect();
  scrollObserver = null;
  savedScrollTop = null;
}

/** The objectives list counts as rendered when its section is on screen and no longer shows the loading placeholder. */
function objectivesListRendered(root: HTMLElement): boolean {
  const section = Array.from(root.querySelectorAll<HTMLElement>('.obj-section'))
    .find((s) => s.querySelector('.section-label')?.textContent?.trim() === 'Objectives');
  if (!section) return false;
  const empty = section.querySelector<HTMLElement>('.cfg-empty--flat');
  return !(empty && empty.textContent?.trim() === 'Loading…');
}

/** Restores the saved position; the list may still be loading, so keep trying until the objectives list itself has rendered. */
export function restoreObjectivesScroll(): void {
  if (savedScrollTop === null) return;
  const el = document.querySelector<HTMLElement>('.tasks-view__scroll');
  if (!el) return;
  const apply = () => {
    const target = document.querySelector<HTMLElement>('.tasks-view__scroll');
    if (!target || savedScrollTop === null) return false;
    if (!objectivesListRendered(target)) return false;
    target.scrollTop = savedScrollTop;
    return true;
  };
  apply();
  if (scrollObserver) scrollObserver.disconnect();
  const obs = new MutationObserver(() => { if (apply()) stopWaitingForScroll(); });
  scrollObserver = obs;
  obs.observe(el, { childList: true, subtree: true });
}

function openInbox() {
  saveObjectivesScroll();
  useStore.getState().set({ mobilePane: 'chat' });
  useConfigUI.getState().setView('inbox');
}

/** The next meaningful action beside progress. The next-check date is already in the row's meta, so it is not repeated here. */
function nextActionLabel(o: Objective, blockerItem: InboxItem | null): string | null {
  if (o.status === 'blocked') {
    return blockerItem
      ? 'Review the linked request to unblock this'
      : `Waiting on you: ${o.blocker || 'a decision'}`;
  }
  if (o.status === 'waiting' || o.status === 'verifying') return 'No action needed yet';
  if (o.status === 'active') {
    const nextStep = o.steps.find((s: ObjectiveStep) => !s.done);
    return nextStep ? `Next step: ${nextStep.text}` : null;
  }
  return null;
}

function ObjectiveRow({ o, blockerItem, onChanged }: { o: Objective; blockerItem: InboxItem | null; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLSpanElement | null>(null);
  const done = o.steps.filter((s) => s.done).length;
  const hasDetail = Boolean(o.detail) || o.steps.length > 0 || Boolean(o.evidence) || (o.status === 'blocked' && Boolean(o.blocker));
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [menuOpen]);
  const act = (fn: () => Promise<unknown>) => { setErr(null); setMenuOpen(false); fn().then(onChanged).catch((e: Error) => setErr(e.message)); };
  const blocked = o.status === 'blocked';
  const nextAction = nextActionLabel(o, blockerItem);
  return (
    <div className={`obj-row is-${o.status}`}>
      <button type="button" className="obj-row__open" onClick={() => hasDetail && setOpen((v) => !v)} aria-expanded={open} disabled={!hasDetail}>
        <span className={`obj-row__check is-${o.status}`} aria-hidden>{o.status === 'done' ? <Glyph name="check_circle" size={18} /> : <span className="obj-row__ring" />}</span>
        <span className="obj-row__text">
          <span className="obj-row__title">{o.title}</span>
          <span className="obj-row__meta">
            {o.steps.length > 0 && <span>{done} / {o.steps.length} steps</span>}
            {blocked && o.blocker && <>{o.steps.length > 0 && <span aria-hidden>·</span>}<span className="obj-row__blocker">Blocked: {o.blocker}</span></>}
            {o.nextCheckAt != null && <>{(o.steps.length > 0 || (blocked && o.blocker)) && <span aria-hidden>·</span>}<span>{nextRunLabel(o.nextCheckAt)}</span></>}
          </span>
          {nextAction && <span className="obj-row__next">{nextAction}</span>}
        </span>
      </button>
      <span className="obj-row__group">
        <span className={`task-chip is-${o.status}`}>{statusLabel(o.status)}</span>
        {blocked && blockerItem && (
          <button type="button" className="cfg-btn cfg-btn--primary obj-row__act" onClick={openInbox}>Review request</button>
        )}
        {blocked && !blockerItem && (
          <button type="button" className="cfg-btn cfg-btn--secondary obj-row__act" onClick={() => setOpen(true)}>View blocker</button>
        )}
        {PAUSABLE.includes(o.status) && <button type="button" className="cfg-btn cfg-btn--secondary obj-row__act" onClick={() => act(() => objectivesApi.setStatus(o.id, 'paused'))}>Pause</button>}
        {RESUMABLE.includes(o.status) && !blocked && <button type="button" className="cfg-btn cfg-btn--secondary obj-row__act" onClick={() => act(() => objectivesApi.setStatus(o.id, 'active'))}>Resume</button>}
        <span className="obj-row__menu" ref={menuRef}>
          <button type="button" className="icon-btn icon-btn--bordered obj-row__kebab" aria-label={`More actions for ${o.title}`} aria-expanded={menuOpen} aria-haspopup="menu" onClick={() => setMenuOpen((v) => !v)}>
            <Icon name="more" size={18} />
          </button>
          {menuOpen && (
            <span className="obj-row__menu-list" role="menu">
              {RESUMABLE.includes(o.status) && (
                <span role="menuitem" className="obj-row__menu-item">
                  <button type="button" className="cfg-btn cfg-btn--secondary obj-row__act" title="Resume this objective" onClick={() => act(() => objectivesApi.setStatus(o.id, 'active'))}>Resume</button>
                </span>
              )}
              {!FINISHED.includes(o.status) && (
                <span role="menuitem" className="obj-row__menu-item">
                  <ConfirmButton className="cfg-btn cfg-btn--secondary obj-row__act" confirmLabel="Cancel objective" title="Cancel this objective" onConfirm={() => act(() => objectivesApi.setStatus(o.id, 'canceled'))}>Cancel</ConfirmButton>
                </span>
              )}
              <span role="menuitem" className="obj-row__menu-item">
                <ConfirmButton className="cfg-btn cfg-btn--secondary obj-row__act" confirmLabel="Delete objective" title="Delete this objective" onConfirm={() => act(() => objectivesApi.remove(o.id))}>Delete</ConfirmButton>
              </span>
            </span>
          )}
        </span>
      </span>
      {err && <div className="cfg-error cfg-error--small obj-row__err">{err}</div>}
      {open && hasDetail && (
        <div className="obj-row__detail">
          {o.detail && <div className="obj-row__detail-text">{o.detail}</div>}
          {blocked && o.blocker && <div className="obj-row__detail-text obj-row__blocker">{o.blocker}</div>}
          {o.steps.length > 0 && (
            <ul className="obj-row__steps">
              {o.steps.map((s, i) => <li key={i} className={s.done ? 'is-done' : ''}>{s.text}</li>)}
            </ul>
          )}
          {o.evidence && <div className="obj-row__evidence"><span className="obj-section__sublabel">Evidence</span><div className="obj-row__detail-text">{o.evidence}</div></div>}
        </div>
      )}
    </div>
  );
}

export function ObjectivesSection() {
  const { objectives, error, reload } = useObjectives();
  const items = useObjectiveInboxItems();
  const [showFinished, setShowFinished] = useState(false);
  const blockerFor = useCallback((o: Objective) => blockerItemFor(items, o), [items]);
  if (error && objectives === null) {
    return <Section title="Objectives" error={error} onRetry={reload}><div className="cfg-empty cfg-empty--flat">Could not load objectives.</div></Section>;
  }
  const list = objectives ?? [];
  const open = list.filter((o) => !FINISHED.includes(o.status));
  const finished = list.filter((o) => FINISHED.includes(o.status));
  return (
    <Section title="Objectives" error={error} onRetry={reload}>
      {objectives === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : (
        <>
          {open.length === 0 && <div className="cfg-empty cfg-empty--flat">No open objectives.</div>}
          <div className="obj-list">{open.map((o) => <ObjectiveRow key={o.id} o={o} blockerItem={blockerFor(o)} onChanged={reload} />)}</div>
          {finished.length > 0 && (
            <>
              <button type="button" className="link-btn obj-finished-toggle" aria-expanded={showFinished} onClick={() => setShowFinished((v) => !v)}>
                {showFinished ? 'Hide' : 'Show'} Finished ({finished.length})
              </button>
              {showFinished && <div className="obj-list">{finished.map((o) => <ObjectiveRow key={o.id} o={o} blockerItem={blockerFor(o)} onChanged={reload} />)}</div>}
            </>
          )}
        </>
      )}
    </Section>
  );
}
