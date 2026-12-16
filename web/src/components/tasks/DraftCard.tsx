import { useEffect, useState } from 'react';
import { ApiError } from '../../lib/api';
import { tasksApi, type TaskDraft } from './tasksApi';

function escapeCf(s: string): string {
  return s.replace(/[\p{Cf}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`);
}

function errorMessage(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

export function DraftCard({ draft, onChanged }: { draft: TaskDraft; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [to, setTo] = useState(draft.to.join(', '));
  const [cc, setCc] = useState(draft.cc.join(', '));
  const [bcc, setBcc] = useState(draft.bcc.join(', '));
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setTo(draft.to.join(', '));
    setCc(draft.cc.join(', '));
    setBcc(draft.bcc.join(', '));
    setSubject(draft.subject);
    setBody(draft.body);
  }, [draft.to, draft.cc, draft.bcc, draft.subject, draft.body]);

  const discard = async () => {
    if (!confirm('Discard this draft?')) return;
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

  const save = async () => {
    setBusy(true);
    setErr(null);
    const patch = {
      to: to.split(',').map((s) => s.trim()).filter(Boolean),
      cc: cc.split(',').map((s) => s.trim()).filter(Boolean),
      bcc: bcc.split(',').map((s) => s.trim()).filter(Boolean),
      subject,
      body,
    };
    try {
      await tasksApi.updateDraft(draft.id, draft.rev, patch);
      setEditing(false);
      onChanged();
    } catch (e) {
      setErr(errorMessage(e, 'Could not save the draft.'));
    } finally {
      setBusy(false);
    }
  };

  const send = async (checkedSent?: true) => {
    if (checkedSent && !confirm('I checked my Sent folder. Send it anyway?')) return;
    setBusy(true);
    setErr(null);
    try {
      await tasksApi.sendDraft(draft.id, draft.rev, checkedSent);
      onChanged();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setErr('This draft changed. Check it again before sending.');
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

  if (draft.status === 'sent') {
    return (
      <div className="draft-card">
        <div className="draft-card__sent">Sent</div>
      </div>
    );
  }

  return (
    <div className="draft-card">
      <div className="draft-card__head">
        <div className="draft-card__title">Email</div>
        {!editing && (
          <button type="button" className="draft-card__close icon-btn icon-btn--plain" onClick={discard} disabled={busy} aria-label="Discard" title="Discard">
            <Icon name="close" size={14} opacity={0.66} />
          </button>
        )}
      </div>

      {draft.threadId && <div className="draft-card__thread">Reply in thread</div>}

      {editing ? (
        <div className="draft-card__edit">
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
            <input type="text" className="text-input" value={subject} onChange={(e) => setSubject(e.target.value)} disabled={busy} />
          </label>
          <label className="draft-card__field">
            <span className="draft-card__label">Body</span>
            <textarea className="text-input draft-card__body-input" value={body} onChange={(e) => setBody(e.target.value)} rows={8} disabled={busy} />
          </label>
          {err && <div className="draft-card__error" role="alert">{err}</div>}
          <div className="draft-card__actions">
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setEditing(false)} disabled={busy}>Cancel</button>
            <button type="button" className="btn btn--primary btn--sm" onClick={save} disabled={busy}>Save</button>
          </div>
        </div>
      ) : (
        <>
          <div className="draft-card__row">
            <span className="draft-card__label">To</span>
            <span className="draft-card__value">{escapeCf(draft.to.join(', ')) || '—'}</span>
          </div>
          {draft.cc.length > 0 && (
            <div className="draft-card__row">
              <span className="draft-card__label">Cc</span>
              <span className="draft-card__value">{escapeCf(draft.cc.join(', '))}</span>
            </div>
          )}
          {draft.bcc.length > 0 && (
            <div className="draft-card__row">
              <span className="draft-card__label">Bcc</span>
              <span className="draft-card__value">{escapeCf(draft.bcc.join(', '))}</span>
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

          <div className="draft-card__actions">
            {draft.status === 'unknown' ? (
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => send(true)} disabled={busy}>
                I checked, send it
              </button>
            ) : (
              <>
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => setEditing(true)} disabled={busy}>
                  Edit
                </button>
                <button type="button" className="btn btn--primary btn--sm" onClick={() => send()} disabled={busy || !draft.from}>
                  Send
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

import { Icon } from '../Icon';