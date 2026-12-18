import { useEffect, useRef, useState } from 'react';
import { ConfirmButton } from '../config/ui';
import { autonomyApi, missedApi } from '../objectives/api';
import { ResumePanel, type MissedChoice } from './ResumePanel';
import './system.css';

/** The full pause: it stops everything until the user resumes. Renders above the "Pause proactive work"
 *  card inside AutonomySection. Owns the resume panel and the catch-up loop that runs or skips the
 *  missed choices after a resume, so those failures survive the panel closing. */
export function PauseControls({ fullyPaused, onRetry, reloadKey = 0 }: { fullyPaused: boolean | null; onRetry: () => void; reloadKey?: number }) {
  const [panelOpen, setPanelOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [missedErrors, setMissedErrors] = useState<string[]>([]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // Reload on the pause-changed event and on window focus; onRetry is AutonomySection's loader,
  // which feeds the fullyPaused prop back down.
  useEffect(() => {
    const onChange = () => onRetry();
    window.addEventListener('taskbot:pause-changed', onChange);
    window.addEventListener('focus', onChange);
    return () => { window.removeEventListener('taskbot:pause-changed', onChange); window.removeEventListener('focus', onChange); };
  }, [onRetry]);
  useEffect(() => { onRetry(); }, [reloadKey, onRetry]);

  // A reload that finds the pause lifted closes an open ResumePanel without sending.
  useEffect(() => { if (fullyPaused === false) setPanelOpen(false); }, [fullyPaused]);

  const doFullPause = async () => {
    setActionError(null);
    try {
      await autonomyApi.fullPause();
      window.dispatchEvent(new Event('taskbot:pause-changed'));
    } catch (e) {
      if (alive.current) setActionError((e as Error).message);
    }
  };

  /** Runs or skips the missed choices one at a time. It keeps going whatever the panel does — the
   *  panel closing only suppresses its own state updates — and a failure does not stop the others. */
  const onResumed = (choices: MissedChoice[]) => {
    void (async () => {
      const errors: string[] = [];
      for (const c of choices) {
        try {
          if (c.run) await missedApi.run(c.id);
          else await missedApi.skip(c.id);
        } catch (e) {
          errors.push(`${c.name}: ${(e as Error).message}`);
        }
      }
      window.dispatchEvent(new Event('taskbot:pause-changed'));
      if (alive.current) setMissedErrors(errors);
    })();
  };

  if (fullyPaused === null) return null;
  return (
    <div className="cfg-card pause-card">
      {fullyPaused ? (
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">Taskbot is paused</div>
            <div className="cfg-row__sub">Nothing runs — including routines and messages — until you resume.</div>
          </div>
          <button type="button" className="cfg-btn cfg-btn--primary pause-card__btn" onClick={() => setPanelOpen(true)}>Resume…</button>
        </div>
      ) : (
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__sub">Nothing runs — including routines and messages — until you resume.</div>
          </div>
          <ConfirmButton confirmLabel="Pause now" className="cfg-btn cfg-btn--secondary pause-card__btn" onConfirm={doFullPause}>Pause everything</ConfirmButton>
        </div>
      )}
      {actionError !== null && <div className="cfg-error cfg-error--small">{actionError}</div>}
      {missedErrors.map((e, i) => <div className="cfg-error cfg-error--small" key={i}>{e}</div>)}
      {fullyPaused && panelOpen && <ResumePanel onResumed={onResumed} onClose={() => setPanelOpen(false)} />}
    </div>
  );
}