import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Objective } from '@shared/types';
import { useVersion } from '../../configStore';
import { objectivesApi } from './api';
import { Glyph } from '../config/glyphs';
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

function ObjectiveRow({ o, onChanged }: { o: Objective; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const done = o.steps.filter((s) => s.done).length;
  const hasDetail = Boolean(o.detail) || o.steps.length > 0 || Boolean(o.evidence);
  const [err, setErr] = useState<string | null>(null);
  const act = (fn: () => Promise<unknown>) => { setErr(null); fn().then(onChanged).catch((e: Error) => setErr(e.message)); };
  return (
    <div className={`obj-row is-${o.status}`}>
      <button type="button" className="obj-row__open" onClick={() => hasDetail && setOpen((v) => !v)} aria-expanded={open} disabled={!hasDetail}>
        <span className={`obj-row__check is-${o.status}`} aria-hidden>{o.status === 'done' ? <Glyph name="check_circle" size={18} /> : <span className="obj-row__ring" />}</span>
        <span className="obj-row__text">
          <span className="obj-row__title">{o.title}</span>
          <span className="obj-row__meta">
            {o.steps.length > 0 && <span>{done} / {o.steps.length} steps</span>}
            {o.status === 'blocked' && o.blocker && <>{o.steps.length > 0 && <span aria-hidden>·</span>}<span className="obj-row__blocker">Blocked: {o.blocker}</span></>}
            {o.nextCheckAt != null && <>{(o.steps.length > 0 || (o.status === 'blocked' && o.blocker)) && <span aria-hidden>·</span>}<span>{nextRunLabel(o.nextCheckAt)}</span></>}
          </span>
        </span>
      </button>
      <span className="obj-row__group">
        <span className={`task-chip is-${o.status}`}>{statusLabel(o.status)}</span>
        {PAUSABLE.includes(o.status) && <button type="button" className="cfg-btn cfg-btn--secondary obj-row__act" onClick={() => act(() => objectivesApi.setStatus(o.id, 'paused'))}>Pause</button>}
        {RESUMABLE.includes(o.status) && <button type="button" className="cfg-btn cfg-btn--secondary obj-row__act" onClick={() => act(() => objectivesApi.setStatus(o.id, 'active'))}>Resume</button>}
        {!FINISHED.includes(o.status) && <ConfirmButton className="cfg-btn cfg-btn--secondary obj-row__act" confirmLabel="Cancel objective" title="Cancel this objective" onConfirm={() => act(() => objectivesApi.setStatus(o.id, 'canceled'))}>Cancel</ConfirmButton>}
        <ConfirmButton className="cfg-btn cfg-btn--secondary obj-row__act" confirmLabel="Delete objective" title="Delete this objective" onConfirm={() => act(() => objectivesApi.remove(o.id))}>Delete</ConfirmButton>
      </span>
      {err && <div className="cfg-error cfg-error--small obj-row__err">{err}</div>}
      {open && hasDetail && (
        <div className="obj-row__detail">
          {o.detail && <div className="obj-row__detail-text">{o.detail}</div>}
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
  const [showFinished, setShowFinished] = useState(false);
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
          <div className="obj-list">{open.map((o) => <ObjectiveRow key={o.id} o={o} onChanged={reload} />)}</div>
          {finished.length > 0 && (
            <>
              <button type="button" className="link-btn obj-finished-toggle" aria-expanded={showFinished} onClick={() => setShowFinished((v) => !v)}>
                {showFinished ? 'Hide' : 'Show'} Finished ({finished.length})
              </button>
              {showFinished && <div className="obj-list">{finished.map((o) => <ObjectiveRow key={o.id} o={o} onChanged={reload} />)}</div>}
            </>
          )}
        </>
      )}
    </Section>
  );
}
