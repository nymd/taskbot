import { useCallback, useEffect, useState, type ReactNode } from 'react';
import type { Commitment, CommitmentDirection } from './api';
import { commitmentsApi } from './api';
import { ConfirmButton, Field, shortDate } from '../config/ui';
import { Section } from '../objectives/ObjectivesSection';

export function CommitmentsSection() {
  const [items, setItems] = useState<Commitment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [direction, setDirection] = useState<CommitmentDirection>('by_user');
  const [counterparty, setCounterparty] = useState('');
  const [summary, setSummary] = useState('');
  const [due, setDue] = useState('');
  const load = useCallback(() => {
    commitmentsApi.list()
      .then((r) => { setItems(r.items); setError(null); })
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  const setStatus = (id: string, status: Commitment['status']) => {
    setError(null);
    return commitmentsApi.setStatus(id, status).then(load).catch((e: Error) => setError(e.message));
  };
  const remove = (id: string) => {
    setError(null);
    return commitmentsApi.remove(id).then(load).catch((e: Error) => setError(e.message));
  };
  const add = () => {
    setFormError(null);
    const dueMs = due ? new Date(due).getTime() : null;
    commitmentsApi.add({ direction, counterparty: counterparty.trim(), summary: summary.trim(), dueAt: dueMs !== null && Number.isNaN(dueMs) ? null : dueMs })
      .then(() => { setCounterparty(''); setSummary(''); setDue(''); load(); })
      .catch((e: Error) => setFormError(e.message));
  };
  const renderRow = (c: Commitment, actions: ReactNode) => (
    <div className="cfg-row" key={c.id}>
      <div className="cfg-row__text">
        <div className="obj-row__title">{c.summary}</div>
        <div className="cfg-row__sub">
          {c.counterparty}{c.dueAt !== null ? ` · due ${shortDate(c.dueAt)}` : ''}
        </div>
        {c.status === 'proposed' && (
          <div className="cfg-row__sub">{c.direction === 'by_user' ? 'You owe' : 'Owed to you'}</div>
        )}
      </div>
      {actions}
    </div>
  );
  return (
    <Section title="Commitments" error={error} onRetry={load}>
      {items === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : (
        <>
          {(() => {
            const proposed = items.filter((c) => c.status === 'proposed');
            const owe = items.filter((c) => c.status === 'open' && c.direction === 'by_user');
            const owed = items.filter((c) => c.status === 'open' && c.direction === 'to_user');
            return (
              <>
                {proposed.length > 0 && (
                  <>
                    <div className="obj-section__sublabel">Waiting for you</div>
                    <div className="cfg-card">
                      {proposed.map((c) => renderRow(c, (
                        <>
                          <button type="button" className="cfg-btn cfg-btn--secondary obj-row__act" onClick={() => setStatus(c.id, 'open')}>Track</button>
                          <ConfirmButton className="cfg-btn cfg-btn--secondary obj-row__act" confirmLabel="Discard" title="Discard this" onConfirm={() => remove(c.id)}>Discard</ConfirmButton>
                        </>
                      )))}
                    </div>
                  </>
                )}
                {owe.length > 0 && (
                  <>
                    <div className="obj-section__sublabel">You owe</div>
                    <div className="cfg-card">
                      {owe.map((c) => renderRow(c, (
                        <>
                          <button type="button" className="cfg-btn cfg-btn--secondary obj-row__act" onClick={() => setStatus(c.id, 'done')}>Done</button>
                          <ConfirmButton className="cfg-btn cfg-btn--secondary obj-row__act" confirmLabel="Drop" title="Drop this" onConfirm={() => setStatus(c.id, 'dropped')}>Drop</ConfirmButton>
                        </>
                      )))}
                    </div>
                  </>
                )}
                {owed.length > 0 && (
                  <>
                    <div className="obj-section__sublabel">Owed to you</div>
                    <div className="cfg-card">
                      {owed.map((c) => renderRow(c, (
                        <>
                          <button type="button" className="cfg-btn cfg-btn--secondary obj-row__act" onClick={() => setStatus(c.id, 'done')}>Done</button>
                          <ConfirmButton className="cfg-btn cfg-btn--secondary obj-row__act" confirmLabel="Drop" title="Drop this" onConfirm={() => setStatus(c.id, 'dropped')}>Drop</ConfirmButton>
                        </>
                      )))}
                    </div>
                  </>
                )}
              </>
            );
          })()}
        </>
      )}
      <div className="cfg-editor obj-add">
        <div className="obj-add__title">Add a commitment</div>
        <div className="obj-add__grid">
          <Field label="Direction" htmlFor="brief-commit-direction">
            <select id="brief-commit-direction" className="text-input" value={direction} onChange={(e) => setDirection(e.target.value as CommitmentDirection)}>
              <option value="by_user">I owe</option>
              <option value="to_user">Owed to me</option>
            </select>
          </Field>
          <Field label="Counterparty" htmlFor="brief-commit-counterparty">
            <input id="brief-commit-counterparty" className="text-input" value={counterparty} onChange={(e) => setCounterparty(e.target.value)} />
          </Field>
          <Field label="Summary" htmlFor="brief-commit-summary">
            <input id="brief-commit-summary" className="text-input" value={summary} onChange={(e) => setSummary(e.target.value)} />
          </Field>
          <Field label="Due" htmlFor="brief-commit-due">
            <input id="brief-commit-due" className="text-input" type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} />
          </Field>
        </div>
        {formError && <div className="cfg-error cfg-error--small">{formError}</div>}
        <div className="cfg-editor__actions">
          <button type="button" className="cfg-btn cfg-btn--primary" onClick={add} disabled={!summary.trim()}>Add</button>
        </div>
      </div>
    </Section>
  );
}