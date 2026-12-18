import { useCallback, useEffect, useRef, useState } from 'react';
import type { HeldTurn, MissedRun, ResumePreview } from '@shared/types';
import { ApiError } from '../../lib/api';
import { autonomyApi } from '../objectives/api';

/** One missed run the user decided on during the review; `run` true means run, false means skip. */
export interface MissedChoice { id: string; name: string; run: boolean }

const KIND_LABEL: Record<HeldTurn['kind'], string> = {
  message: 'Message',
  routine: 'Routine',
  approved_action: 'Approved action',
  bot: 'Bot',
  system: 'System',
  interrupted: 'Interrupted',
};

const fmt = (ts: number) => new Date(ts).toLocaleString();

/** How a missed run was missed: one time, or a count between the first and last time. */
export function missedWhen(m: MissedRun): string {
  if (m.count > 1) return `missed ${m.count} times between ${fmt(m.firstAt)} and ${fmt(m.lastAt)}`;
  return `missed once at ${fmt(m.firstAt)}`;
}

/** The review shown inline after "Resume…": what a resume would run, what expired, what was missed.
 *  Sends exactly the ids it lists; a 409 means the list moved, so it reloads and waits for another click. */
export function ResumePanel({ onResumed, onClose }: { onResumed: (choices: MissedChoice[]) => void; onClose: () => void }) {
  const [preview, setPreview] = useState<ResumePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [heldChoices, setHeldChoices] = useState<Record<string, 'run' | 'discard'>>({});
  const [missedChoices, setMissedChoices] = useState<Record<string, 'run' | 'skip' | 'later'>>({});
  const reqId = useRef(0);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  /** Reloads the preview. The request counter drops the reply of an older load; a reload keeps the
   *  choices already made, so ids still listed stay chosen and new ids stay unchosen. */
  const load = useCallback(() => {
    const id = ++reqId.current;
    setLoading(true);
    autonomyApi.resumePreview()
      .then((p) => { if (alive.current && id === reqId.current) { setPreview(p); setError(null); } })
      .catch((e: Error) => { if (alive.current && id === reqId.current) { setPreview(null); setError(e.message); } })
      .finally(() => { if (alive.current && id === reqId.current) setLoading(false); });
  }, []);
  useEffect(load, [load]);

  const held = preview?.held ?? [];
  const expired = preview?.expired ?? [];
  const missed = preview?.missed ?? [];
  const allChosen = held.every((h) => heldChoices[h.id] === 'run' || heldChoices[h.id] === 'discard');
  const canResume = preview !== null && !loading && !sending && allChosen;

  const choose = (id: string, choice: 'run' | 'discard') => {
    if (sending || loading) return;
    setHeldChoices((m) => ({ ...m, [id]: choice }));
  };
  const chooseAll = (choice: 'run' | 'discard') => {
    if (sending || loading) return;
    setHeldChoices((m) => {
      const next = { ...m };
      for (const h of held) next[h.id] = choice;
      return next;
    });
  };
  const setMissedChoice = (id: string, choice: 'run' | 'skip' | 'later') => {
    if (sending) return;
    setMissedChoices((m) => ({ ...m, [id]: choice }));
  };

  const doResume = async () => {
    if (!preview || sending) return;
    setSending(true);
    setSendError(null);
    const run = held.filter((h) => heldChoices[h.id] === 'run').map((h) => h.id);
    const discard = held.filter((h) => heldChoices[h.id] === 'discard').map((h) => h.id);
    try {
      await autonomyApi.resume(run, discard);
      const choices: MissedChoice[] = [];
      for (const m of missed) {
        const c = missedChoices[m.id];
        if (c === 'run' || c === 'skip') choices.push({ id: m.id, name: m.name, run: c === 'run' });
      }
      window.dispatchEvent(new Event('taskbot:pause-changed'));
      onResumed(choices);
      if (alive.current) onClose();
    } catch (e) {
      if (!alive.current) return;
      setSendError(e instanceof Error ? e.message : String(e));
      if (e instanceof ApiError && e.status === 409) {
        // New turns were held while the preview was open. If the pause is gone, close without
        // sending; otherwise reload so the new content renders before another send. Never resend by itself.
        try {
          const st = await autonomyApi.get();
          if (!alive.current) return;
          if (!st.fullyPaused) { onClose(); return; }
        } catch { /* keep the panel open; the reload below shows the current state */ }
        if (!alive.current) return;
        load();
      }
    } finally {
      if (alive.current) setSending(false);
    }
  };

  return (
    <div className="resume-panel" aria-label="Review before resuming">
      <div className="resume-panel__head">
        <span className="obj-section__sublabel">Review what is waiting</span>
        <button type="button" className="link-btn link-btn--small" onClick={onClose} disabled={sending}>Cancel</button>
      </div>
      {error !== null ? (
        <div className="obj-section__error">
          <span className="cfg-error cfg-error--small">{error}</span>
          <button type="button" className="link-btn link-btn--small" onClick={load} disabled={loading}>Retry</button>
        </div>
      ) : preview === null ? (
        <div className="cfg-empty cfg-empty--flat">Loading…</div>
      ) : (
        <>
          <div className="resume-section">
            <div className="resume-section__head">
              <span className="obj-section__sublabel">Held turns ({held.length})</span>
              <span className="resume-section__actions">
                <button type="button" className="link-btn link-btn--small" onClick={() => chooseAll('run')} disabled={sending || loading || held.length === 0}>Run all</button>
                <button type="button" className="link-btn link-btn--small" onClick={() => chooseAll('discard')} disabled={sending || loading || held.length === 0}>Discard all</button>
              </span>
            </div>
            {held.length === 0 ? (
              <div className="cfg-row__sub">None</div>
            ) : (
              <div className="resume-list">
                {held.map((h) => {
                  const choice = heldChoices[h.id];
                  return (
                    <div className="resume-item" key={h.id}>
                      <div className="resume-item__text">
                        <div className="resume-item__title">{h.botName} · {KIND_LABEL[h.kind]}</div>
                        <div className="resume-item__sub">{h.summary}</div>
                        <div className="resume-item__time">{fmt(h.heldAt)}</div>
                        {h.kind === 'interrupted' && <div className="resume-item__hint">Was stopped mid-way: check what already happened before running it again.</div>}
                      </div>
                      <div className="resume-item__choices">
                        <button type="button" className={`cfg-btn cfg-btn--secondary resume-item__btn${choice === 'run' ? ' is-chosen' : ''}`} aria-pressed={choice === 'run'} disabled={sending || loading} onClick={() => choose(h.id, 'run')}>Run</button>
                        <button type="button" className={`cfg-btn cfg-btn--secondary resume-item__btn${choice === 'discard' ? ' is-chosen' : ''}`} aria-pressed={choice === 'discard'} disabled={sending || loading} onClick={() => choose(h.id, 'discard')}>Discard</button>
                        <span className="resume-item__state">{choice === 'run' ? 'Will run' : choice === 'discard' ? 'Will be discarded' : 'No choice yet'}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          <div className="resume-section">
            <div className="resume-section__head">
              <span className="obj-section__sublabel">Expired approvals ({expired.length})</span>
            </div>
            <div className="cfg-row__sub">These will not run. Ask again if still wanted.</div>
            {expired.length === 0 ? (
              <div className="cfg-row__sub">None</div>
            ) : (
              <div className="resume-list">
                {expired.map((a) => (
                  <div className="resume-item" key={a.id}>
                    <div className="resume-item__text">
                      <div className="resume-item__title">{a.botName}</div>
                      <div className="resume-item__sub">{a.title}</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="resume-section">
            <div className="resume-section__head">
              <span className="obj-section__sublabel">Missed runs ({missed.length})</span>
            </div>
            {missed.length === 0 ? (
              <div className="cfg-row__sub">None</div>
            ) : (
              <div className="resume-list">
                {missed.map((m) => (
                  <div className="resume-item" key={m.id}>
                    <div className="resume-item__text">
                      <div className="resume-item__title">{m.name}</div>
                      <div className="resume-item__sub">{missedWhen(m)}</div>
                    </div>
                    <div className="resume-item__choices">
                      <select
                        className="text-input resume-item__select"
                        value={missedChoices[m.id] ?? 'later'}
                        disabled={sending}
                        aria-label={`What to do with ${m.name} when resuming`}
                        onChange={(e) => setMissedChoice(m.id, e.target.value as 'run' | 'skip' | 'later')}
                      >
                        {m.kind !== 'briefing' && <option value="run">Run once</option>}
                        <option value="skip">Skip</option>
                        <option value="later">Decide later</option>
                      </select>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
      {sendError !== null && <div className="cfg-error cfg-error--small">{sendError}</div>}
      <div className="resume-panel__foot">
        <button type="button" className="cfg-btn cfg-btn--primary" disabled={!canResume} onClick={doResume}>{sending ? 'Resuming…' : 'Resume'}</button>
      </div>
    </div>
  );
}