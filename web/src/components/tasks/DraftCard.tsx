import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../../lib/api';
import { Icon } from '../Icon';
import { tasksApi, type TaskDraft } from './tasksApi';

function escapeCf(s: string): string {
  return s.replace(/[\p{Cf}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`);
}

function errorMessage(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

/** Split on commas that are outside double quotes, so `"Smith, Michelle" <m@x.io>` stays one recipient. */
function splitRecipients(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (const ch of s) {
    if (ch === '"') { quoted = !quoted; cur += ch; }
    else if (ch === ',' && !quoted) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

export function DraftCard({ draft, onChanged }: { draft: TaskDraft; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [to, setTo] = useState(draft.to.join(', '));
  const [cc, setCc] = useState(draft.cc.join(', '));
  const [bcc, setBcc] = useState(draft.bcc.join(', '));
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // After a 409 the draft changed on the server: record the rev that 409'd. "Review changes"
  // stays disabled until a refetch has completed after the 409 — even when the refetched draft
  // kept the same rev (stale attempt or changed account); Send and Save stay disabled until
  // the user has pressed "Review changes" for the current rev, and a rev, attempt or accountId
  // that changes again after the press requires it again.
  const [staleRev, setStaleRev] = useState<number | null>(null);
  const [staleRefetched, setStaleRefetched] = useState(false);
  // The rev the form was opened against: Save must send this, not the rev of a draft refetched
  // mid-edit, or it would silently overwrite a newer agent draft with the older typed text.
  const editBaseRev = useRef(draft.rev);
  const [reviewedRev, setReviewedRev] = useState<number | null>(null);
  const [reviewedAttempt, setReviewedAttempt] = useState<number | null>(null);
  const [reviewedAccountId, setReviewedAccountId] = useState<string | null>(null);
  const needsReview = staleRev !== null || (reviewedRev !== null && (draft.rev > reviewedRev || draft.attempt !== reviewedAttempt || draft.accountId !== reviewedAccountId));
  const canReview = staleRev === null || staleRefetched;

  const syncFields = (d: TaskDraft) => {
    setTo(d.to.join(', '));
    setCc(d.cc.join(', '));
    setBcc(d.bcc.join(', '));
    setSubject(d.subject);
    setBody(d.body);
  };

  // A refetched draft replaces the fields only while not editing, so typing is never overwritten.
  useEffect(() => {
    if (editing) return;
    syncFields(draft);
  }, [draft, editing]);

  // A refetch that lands after a 409 (a new draft object from the parent) unblocks "Review changes".
  useEffect(() => {
    if (staleRev !== null) setStaleRefetched(true);
  }, [draft]);

  const cancel = () => {
    syncFields(draft);
    setErr(null);
    setEditing(false);
  };

  const reviewChanges = () => {
    syncFields(draft);
    editBaseRev.current = draft.rev;
    setErr(null);
    setStaleRev(null);
    setReviewedRev(draft.rev);
    setReviewedAttempt(draft.attempt);
    setReviewedAccountId(draft.accountId);
  };

  const discard = async () => {
    if (!confirm('Discard this draft? It cannot be undone.')) return;
    setBusy(true);
    setErr(null);
    try {
      await tasksApi.discardDraft(draft.id, draft.rev);
      onChanged();
    } catch (e) {
      setErr(errorMessage(e, 'Could not discard the draft.'));
    } finally {
      setBusy(false);
    }
  };

  // "Hide" only works for a plain draft: hiding it away is reversible, and the collapsed card can
  // bring it back. A failed or unknown draft has a possible send outcome, so it stays put.
  const hideable = draft.status === 'draft';

  if (dismissed && draft.status === 'draft' && !editing) {
    return (
      <div className="draft-card draft-card--dismissed">
        <div className="draft-card__top">
          <div className="draft-card__title">Email — hidden</div>
          <button type="button" className="link-btn link-btn--small" onClick={() => setDismissed(false)}>Show draft</button>
        </div>
        <div className="draft-card__thread">Hidden for now. It is still here — nothing was sent or discarded.</div>
      </div>
    );
  }

  const save = async () => {
    setBusy(true);
    setErr(null);
    const patch = {
      to: splitRecipients(to),
      cc: splitRecipients(cc),
      bcc: splitRecipients(bcc),
      subject,
      body,
    };
    try {
      await tasksApi.updateDraft(draft.id, editBaseRev.current, patch);
      setEditing(false);
      onChanged();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setErr('This draft changed. Review the changes before saving again.');
        setStaleRev(draft.rev);
        setStaleRefetched(false);
        setReviewedRev(null);
        onChanged();
      } else {
        setErr(errorMessage(e, 'Could not save the draft.'));
      }
    } finally {
      setBusy(false);
    }
  };

  const send = async (checkedSent?: true) => {
    if (checkedSent && !confirm('I checked my Sent folder. Send it anyway?')) return;
    setBusy(true);
    setErr(null);
    try {
      await tasksApi.sendDraft(draft, checkedSent);
      onChanged();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setErr('This draft changed. Review the changes before sending again.');
        setStaleRev(draft.rev);
        setStaleRefetched(false);
        setReviewedRev(null);
        onChanged();
      } else {
        setErr(errorMessage(e, 'Could not send the draft.'));
      }
    } finally {
      setBusy(false);
    }
  };

  const from = draft.from ?? 'No account selected';

  if (draft.status === 'sending') {
    return (
      <div className="draft-card">
        <div className="draft-card__sending">
          <span className="cfg-spinner" />
          <span>Sending…</span>
        </div>
      </div>
    );
  }

  return (
    <div className="draft-card">
      <div className="draft-card__top">
        <div className="draft-card__title">{draft.status === 'sent' ? 'Email — sent' : 'Email'}</div>
        {!editing && draft.status !== 'sent' && (
          <span className="draft-card__top-actions">
            {hideable && (
              <button type="button" className="link-btn link-btn--small draft-card__hide" onClick={() => setDismissed(true)} aria-label="Hide this draft" title="Hide it from the task for now — nothing is deleted">
                Hide
              </button>
            )}
            <button type="button" className="draft-card__close icon-btn icon-btn--plain" onClick={discard} disabled={busy} aria-label="Discard draft" title="Discard this draft for good">
              <Icon name="close" size={14} opacity={0.66} />
            </button>
          </span>
        )}
      </div>

      {draft.threadId && <div className="draft-card__thread">Reply in thread</div>}

      {editing ? (
        <div className="draft-card__edit">
          <div className="draft-card__row">
            <span className="draft-card__label">From</span>
            <span className="draft-card__value">{escapeCf(from)}</span>
          </div>
          <label className="draft-card__field">
            <span className="draft-card__label">To</span>
            <input type="text" className="text-input" value={to} onChange={(e) => setTo(e.target.value)} disabled={busy} />
          </label>
          <label className="draft-card__field">
            <span className="draft-card__label">Cc</span>
            <input type="text" className="text-input" value={cc} onChange={(e) => setCc(e.target.value)} disabled={busy} />
          </label>
          <label className="draft-card__field">
            <span className="draft-card__label">Bcc</span>
            <input type="text" className="text-input" value={bcc} onChange={(e) => setBcc(e.target.value)} disabled={busy} />
          </label>
          <label className="draft-card__field">
            <span className="draft-card__label">Subject</span>
            <input type="text" className="text-input" value={subject} onChange={(e) => setSubject(e.target.value)} disabled={busy} readOnly={!!draft.threadId} />
          </label>
          <label className="draft-card__field">
            <span className="draft-card__label">Body</span>
            <textarea className="text-input draft-card__body-input" value={body} onChange={(e) => setBody(e.target.value)} rows={8} disabled={busy} />
          </label>
          {err && <div className="draft-card__error" role="alert">{err}</div>}
          <div className="draft-card__buttons">
            <button type="button" className="btn btn--secondary btn--sm" onClick={cancel} disabled={busy}>Cancel</button>
            <span className="draft-card__buttons-right">
              {needsReview && (
                <button type="button" className="btn btn--secondary btn--sm" onClick={reviewChanges} disabled={!canReview}>Review changes</button>
              )}
              <button type="button" className="btn btn--primary btn--sm" onClick={save} disabled={busy || needsReview}>Save</button>
            </span>
          </div>
        </div>
      ) : (
        <>
          <div className="draft-card__row">
            <span className="draft-card__label">To</span>
            <span className="draft-card__value">{escapeCf(draft.to.join('\n')) || '—'}</span>
          </div>
          {draft.cc.length > 0 && (
            <div className="draft-card__row">
              <span className="draft-card__label">Cc</span>
              <span className="draft-card__value">{escapeCf(draft.cc.join('\n'))}</span>
            </div>
          )}
          {draft.bcc.length > 0 && (
            <div className="draft-card__row">
              <span className="draft-card__label">Bcc</span>
              <span className="draft-card__value">{escapeCf(draft.bcc.join('\n'))}</span>
            </div>
          )}
          <div className="draft-card__row">
            <span className="draft-card__label">From</span>
            <span className="draft-card__value">{escapeCf(from)}</span>
          </div>
          <div className="draft-card__row">
            <span className="draft-card__label">Subject</span>
            <span className="draft-card__value">{escapeCf(draft.subject) || '(no subject)'}</span>
          </div>
          <div className="draft-card__body">{escapeCf(draft.body)}</div>

          {draft.status === 'unknown' && (
            <div className="draft-card__unknown">
              We couldn't confirm whether this was sent. Check your Sent folder first.
            </div>
          )}
          {draft.status === 'failed' && draft.error && (
            <div className="draft-card__failed" role="alert">{draft.error}</div>
          )}
          {err && <div className="draft-card__error" role="alert">{err}</div>}

          {draft.status === 'sent' ? (
            <div className="draft-card__sent">Sent</div>
          ) : (
            <div className="draft-card__buttons">
              {draft.status === 'unknown' ? (
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => send(true)} disabled={busy || needsReview}>
                  I checked, send it
                </button>
              ) : (
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => { editBaseRev.current = draft.rev; setEditing(true); }} disabled={busy}>
                  Edit
                </button>
              )}
              <span className="draft-card__buttons-right">
                {needsReview && (
                  <button type="button" className="btn btn--secondary btn--sm" onClick={reviewChanges} disabled={!canReview}>Review changes</button>
                )}
                {draft.status !== 'unknown' && (
                  <button type="button" className="btn btn--primary btn--sm" onClick={() => send()} disabled={busy || !draft.from || needsReview}>
                    Send
                  </button>
                )}
              </span>
            </div>
          )}
        </>
      )}
    </div>
  );
}