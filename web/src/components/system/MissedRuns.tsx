import { useCallback, useEffect, useRef, useState } from 'react';
import type { CatchUpMode, MissedRun, Routine } from '@shared/types';
import { api } from '../../lib/api';
import { displayName, useStore } from '../../store';
import { missedApi } from '../objectives/api';
import { missedWhen } from './ResumePanel';
import './system.css';

type RoutineState = { routines: Routine[] | null; error: string | null };

/** Missed runs the server recorded: what is waiting for a decision, what already ran or was skipped,
 *  and what each routine should do when it is missed next. Reloads on the pause-changed event, on
 *  window focus and when reloadKey changes; after every run or skip. */
export function MissedRuns({ fullyPaused, reloadKey = 0 }: { fullyPaused: boolean | null; reloadKey?: number }) {
  const bots = useStore((s) => s.bots);
  const botIdsKey = bots.map((b) => b.id).join(',');
  const [data, setData] = useState<{ items: MissedRun[]; modes: Record<string, CatchUpMode> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actError, setActError] = useState<string | null>(null);
  const [modes, setModes] = useState<Record<string, CatchUpMode>>({});
  const [savingRoutine, setSavingRoutine] = useState<string | null>(null);
  const [modeError, setModeError] = useState<string | null>(null);
  const [routines, setRoutines] = useState<Record<string, RoutineState>>({});
  const reqId = useRef(0);
  const modesRef = useRef(modes);
  modesRef.current = modes;
  const savedAt = useRef<Record<string, number>>({});
  const [routinesReload, setRoutinesReload] = useState(0);

  const load = useCallback(() => {
    const id = ++reqId.current;
    missedApi.list()
      .then((r) => {
        if (id !== reqId.current) return;
        setData(r);
        // A mode saved in the meantime keeps the newer value: the server list may be older.
        const next = { ...r.modes };
        for (const [rid, mode] of Object.entries(modesRef.current)) {
          if ((savedAt.current[rid] ?? 0) > 0) next[rid] = mode;
        }
        setModes(next);
        setError(null);
      })
      .catch((e: Error) => { if (id === reqId.current) setError(e.message); });
  }, []);
  useEffect(() => { load(); }, [load, reloadKey]);
  useEffect(() => {
    const onChange = () => load();
    window.addEventListener('taskbot:pause-changed', onChange);
    window.addEventListener('focus', onChange);
    return () => { window.removeEventListener('taskbot:pause-changed', onChange); window.removeEventListener('focus', onChange); };
  }, [load]);

  // Routines are fetched once per joined set of bot ids: a store update that only replaces bot
  // objects must not refetch. One bot's failure keeps the others.
  useEffect(() => {
    let alive = true;
    const ids = botIdsKey === '' ? [] : botIdsKey.split(',');
    for (const id of ids) {
      api.routines(id)
        .then((r) => { if (alive) setRoutines((s) => ({ ...s, [id]: { routines: r.routines, error: null } })); })
        .catch((e: Error) => { if (alive) setRoutines((s) => ({ ...s, [id]: { routines: null, error: e.message } })); });
    }
    return () => { alive = false; };
  }, [botIdsKey, routinesReload]);

  const act = async (m: MissedRun, action: 'run' | 'skip') => {
    if (busyId !== null) return;
    setBusyId(m.id);
    setActError(null);
    try {
      if (action === 'run') await missedApi.run(m.id);
      else await missedApi.skip(m.id);
      window.dispatchEvent(new Event('taskbot:pause-changed'));
    } catch (e) {
      setActError((e as Error).message);
    } finally {
      setBusyId(null);
      load();
    }
  };

  const setMode = (routineId: string, mode: CatchUpMode) => {
    const prev = modes[routineId] ?? 'ask';
    setSavingRoutine(routineId);
    setModeError(null);
    setModes((m) => ({ ...m, [routineId]: mode }));
    savedAt.current[routineId] = Date.now();
    missedApi.setMode(routineId, mode)
      .catch((e: Error) => {
        setModes((m) => ({ ...m, [routineId]: prev }));
        setModeError(e.message);
      })
      .finally(() => { savedAt.current[routineId] = 0; setSavingRoutine(null); });
  };

  const pending = data?.items.filter((i) => i.status === 'pending') ?? [];
  const finished = data?.items.filter((i) => i.status !== 'pending').slice(0, 10) ?? [];

  return (
    <div className="missed-block">
      <div className="obj-section__sublabel">Missed runs</div>
      {error !== null && data === null && (
        <div className="obj-section__error">
          <span className="cfg-error cfg-error--small">{error}</span>
          <button type="button" className="link-btn link-btn--small" onClick={load}>Retry</button>
        </div>
      )}
      {error !== null && data !== null && <div className="cfg-error cfg-error--small">{error}</div>}
      {data === null && error === null && <div className="cfg-empty cfg-empty--flat">Loading…</div>}
      {data !== null && (
        <>
          {actError !== null && <div className="cfg-error cfg-error--small">{actError}</div>}
          {pending.length === 0 ? (
            <div className="cfg-row__sub">None</div>
          ) : (
            <>
              {fullyPaused === true && <div className="cfg-row__sub">While paused, Run is disabled; Skip works now.</div>}
              <div className="missed-list">
                {pending.map((m) => (
                  <div className="missed-item" key={m.id}>
                    <div className="missed-item__text">
                      <div className="missed-item__title">{m.name}</div>
                      <div className="missed-item__sub">{missedWhen(m)} · {m.reason === 'paused' ? 'while paused' : 'while offline'}</div>
                    </div>
                    <div className="missed-item__actions">
                      {m.kind !== 'briefing' && (
                        <button
                          type="button"
                          className="cfg-btn cfg-btn--secondary missed-item__btn"
                          disabled={fullyPaused === true || busyId !== null}
                          title={fullyPaused === true ? 'Run becomes available after you resume' : undefined}
                          onClick={() => act(m, 'run')}
                        >
                          Run once
                        </button>
                      )}
                      <button type="button" className="cfg-btn cfg-btn--secondary missed-item__btn" disabled={busyId !== null} onClick={() => act(m, 'skip')}>Skip</button>
                    </div>
                    {fullyPaused === true && m.kind !== 'briefing' && <div className="missed-item__hint">Run becomes available after you resume.</div>}
                  </div>
                ))}
              </div>
            </>
          )}
          {finished.length > 0 && (
            <div className="missed-finished">
              <div className="missed-finished__label">Recently finished</div>
              <div className="missed-finished__list">
                {finished.map((m) => (
                  <div className="missed-finished__item" key={m.id}>
                    <span className="missed-finished__state">{m.status === 'ran' ? 'Ran' : 'Skipped'}</span>
                    <span className="missed-finished__name">{m.name}</span>
                    <span className="missed-finished__time">{new Date(m.lastAt).toLocaleString()}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          <details className="missed-routines">
            <summary className="missed-routines__summary">If a routine is missed</summary>
            <div className="cfg-row__sub">Runs missed during a pause are always asked about at resume.</div>
            {modeError !== null && <div className="cfg-error cfg-error--small">{modeError}</div>}
            {bots.map((b) => {
              const st = routines[b.id];
              const list = (st?.routines ?? []).filter((r) => !r.schedule.startsWith('event:'));
              return (
                <div className="missed-routines__bot" key={b.id}>
                  <div className="missed-routines__botname">{displayName(b)}</div>
                  {st === undefined && <div className="cfg-row__sub">Loading…</div>}
                  {st !== undefined && st.error !== null && (
                    <div className="obj-section__error">
                      <span className="cfg-error cfg-error--small">{st.error}</span>
                      <button type="button" className="link-btn link-btn--small" onClick={() => setRoutinesReload((k) => k + 1)}>Retry</button>
                    </div>
                  )}
                  {list.map((r) => (
                    <div className="missed-routines__row" key={r.id}>
                      <span className="missed-routines__name">{r.name}</span>
                      <select
                        className="text-input missed-routines__select"
                        value={modes[r.id] ?? 'ask'}
                        disabled={savingRoutine === r.id}
                        aria-label={`If ${r.name} is missed`}
                        onChange={(e) => setMode(r.id, e.target.value as CatchUpMode)}
                      >
                        <option value="ask">Ask me</option>
                        <option value="once">Run once</option>
                        <option value="skip">Skip</option>
                      </select>
                    </div>
                  ))}
                </div>
              );
            })}
          </details>
        </>
      )}
    </div>
  );
}