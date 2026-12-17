import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api';
import type { ApprovalRecord } from './inboxApi';
import { inboxApi } from './inboxApi';

const APPROVAL_OUTCOME: Record<Exclude<ApprovalRecord['status'], 'pending'>, string> = {
  allowed: 'Allowed once',
  always: 'Always allowed',
  denied: 'Not allowed',
  expired: 'Expired',
};

/** If the raw detail JSON has a top-level string body/message/text field, return it for a readable view. */
function readableMessage(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  for (const key of ['body', 'message', 'text']) {
    const value = (parsed as Record<string, unknown>)[key];
    if (typeof value === 'string') return value;
  }
  return null;
}

export function ApprovalInline({
  approvalId,
  onDecided,
  onPairStateChange,
  onReviewChange,
}: {
  approvalId: string;
  onDecided: () => void;
  onPairStateChange?: (pairVisible: boolean) => void;
  onReviewChange?: (reviewing: boolean) => void;
}) {
  const [approval, setApproval] = useState<ApprovalRecord | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const load = useCallback(() => setAttempt((a) => a + 1), []);

  useEffect(() => {
    let alive = true;
    setApproval(null);
    setLoadError(null);
    setError(null);
    inboxApi.approval(approvalId)
      .then((r) => { if (alive) setApproval(r.approval); })
      .catch((e: unknown) => { if (alive) setLoadError(e instanceof Error ? e.message : 'Could not load this approval.'); });
    return () => { alive = false; };
  }, [approvalId, attempt]);

  const pairVisible = approval !== null && approval.status === 'pending';
  useEffect(() => { onPairStateChange?.(pairVisible); }, [pairVisible, onPairStateChange]);
  // Once the request has been answered there is nothing left to review: the row shows its outcome instead.
  const settled = approval !== null && approval.status !== 'pending';
  useEffect(() => { onReviewChange?.(settled); }, [settled, onReviewChange]);

  const decide = async (decision: 'allow' | 'deny') => {
    setBusy(true);
    setError(null);
    try {
      await api.approve(approvalId, decision);
      onDecided();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not decide this approval.');
    } finally {
      setBusy(false);
    }
  };

  const messageText = approval !== null ? readableMessage(approval.detail) : null;

  return (
    <div className="inbox-approval">
      {loadError && (
        <div className="inbox-approval__loaderror" role="alert">
          <span>{loadError}</span>
          <button type="button" className="cfg-btn cfg-btn--secondary inbox-row__action" onClick={load}>Retry</button>
        </div>
      )}
      {!loadError && approval === null && <div className="inbox-approval__loading">Loading…</div>}
      {!loadError && approval !== null && (
        <>
          <div className="inbox-approval__tool">{approval.tool.replace(/_/g, ' ').toLowerCase()}</div>
          <pre className="inbox-approval__detail">{approval.detail}</pre>
          {messageText !== null && (
            <div className="inbox-approval__message">
              <div className="inbox-approval__message-label">Message text</div>
              <div className="inbox-approval__message-body">{messageText}</div>
            </div>
          )}
          {approval.status === 'pending' ? (
            <>
              <div className="inbox-approval__actions">
                <button type="button" className="cfg-btn cfg-btn--secondary inbox-approval__action" disabled={busy} onClick={() => decide('deny')}>Don't allow</button>
                <button type="button" className="cfg-btn cfg-btn--primary inbox-approval__action" disabled={busy || approval.paused} onClick={() => decide('allow')}>Allow</button>
              </div>
              {approval.paused && <div className="inbox-approval__paused">Unpause taskbot under Objectives to allow this.</div>}
              {error && <div className="inbox-row__error" role="alert">{error}</div>}
            </>
          ) : (
            <div className={`inbox-approval__outcome is-${approval.status}`}>{APPROVAL_OUTCOME[approval.status] ?? approval.status}</div>
          )}
        </>
      )}
    </div>
  );
}
