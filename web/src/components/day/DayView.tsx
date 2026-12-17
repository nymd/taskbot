import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DayPlan, DayPlanItem } from '@shared/types';
import { useConfigUI } from '../../configStore';
import { useFormFactor, useStore } from '../../store';
import { clock, relativeShort } from '../../lib/time';
import { Glyph } from '../config/glyphs';
import { Icon } from '../Icon';
import './day.css';
import { BUCKETS, BUCKET_LABEL, KIND_LABEL, getPlan, patchItem } from './dayApi';
import { useDay } from './dayStore';

const POLL_MS = 10_000;

function dateLabel(date: string): string {
  const d = new Date(`${date}T12:00:00`);
  if (Number.isNaN(d.getTime())) return date;
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}

function updatedLabel(ts: number): string {
  const r = relativeShort(ts);
  return r === 'now' ? 'Updated just now' : `Updated ${r} ago`;
}

/** "9:00 AM – 10:30 AM", or "25 min" when the item has no start, or nothing. */
function timeLabel(item: DayPlanItem): string {
  if (item.startAt !== null) {
    const from = clock(item.startAt);
    return item.endAt !== null ? `${from} – ${clock(item.endAt)}` : from;
  }
  if (item.effortMin !== null) return `${item.effortMin} min`;
  return '';
}

/** A reply is applied only when it is not older than what is shown, so a slow poll cannot undo a PATCH. */
function notOlder(next: DayPlan | null, shown: DayPlan | null): boolean {
  if (!shown) return true;
  if (!next) return true;
  if (next.date > shown.date) return true;
  if (next.date < shown.date) return false;
  return next.rev >= shown.rev;
}

/**
 * Whether a plan reply is a genuinely new plan, and so clears the "asked the Bot" notes. Four cases:
 *
 * 1. First load of a mount: nothing has been seen yet — no plan, and no earlier plan:null answer — so there
 *    is nothing to compare with and the answer is false. A move answer or an error that arrived while the
 *    user was away must survive this load.
 * 2. A plan arrives after an earlier load completed and said plan:null: the Bot built the plan. True.
 * 3. A plan is shown and this one's date changed, or its generation moved past what is shown and past the
 *    rev the user's own PATCH in flight is expected to produce. True.
 * 4. Anything else — an ordinary poll of the same date with an equal or older rev, or the rev bump of the
 *    user's own PATCH. False.
 *
 * Cases 1 and 2 both have no plan shown, so "a load has completed" (loadDone) is tracked separately from
 * "a plan was seen" (shown): it is what tells the two apart.
 */
function isNewPlan(next: DayPlan, shown: DayPlan | null, loadDone: boolean, ownRev: number | null): boolean {
  // Case 1: no load has completed this mount, so nothing has been seen yet, not even a plan:null answer.
  if (!loadDone) return false;
  // Case 2: an earlier load completed with plan:null, and now a plan arrives. New.
  if (!shown) return true;
  // Case 3: the shown plan's date changed. New.
  if (next.date !== shown.date) return true;
  // Case 3: the shown plan's generation moved. New — unless the rev is exactly the one the user's own
  // PATCH in flight is expected to produce, which is case 4.
  if (next.rev > shown.rev) return ownRev === null || next.rev !== ownRev;
  // Case 4: same date, equal or older rev. Not new.
  return false;
}

/**
 * The day plan. The server sends no event for a plan change, so the view polls while it is mounted and the
 * page is visible. Ask the Bot for a plan or for a moved appointment in the store, not here: those answers
 * take minutes and must survive leaving the view.
 */
export function DayView() {
  const formFactor = useFormFactor();
  const [plan, setPlan] = useState<DayPlan | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Id of the item whose PATCH is in flight, so only its controls show a busy state. */
  const [patching, setPatching] = useState<string | null>(null);
  const [patchError, setPatchError] = useState<string | null>(null);
  /** Item id of the open "Move…" form. */
  const [movingOpen, setMovingOpen] = useState<string | null>(null);

  const planRef = useRef<DayPlan | null>(null);
  planRef.current = plan;
  /** Whether a load has completed this mount, tracked separately from whether a plan was shown, so the
   *  first load after a mount is never read as a new plan, even after an earlier answer said plan:null. */
  const loadDone = useRef(false);
  /** Bumped by every load, so an answer that a newer load or an unmount superseded changes nothing. */
  const seq = useRef(0);
  const alive = useRef(true);
  /** A GET is in flight, so a poll tick skips and does not supersede the slow load. */
  const inflight = useRef(false);
  /** The rev the user's own PATCH in flight is expected to produce, so a poll that sees it first does not
   *  mistake the user's own change for a new plan. Only one PATCH runs at a time. */
  const ownRev = useRef<number | null>(null);

  const refreshing = useDay((s) => s.refreshing);
  const moving = useDay((s) => s.moving);
  const moveAsked = useDay((s) => s.moveAsked);
  const askError = useDay((s) => s.askError);
  const askRefresh = useDay((s) => s.refresh);
  const askMove = useDay((s) => s.move);
  const clearAsked = useDay((s) => s.clearAsked);

  useEffect(() => () => { useDay.getState().reset(); }, []);

  const load = useCallback(() => {
    const id = ++seq.current;
    const p = getPlan();
    const done = () => { inflight.current = false; };
    inflight.current = true;
    p.then((r) => {
      done();
      // An aborted or superseded load answers nothing, quietly.
      if (!alive.current || id !== seq.current) return;
      if (!notOlder(r.plan, planRef.current)) return;
      setPlan(r.plan);
      setLoadError(null);
      setLoaded(true);
      // Only a genuinely new plan clears the "asked the Bot" notes; an ordinary poll and the rev bump of
      // the user's own PATCH leave them alone. isNewPlan reads loadDone before it is set, so the first
      // load after a mount is case 1 and never clears them; a completed load with plan:null still marks
      // loadDone, so the plan that follows it is case 2.
      if (r.plan && isNewPlan(r.plan, planRef.current, loadDone.current, ownRev.current)) clearAskedRef.current();
      loadDone.current = true;
    })
      .catch((e: unknown) => { done(); if (alive.current && id === seq.current) setLoadError(e instanceof Error ? e.message : String(e)); });
  }, []);

  // Clearing the note when a plan arrives must not re-run the mount load, so load reads it from a ref.
  const clearAskedRef = useRef(clearAsked);
  clearAskedRef.current = clearAsked;

  useEffect(() => {
    alive.current = true;
    let timer: number | null = null;
    const tick = () => {
      // A slow load (over POLL_MS) is still in flight; a new poll would supersede it forever.
      if (!inflight.current) load();
      // Poll only while the page is visible; coming back loads at once.
      if (document.visibilityState === 'visible') timer = window.setTimeout(tick, POLL_MS);
    };
    const onVisible = () => {
      if (timer !== null) { window.clearTimeout(timer); timer = null; }
      if (document.visibilityState === 'visible') tick();
    };
    tick();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive.current = false;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  // An open Move form closes when its item leaves the plan.
  useEffect(() => {
    if (movingOpen !== null && plan && !plan.items.some((i) => i.id === movingOpen)) setMovingOpen(null);
  }, [movingOpen, plan]);

  const groups = useMemo(
    () => (plan ? BUCKETS.map((bucket) => ({ bucket, items: plan.items.filter((i) => i.bucket === bucket) })).filter((g) => g.items.length > 0) : []),
    [plan],
  );

  const patch = (item: DayPlanItem, change: { bucket?: DayPlanItem['bucket']; status?: DayPlanItem['status'] }) => {
    const before = planRef.current;
    if (!before || patching !== null) return;
    setPatching(item.id);
    setPatchError(null);
    // The control acts on that item right away; a failed PATCH puts the shown plan back.
    setPlan({ ...before, items: before.items.map((i) => (i.id === item.id ? { ...i, ...change } : i)) });
    // The server bumps rev by one; remember it so a poll that lands first is not read as a new plan.
    ownRev.current = before.rev + 1;
    patchItem(item.id, change)
      .then((r) => { if (alive.current && notOlder(r.plan, planRef.current)) setPlan(r.plan); })
      .catch((e: unknown) => {
        ownRev.current = null;
        if (!alive.current) return;
        setPlan(before);
        setPatchError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => { if (alive.current) setPatching(null); });
  };

  return (
    <main className="chat tasks-view day-view">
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
        <div className="tasks-view__title">Today</div>
        {plan && (
          <button type="button" className="cfg-btn cfg-btn--secondary day-view__refresh" disabled={refreshing} onClick={() => askRefresh()}>
            {refreshing ? 'Asked your Bot…' : 'Refresh'}
          </button>
        )}
      </header>
      <div className="tasks-view__scroll">
        <div className="tasks-view__inner day-view__inner">
          {!loaded && !loadError ? (
            <div className="cfg-empty cfg-empty--flat">Loading…</div>
          ) : !plan ? (
            loadError ? (
              // The first load failed: show its error, not "No plan for today" beside a Make button.
              <div className="day-empty">
                <div className="day-error">
                  <div className="cfg-error">{loadError}</div>
                  <button type="button" className="link-btn link-btn--small" onClick={load}>Retry</button>
                </div>
              </div>
            ) : (
              <div className="day-empty">
                {askError && <div className="cfg-error">{askError}</div>}
                <div className="tasks-empty__title">No plan for today</div>
                <p className="day-empty__text">
                  Your Bot reads the calendar events, commitments and tasks that fall on today and puts them here, sorted into
                  what to do today, what to give your attention to, what to hand to someone else and what can wait. It changes
                  nothing on its own — moving an appointment is a proposal you approve.
                </p>
                <button type="button" className="cfg-btn cfg-btn--primary" disabled={refreshing} onClick={() => askRefresh()}>
                  {refreshing ? 'Asked your Bot…' : 'Make today’s plan'}
                </button>
              </div>
            )
          ) : (
            <>
              <div className="day-head">
                <div className="day-head__date">{dateLabel(plan.date)}</div>
                <div className="day-head__meta">{updatedLabel(plan.updatedAt)}</div>
              </div>
              {refreshing && <div className="day-note">Asked your Bot to build the plan. That can take a few minutes.</div>}
              {moving && <div className="day-note">Asked your Bot to move that appointment. That can take a few minutes.</div>}
              {(refreshing || moving) && <div className="day-note">The rest of the plan stays usable while your Bot works.</div>}
              {moveAsked && <div className="day-note day-note--ok">Check Needs you to approve the change</div>}
              {askError && <div className="cfg-error">{askError}</div>}
              {patchError && <div className="cfg-error">{patchError}</div>}
              {groups.length === 0 ? (
                <div className="cfg-empty cfg-empty--flat">Nothing in the plan.</div>
              ) : (
                groups.map((g) => (
                  <section key={g.bucket} className="day-group">
                    <h2 className="day-group__title">{BUCKET_LABEL[g.bucket]}</h2>
                    <div className="day-group__items">
                      {g.items.map((item) => (
                        <PlanRow
                          key={item.id}
                          item={item}
                          patching={patching === item.id}
                          movingOpen={movingOpen === item.id}
                          moveBusy={moving !== null}
                          onToggleMove={() => setMovingOpen((o) => (o === item.id ? null : item.id))}
                          onPatch={(change) => patch(item, change)}
                          onMove={(when) => askMove(item.id, when)}
                        />
                      ))}
                    </div>
                  </section>
                ))
              )}
            </>
          )}
        </div>
      </div>
    </main>
  );
}

function PlanRow({ item, patching, movingOpen, moveBusy, onToggleMove, onPatch, onMove }: {
  item: DayPlanItem;
  patching: boolean;
  movingOpen: boolean;
  moveBusy: boolean;
  onToggleMove: () => void;
  onPatch: (change: { bucket?: DayPlanItem['bucket']; status?: DayPlanItem['status'] }) => void;
  onMove: (when: string) => void;
}) {
  const [when, setWhen] = useState('');
  const time = timeLabel(item);
  const done = item.status === 'done';
  const canMove = item.kind === 'appointment' && item.startAt !== null;
  return (
    <article className={`day-item${done ? ' is-done' : ''}`}>
      <div className="day-item__main">
        <label className="day-item__check">
          <input
            type="checkbox"
            checked={done}
            disabled={patching}
            onChange={(e) => onPatch({ status: e.target.checked ? 'done' : 'open' })}
            aria-label={done ? `Mark ${item.title} not done` : `Mark ${item.title} done`}
          />
          <span className="day-item__checkmark" aria-hidden />
        </label>
        <div className="day-item__text">
          <div className="day-item__title">{item.title}</div>
          <div className="day-item__meta">
            <span className="cfg-chip cfg-chip--muted">{KIND_LABEL[item.kind]}</span>
            {time && <span className="day-item__time">{time}</span>}
          </div>
          {item.reason && <p className="day-item__reason">{item.reason}</p>}
        </div>
        <label className="day-item__bucket">
          <span className="day-item__bucket-label">Put in</span>
          <select
            className="text-input day-item__select"
            value={item.bucket}
            disabled={patching}
            onChange={(e) => onPatch({ bucket: e.target.value as DayPlanItem['bucket'] })}
          >
            {BUCKETS.map((b) => <option key={b} value={b}>{BUCKET_LABEL[b]}</option>)}
          </select>
        </label>
      </div>
      {canMove && (
        <div className="day-item__move">
          {movingOpen ? (
            <form
              className="day-move"
              onSubmit={(e) => {
                e.preventDefault();
                const text = when.trim();
                if (!text || moveBusy) return;
                onMove(text);
              }}
            >
              <input
                className="text-input day-move__input"
                value={when}
                onChange={(e) => setWhen(e.target.value)}
                maxLength={200}
                placeholder="When should it be? For example “tomorrow at 3”"
                aria-label="When to move this appointment"
                disabled={moveBusy}
              />
              <button type="submit" className="cfg-btn cfg-btn--secondary day-move__send" disabled={moveBusy || when.trim().length === 0}>
                {moveBusy ? 'Asked your Bot…' : 'Ask your Bot'}
              </button>
              <button type="button" className="link-btn link-btn--small day-move__cancel" onClick={onToggleMove} disabled={moveBusy}>Cancel</button>
            </form>
          ) : (
            <button type="button" className="link-btn link-btn--small day-move__open" onClick={onToggleMove}>Move…</button>
          )}
        </div>
      )}
    </article>
  );
}

/** Sidebar entry for the day plan view. */
export function DayIsland() {
  const view = useConfigUI((s) => s.view);
  const pending = useDay((s) => s.refreshing || s.moving !== null);
  return (
    <button type="button" className={`sidebar-island${view === 'day' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView(view === 'day' ? 'chat' : 'day')} title="Today" aria-pressed={view === 'day'}>
      <span className="sidebar-island__icon"><Icon name="checklist" size={18} /></span>
      <span className="sidebar-island__label">Today</span>
      {pending && <span className="sidebar-island__count day-island__pending" aria-label="Your Bot is working on it">…</span>}
    </button>
  );
}
