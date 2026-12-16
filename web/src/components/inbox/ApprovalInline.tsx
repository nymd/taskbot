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

/** The server serializes approval arguments as one JSON string; try to present it as readable text. */
export function formatApprovalDetail(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  const lines: string[] = [];
  const walk = (value: unknown, key?: string) => {
    if (value !== null && typeof value === 'object') {
      lines.push(`${key ? `${key}:` : ''}${Array.isArray(value) ? '' : ' {'}`);
      if (Array.isArray(value)) {
        for (const v of value) walk(v);
      } else {
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) walk(v, k);
      }
      lines.push('}');
      return;
    }
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    lines.push(`${key ? `${key}: ` : ''}${text ?? 'null'}`);
  };
  walk(parsed);
  return lines.join('\n').trim();
}

export function ApprovalInline({ approvalId, onDecided }: { approvalId: string; onDecided: () => void }) {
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
          <pre className="inbox-approval__detail">{formatApprovalDetail(approval.detail)}</pre>
          {approval.status === 'pending' ? (
            <>
              <div className="inbox-approval__actions">
                <button type="button" className="cfg-btn cfg-btn--secondary inbox-approval__action" disabled={busy} onClick={() => decide('deny')}>Don't allow</button>
                <button type="button" className="cfg-btn cfg-btn--primary inbox-approval__action" disabled={busy || approval.paused} onClick={() => decide('allow')}>Allow</button>
              </div>
              {approval.paused && <div className="inbox-approval__paused">Unpause grokbot under Objectives to allow this.</div>}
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
