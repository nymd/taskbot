import { memo, useCallback, useEffect, useRef, useState } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useConfigUI, useVersion } from '../../configStore';
import { setDetailsOpen, useFormFactor, useStore } from '../../store';
import { relativeShort } from '../../lib/time';
import { Glyph } from '../config/glyphs';
import { Icon } from '../Icon';
import '../config/ui';
import { ConfirmButton } from '../config/ui';
import './documents.css';
import { documentsApi } from './api';
import type { DeliverableOrigin, DeliverableSummary, DeliverableVersion } from './api';

const ORIGIN_LABEL: Record<DeliverableOrigin, string> = { user: 'Yours', routine: 'Routine', self: 'Bot' };

function updatedLabel(ts: number): string {
  const r = relativeShort(ts);
  return r === 'now' ? 'Updated just now' : `Updated ${r} ago`;
}

function createdLabel(ts: number): string {
  const r = relativeShort(ts);
  return r === 'now' ? 'just now' : `${r} ago`;
}

/** Same markdown as Markdown.tsx, except images render as their alt text and are never requested. */
const markdownComponents: Components = {
  a: ({ node: _n, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />,
  table: ({ node: _n, ...props }) => (<div className="md-table"><table {...props} /></div>),
  img: ({ node: _n, alt, src: _src, ...props }) => <span {...props}>{alt}</span>,
};

const DocMarkdown = memo(function DocMarkdown({ text }: { text: string }) {
  return (
    <div className="md docs-md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{text}</ReactMarkdown>
    </div>
  );
});

function useDocuments() {
  const v = useVersion('documents');
  const [items, setItems] = useState<DeliverableSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    let alive = true;
    documentsApi.list()
      .then((r) => { if (alive) { setItems(r.items); setError(null); } })
      .catch((e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, []);
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => {
    cleanup.current?.();
    cleanup.current = reload();
    return () => cleanup.current?.();
  }, [v, reload]);
  const bumpDocuments = useCallback(() => { useConfigUI.getState().bump('documents'); }, []);
  return { items, error, reload: bumpDocuments };
}

function DocumentDetail({ id, onChanged, onBack }: { id: string; onChanged: () => void; onBack: () => void }) {
  const [versions, setVersions] = useState<DeliverableVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(() => {
    let alive = true;
    documentsApi.get(id)
      .then((r) => {
        if (!alive) return;
        setVersions(r.versions);
        setError(null);
        setSelected((s) => (s !== null && r.versions.some((v) => v.version === s) ? s : r.versions[0]?.version ?? null));
      })
      .catch((e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [id]);
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => {
    cleanup.current?.();
    cleanup.current = load();
    return () => cleanup.current?.();
  }, [load]);

  const version = versions?.find((v) => v.version === selected) ?? null;

  const act = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    fn().then(() => { load(); onChanged(); }).catch((e: Error) => setActionError(e.message)).finally(() => setBusy(false));
  };

  return (
    <section className="docs-detail">
      <div className="docs-detail__head">
        <button type="button" className="link-btn link-btn--small docs-detail__back" onClick={onBack}><Glyph name="arrow_left" size={14} /> All documents</button>
      </div>
      {versions === null ? (
        error ? (
          <div className="docs-error">
            <div className="cfg-error">{error}</div>
            <button type="button" className="link-btn link-btn--small" onClick={() => { setVersions(null); load(); }}>Retry</button>
          </div>
        ) : (
          <div className="cfg-empty cfg-empty--flat">Loading…</div>
        )
      ) : versions.length === 0 ? (
        <div className="cfg-empty cfg-empty--flat">No documents yet.</div>
      ) : (
        <>
          <div className="docs-detail__versions">
            <label className="docs-detail__version-label" htmlFor={`docs-version-${id}`}>Version</label>
            <select
              id={`docs-version-${id}`}
              className="text-input docs-detail__select"
              value={selected ?? ''}
              onChange={(e) => setSelected(Number(e.target.value))}
            >
              {versions.map((v) => (
                <option key={v.version} value={v.version}>{`v${v.version} — ${v.title}${v.status === 'proposed' ? ' (proposed)' : ''}`}</option>
              ))}
            </select>
          </div>
          {version && (
            <>
              <div className="docs-detail__meta">
                <span className="cfg-chip cfg-chip--muted">{ORIGIN_LABEL[version.origin]}</span>
                <span className="cfg-chip cfg-chip--muted">{version.status === 'proposed' ? 'Proposed' : 'Accepted'}</span>
                <span className="docs-detail__meta-time">{createdLabel(version.createdAt)}</span>
              </div>
              <DocMarkdown text={version.text} />
              <div className="docs-detail__actions">
                {version.status === 'proposed' && (
                  <button type="button" className="cfg-btn cfg-btn--primary docs-detail__act" disabled={busy} onClick={() => act(() => documentsApi.accept(id, version.version))}>Accept</button>
                )}
                <ConfirmButton
                  className="cfg-btn cfg-btn--ghost-danger docs-detail__act"
                  confirmLabel="Delete document"
                  title="Delete this document"
                  disabled={busy}
                  onConfirm={() => documentsApi.remove(id).then(() => { onBack(); onChanged(); }).catch((e: Error) => setActionError(e.message))}
                >
                  Delete
                </ConfirmButton>
              </div>
              {actionError && <div className="cfg-error cfg-error--small">{actionError}</div>}
            </>
          )}
        </>
      )}
    </section>
  );
}

export function DocumentsView() {
  const formFactor = useFormFactor();
  const { items, error, reload } = useDocuments();
  const [openId, setOpenId] = useState<string | null>(null);
  const list = items ?? [];
  return (
    <main className="chat tasks-view">
      <header className="tasks-view__header">
        {formFactor === 'phone' && (
          <button
            type="button"
            className="back-btn"
            onClick={() => { useStore.getState().set({ mobilePane: 'list' }); useConfigUI.getState().setView('chat'); }}
            aria-label="Back to bots"
            title="Back to bots"
          >
            <Glyph name="arrow_left" size={18} opacity={0.8} />
          </button>
        )}
        <div className="tasks-view__title">Documents</div>
      </header>
      <div className="tasks-view__scroll">
        <div className="tasks-view__inner docs-view">
          {openId ? (
            <DocumentDetail id={openId} onChanged={reload} onBack={() => setOpenId(null)} />
          ) : items === null && !error ? (
            <div className="cfg-empty cfg-empty--flat">Loading…</div>
          ) : error ? (
            <div className="docs-error">
              <div className="cfg-error">{error}</div>
              <button type="button" className="link-btn link-btn--small" onClick={reload}>Retry</button>
            </div>
          ) : list.length === 0 ? (
            <div className="docs-empty">
              <div className="tasks-empty__title">No documents yet</div>
              <p className="docs-empty__text">Documents are finished work — reports, plans, notes — that a Bot writes for you to read. Ask for one in chat (“write me a plan for X”): the Bot drafts it here right away, and you review and accept before it counts as final. Files the Bot keeps on its own computer, like data exports or code, live in the Library tab of the Bot’s details panel instead, and are not shown here.</p>
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => useConfigUI.getState().setView('chat')}>Ask for a document</button>
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { const s = useStore.getState(); if (s.selectedBotId) { s.selectBot(s.selectedBotId); setDetailsOpen(true); useConfigUI.getState().setView('chat'); } }}>Browse saved files</button>
              <div className="docs-empty__note">Documents are answers you read; saved files are things the Bot keeps on its computer, like data exports and code, opened from the Library tab of the Bot’s details panel. A Bot answers and saves documents even while its computer sleeps — only listing and downloading its saved files needs the computer awake. If a document never appears, wake the computer from the Bot’s details panel, then ask again.</div>
            </div>
          ) : (
            <div className="docs-list">
              {list.map((d) => (
                <button key={d.id} type="button" className="docs-row" onClick={() => setOpenId(d.id)}>
                  <span className="docs-row__title">{d.title}</span>
                  <span className="docs-row__meta">
                    <span className="cfg-chip cfg-chip--muted">v{d.latestVersion}</span>
                    {d.latestStatus === 'proposed' && <span className="docs-row__chip">Waiting for you</span>}
                    <span className="docs-row__time">{updatedLabel(d.updatedAt)}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </main>
  );
}

/** Sidebar entry for the documents view, with a count of documents waiting on the user. */
export function DocumentsIsland() {
  const view = useConfigUI((s) => s.view);
  const { items } = useDocuments();
  const waiting = items?.filter((d) => d.latestStatus === 'proposed').length ?? 0;
  return (
    <button type="button" className={`sidebar-island${view === 'documents' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView(view === 'documents' ? 'chat' : 'documents')} title="Documents" aria-pressed={view === 'documents'}>
      <span className="sidebar-island__icon"><Icon name="file" size={18} /></span>
      <span className="sidebar-island__label">Documents</span>
      {waiting > 0 && <span className="sidebar-island__count" aria-label={`${waiting} waiting`}>{waiting}</span>}
    </button>
  );
}