import { useCallback, useEffect, useState } from 'react';
import type { Delegation, DelegationExecutor } from './api';
import { delegationsApi } from './api';
import { ConfirmButton } from '../config/ui';
import { Section } from '../objectives/ObjectivesSection';

const EXECUTOR_LABEL: Record<DelegationExecutor, string> = {
  subagent: 'Subagent',
  'claude-code': 'Claude Code',
  codex: 'Codex',
};

const ACTIVE: Delegation['status'][] = ['waiting', 'running'];
const FINISHED: Delegation['status'][] = ['accepted', 'rejected', 'failed'];

function DelegationRow({ d, act }: { d: Delegation; act: (fn: () => Promise<unknown>) => void }) {
  const [showResult, setShowResult] = useState(false);
  return (
    <div className="obj-row">
      <div className="obj-row__text obj-row__text--wrap">
        <div className="obj-row__meta">
          <span>{EXECUTOR_LABEL[d.executor]}</span>
          {d.project && <><span aria-hidden>·</span><span className="obj-row__path">{d.project}</span></>}
        </div>
        <div className="obj-row__detail-text">{d.brief}</div>
      </div>
      <button type="button" className="cfg-btn cfg-btn--secondary obj-row__act" onClick={() => setShowResult((v) => !v)} aria-expanded={showResult}>
        {showResult ? 'Hide result' : 'Show result'}
      </button>
      {d.status === 'review' && (
        <>
          <button type="button" className="cfg-btn cfg-btn--primary obj-row__act" onClick={() => act(() => delegationsApi.accept(d.id))}>Accept</button>
          <button type="button" className="cfg-btn cfg-btn--secondary obj-row__act" onClick={() => act(() => delegationsApi.reject(d.id))}>Reject</button>
        </>
      )}
      {ACTIVE.includes(d.status) && (
        <ConfirmButton className="cfg-btn cfg-btn--secondary obj-row__act" confirmLabel="Cancel" title="Cancel this delegation" onConfirm={() => act(() => delegationsApi.cancel(d.id))}>Cancel</ConfirmButton>
      )}
      {showResult && (
        <div className="obj-row__detail">
          <div className="obj-row__detail-text">{d.result}</div>
        </div>
      )}
    </div>
  );
}

export function DelegationsSection() {
  const [items, setItems] = useState<Delegation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    let alive = true;
    delegationsApi.list()
      .then((r) => { if (alive) { setItems(r.items); setError(null); } })
      .catch((e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, []);
  useEffect(load, [load]);
  const active = items?.some((d) => ACTIVE.includes(d.status)) ?? false;
  useEffect(() => {
    if (!active) return;
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [active, load]);
  const act = (fn: () => Promise<unknown>) => {
    setError(null);
    fn().then(load).catch((e: Error) => setError(e.message));
  };
  const renderRows = (list: Delegation[]) => (
    <div className="obj-list">{list.map((d) => <DelegationRow key={d.id} d={d} act={act} />)}</div>
  );
  return (
    <Section title="Delegated work" error={error} onRetry={load}>
      {items === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : (
        (() => {
          const review = items.filter((d) => d.status === 'review');
          const inProgress = items.filter((d) => ACTIVE.includes(d.status));
          const finished = items
            .filter((d) => FINISHED.includes(d.status))
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, 10);
          if (review.length === 0 && inProgress.length === 0 && finished.length === 0) {
            return <div className="cfg-empty cfg-empty--flat">Nothing delegated yet.</div>;
          }
          return (
            <>
              {review.length > 0 && (
                <>
                  <div className="obj-section__sublabel">Waiting for your review</div>
                  {renderRows(review)}
                </>
              )}
              {inProgress.length > 0 && (
                <>
                  <div className="obj-section__sublabel">In progress</div>
                  {renderRows(inProgress)}
                </>
              )}
              {finished.length > 0 && (
                <>
                  <div className="obj-section__sublabel">Finished</div>
                  {renderRows(finished)}
                </>
              )}
            </>
          );
        })()
      )}
    </Section>
  );
}