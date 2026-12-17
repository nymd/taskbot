import { useCallback, useEffect, useRef, useState } from 'react';
import { useConfigUI, useVersion } from '../../configStore';
import { useFormFactor, useStore } from '../../store';
import { relativeShort } from '../../lib/time';
import { ApiError } from '../../lib/api';
import type { CollectionItem } from '@shared/types';
import { Glyph } from '../config/glyphs';
import { Icon } from '../Icon';
import '../config/ui';
import { ConfirmButton } from '../config/ui';
import './documents.css';
import { documentsApi } from './api';
import type { DeliverableDetail, DeliverableOrigin, DeliverableSummary, DeliverableVersion } from './api';
import { DocActions } from './DocActions';
import { DocDiff, DocPreview } from './DocPreview';

const ORIGIN_LABEL: Record<DeliverableOrigin, string> = { user: 'Yours', routine: 'Routine', self: 'Bot' };

function updatedLabel(ts: number): string {
  const r = relativeShort(ts);
  return r === 'now' ? 'Updated just now' : `Updated ${r} ago`;
}

function createdLabel(ts: number): string {
  const r = relativeShort(ts);
  return r === 'now' ? 'just now' : `${r} ago`;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : 'Something went wrong';
}

/** The documents and files a Bot has for the user: documents open the detail, files download.
 *  Reloads whenever the documents version bumps or the debounced search query changes; a late
 *  reply for an older query or version is dropped. */
function useCollection(q: string) {
  const documentsVersion = useVersion('documents');
  const [nonce, setNonce] = useState(0);
  const [items, setItems] = useState<CollectionItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    documentsApi.collection(q)
      .then((r) => { if (alive) { setItems(r.items); setError(null); } })
      .catch((e: Error) => { if (alive) { setItems(null); setError(e.message); } });
    return () => { alive = false; };
  }, [q, documentsVersion, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { items, error, reload };
}

/** The sidebar count of documents waiting on the user, from the deliverables list. */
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

interface EditorState {
  version: number;
  title: string;
  text: string;
  /** The latest version when Edit was pressed; a background reload never moves it. */
  baseVersion: number;
  fromTitle: string;
  fromText: string;
  preview: boolean;
  /** Set after a 409 and a successful reload: the new latest version, shown read only under the editor. */
  conflictVersion: DeliverableVersion | null;
  /** True once the conflict version has rendered, so Save over it is only offered after it is seen. */
  conflictShown: boolean;
  conflictBusy: boolean;
  conflictError: string | null;
}

/** One document: version picker, preview, edit, compare, restore, accept, delete, sources.
 *  Shows and enables actions only when the loaded document's id equals its own id. */
function DocumentDetail({ id, onChanged, onBack }: { id: string; onChanged: () => void; onBack: () => void }) {
  const [data, setData] = useState<DeliverableDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [comparing, setComparing] = useState(false);
  const reqId = useRef(0);

  const load = useCallback(async (): Promise<DeliverableDetail | null> => {
    const mine = reqId.current + 1;
    reqId.current = mine;
    try {
      const r = await documentsApi.get(id);
      if (mine !== reqId.current) return null;
      setData(r);
      setLoadError(null);
      setSelected((s) => (s !== null && r.versions.some((v) => v.version === s) ? s : r.versions[0]?.version ?? null));
      return r;
    } catch (e) {
      if (mine !== reqId.current) return null;
      setLoadError(errorMessage(e));
      return null;
    }
  }, [id]);

  useEffect(() => { void load(); }, [load]);

  const ready = data !== null && data.item.id === id;
  const versions = data?.versions ?? [];
  const version = versions.find((v) => v.version === selected) ?? null;
  const latest = data?.item.latestVersion ?? 0;
  const newestAccepted = versions.find((v) => v.status === 'accepted') ?? null;
  const dirty = editor !== null && (editor.title !== editor.fromTitle || editor.text !== editor.fromText);

  /** The Save-over button stays disabled until the 409 conflict version has rendered under the editor. */
  useEffect(() => {
    if (editor !== null && editor.conflictVersion !== null && !editor.conflictShown) {
      setEditor((ed) => (ed === null || ed.conflictShown ? ed : { ...ed, conflictShown: true }));
    }
  }, [editor]);

  const run = useCallback((fn: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setActionError(null);
    return fn().catch((e: unknown) => { setActionError(errorMessage(e)); }).finally(() => setBusy(false));
  }, []);

  /** After a 409: read the document again so the new latest version can be shown read only under the editor. */
  const reloadConflict = useCallback(async () => {
    const unreadable = { conflictBusy: false, conflictError: 'The document changed, but the new latest version could not be read. Press Retry to look again.' };
    setEditor((ed) => (ed === null ? ed : { ...ed, conflictVersion: null, conflictShown: false, conflictBusy: true, conflictError: null }));
    const fresh = await load();
    const cv = fresh === null ? null : fresh.versions.find((v) => v.version === fresh.item.latestVersion) ?? null;
    setEditor((ed) => (ed === null ? ed : cv === null
      ? { ...ed, ...unreadable }
      : { ...ed, conflictBusy: false, conflictVersion: cv, conflictShown: false, conflictError: null }));
  }, [load]);

  const accept = () => {
    if (version === null) return;
    void run(async () => {
      await documentsApi.accept(id, version.version);
      await load();
      onChanged();
    });
  };

  const save = () => {
    if (editor === null) return;
    const base = editor.conflictVersion?.version ?? editor.baseVersion;
    const { title, text } = editor;
    void run(async () => {
      try {
        const r = await documentsApi.edit(id, base, title, text);
        setEditor(null);
        setComparing(false);
        const fresh = await load();
        if (fresh !== null) setSelected(r.version);
        onChanged();
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) await reloadConflict();
        else throw e;
      }
    });
  };

  const restore = (v: number): Promise<void> => run(async () => {
    try {
      const r = await documentsApi.restore(id, v, latest);
      setEditor(null);
      setComparing(false);
      const fresh = await load();
      if (fresh !== null) setSelected(r.version);
      onChanged();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const fresh = await load();
        if (fresh !== null) setActionError(`The document changed while you were restoring it. It is now at v${fresh.item.latestVersion}. Restore again to copy v${v} over it.`);
      } else throw e;
    }
  });

  const openEditor = () => {
    if (version === null || !ready) return;
    setActionError(null);
    setComparing(false);
    setEditor({
      version: version.version,
      title: version.title,
      text: version.text,
      baseVersion: latest,
      fromTitle: version.title,
      fromText: version.text,
      preview: false,
      conflictVersion: null,
      conflictShown: false,
      conflictBusy: false,
      conflictError: null,
    });
  };

  const setField = (patch: Partial<Pick<EditorState, 'title' | 'text'>>) => {
    setEditor((ed) => (ed === null ? ed : { ...ed, ...patch }));
  };

  const saveDisabled = !ready || busy || (editor !== null && (editor.conflictBusy || editor.conflictError !== null || (editor.conflictVersion !== null && !editor.conflictShown)));

  return (
    <section className="docs-detail">
      <div className="docs-detail__head">
        {dirty ? (
          <ConfirmButton
            className="link-btn link-btn--small docs-detail__back"
            confirmLabel="Discard changes"
            title="Back to all documents"
            onConfirm={() => { onBack(); }}
          >
            <Glyph name="arrow_left" size={14} /> All documents
          </ConfirmButton>
        ) : (
          <button type="button" className="link-btn link-btn--small docs-detail__back" onClick={onBack}><Glyph name="arrow_left" size={14} /> All documents</button>
        )}
      </div>
      {data === null ? (
        loadError !== null ? (
          <div className="docs-error">
            <div className="cfg-error">{loadError}</div>
            <button type="button" className="link-btn link-btn--small" onClick={() => { void load(); }}>Retry</button>
          </div>
        ) : (
          <div className="cfg-empty cfg-empty--flat">Loading…</div>
        )
      ) : !ready ? (
        <div className="cfg-error">This document is no longer available.</div>
      ) : version === null ? (
        <div className="cfg-empty cfg-empty--flat">No versions.</div>
      ) : (
        <>
          {loadError !== null && (
            <div className="docs-error">
              <div className="cfg-error">{loadError}</div>
              <button type="button" className="link-btn link-btn--small" onClick={() => { void load(); }}>Retry</button>
            </div>
          )}
          {editor === null && (
            <div className="docs-detail__versions">
              <label className="docs-detail__version-label" htmlFor={`docs-version-${id}`}>Version</label>
              <select
                id={`docs-version-${id}`}
                className="text-input docs-detail__select"
                value={selected ?? ''}
                disabled={busy}
                onChange={(e) => { setSelected(Number(e.target.value)); setActionError(null); }}
              >
                {versions.map((v) => (
                  <option key={v.version} value={v.version}>{`v${v.version} — ${v.title}${v.status === 'proposed' ? ' (proposed)' : ''}`}</option>
                ))}
              </select>
            </div>
          )}
          <div className="docs-detail__meta">
            <span className="cfg-chip cfg-chip--muted">{`v${version.version}`}</span>
            <span className="cfg-chip cfg-chip--muted">{ORIGIN_LABEL[version.origin]}</span>
            <span className="cfg-chip cfg-chip--muted">{version.status === 'proposed' ? 'Proposed' : 'Accepted'}</span>
            <span className="docs-detail__meta-time">{createdLabel(version.createdAt)}</span>
          </div>
          {editor === null ? (
            <DocPreview format={version.format} text={version.text} />
          ) : (
            <div className="docs-editor">
              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor={`docs-title-${id}`}>Title</label>
                <input
                  id={`docs-title-${id}`}
                  className="text-input"
                  value={editor.title}
                  maxLength={200}
                  disabled={busy}
                  onChange={(e) => setField({ title: e.target.value })}
                />
              </div>
              <div className="cfg-field">
                <label className="cfg-field__label" htmlFor={`docs-text-${id}`}>Text</label>
                <textarea
                  id={`docs-text-${id}`}
                  className="cfg-textarea cfg-textarea--tall"
                  value={editor.text}
                  maxLength={40000}
                  disabled={busy}
                  onChange={(e) => setField({ text: e.target.value })}
                />
              </div>
              {editor.preview && <DocPreview format={version.format} text={editor.text} />}
              {editor.conflictVersion !== null && (
                <div className="docs-conflict-stack">
                  <div className="docs-conflict" role="status">
                    <span>{`The document changed while you were editing. The latest version is v${editor.conflictVersion.version}, read only. Saving again writes over it.`}</span>
                  </div>
                  <div className="docs-conflict__content">
                    <div className="docs-detail__version-label">{`v${editor.conflictVersion.version} — ${editor.conflictVersion.title}`}</div>
                    <DocPreview format={editor.conflictVersion.format} text={editor.conflictVersion.text} />
                  </div>
                </div>
              )}
              {editor.conflictError !== null && (
                <div className="docs-conflict docs-conflict--error" role="alert">
                  <span>{editor.conflictError}</span>
                  <button type="button" className="link-btn link-btn--small" disabled={busy || editor.conflictBusy} onClick={() => { void reloadConflict(); }}>Retry</button>
                </div>
              )}
              <div className="docs-detail__actions">
                <button type="button" className="cfg-btn cfg-btn--primary docs-detail__act" disabled={saveDisabled} onClick={save}>
                  {editor.conflictVersion !== null ? `Save over v${editor.conflictVersion.version}` : 'Save'}
                </button>
                <button type="button" className="cfg-btn cfg-btn--secondary docs-detail__act" disabled={busy} onClick={() => setEditor((ed) => (ed === null ? ed : { ...ed, preview: !ed.preview }))}>
                  {editor.preview ? 'Hide preview' : 'Preview'}
                </button>
                {dirty ? (
                  <ConfirmButton
                    className="cfg-btn cfg-btn--secondary docs-detail__act"
                    confirmLabel="Discard changes"
                    title="Close the editor without saving"
                    disabled={busy}
                    onConfirm={() => { setEditor(null); setActionError(null); }}
                  >
                    Cancel
                  </ConfirmButton>
                ) : (
                  <button type="button" className="cfg-btn cfg-btn--secondary docs-detail__act" disabled={busy} onClick={() => { setEditor(null); setActionError(null); }}>Cancel</button>
                )}
              </div>
            </div>
          )}
          <DocActions documentId={id} version={version.version} />
          {version.sources.length > 0 && (
            <div className="docs-sources">
              <div className="docs-detail__version-label">Sources</div>
              <div className="docs-sources__list">
                {version.sources.map((s, i) => (
                  <a key={`${s.fileId}:${i}`} className="docs-sources__link" href={`/api/files/${encodeURIComponent(s.fileId)}/content`} download title={`Download ${s.label}`}>
                    <Glyph name="download" size={14} /> {s.label}
                  </a>
                ))}
              </div>
            </div>
          )}
          {editor === null && (
            <>
              <div className="docs-detail__actions">
                {version.status === 'proposed' && (
                  <button type="button" className="cfg-btn cfg-btn--primary docs-detail__act" disabled={busy} onClick={accept}>Accept</button>
                )}
                <button type="button" className="cfg-btn cfg-btn--secondary docs-detail__act" disabled={busy} onClick={openEditor}>Edit</button>
                <button type="button" className="cfg-btn cfg-btn--secondary docs-detail__act" disabled={busy} aria-pressed={comparing} onClick={() => setComparing((c) => !c)}>
                  {comparing ? 'Hide comparison' : 'Compare'}
                </button>
                {version.version !== latest && (
                  <ConfirmButton
                    key={`restore-${version.version}`}
                    className="cfg-btn cfg-btn--secondary docs-detail__act"
                    confirmLabel={`Restore over v${latest}`}
                    title={`Copy v${version.version} over the latest version`}
                    disabled={busy}
                    onConfirm={() => restore(version.version)}
                  >
                    Restore v{version.version}
                  </ConfirmButton>
                )}
                <ConfirmButton
                  className="cfg-btn cfg-btn--ghost-danger docs-detail__act"
                  confirmLabel="Delete document"
                  title="Delete this document"
                  disabled={busy}
                  onConfirm={() => documentsApi.remove(id).then(() => { onBack(); onChanged(); }).catch((e: Error) => setActionError(errorMessage(e)))}
                >
                  Delete
                </ConfirmButton>
              </div>
              {comparing && (
                <div className="docs-compare">
                  <div className="docs-compare__title">
                    {newestAccepted === null
                      ? 'No accepted version to compare with yet.'
                      : version.version === newestAccepted.version
                        ? `This is the newest accepted version (v${newestAccepted.version}); there is nothing to compare.`
                        : `Line changes from v${newestAccepted.version} (newest accepted) to v${version.version}:`}
                  </div>
                  {newestAccepted !== null && version.version !== newestAccepted.version && (
                    <DocDiff from={newestAccepted.text} to={version.text} />
                  )}
                </div>
              )}
            </>
          )}
          {actionError && <div className="cfg-error cfg-error--small">{actionError}</div>}
        </>
      )}
    </section>
  );
}

export function DocumentsView() {
  const formFactor = useFormFactor();
  const [openId, setOpenId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const { items, error, reload } = useCollection(debounced);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim().slice(0, 200)), 250);
    return () => clearTimeout(t);
  }, [query]);

  const bump = useCallback(() => { useConfigUI.getState().bump('documents'); }, []);
  const list = items ?? [];
  const searching = debounced.length > 0;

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
          {openId !== null ? (
            <DocumentDetail key={openId} id={openId} onChanged={bump} onBack={() => setOpenId(null)} />
          ) : (
            <>
              <input
                type="search"
                className="text-input docs-search"
                placeholder="Search documents and files"
                aria-label="Search documents and files"
                value={query}
                maxLength={200}
                onChange={(e) => setQuery(e.target.value)}
              />
              {items === null && !error ? (
                <div className="cfg-empty cfg-empty--flat">Loading…</div>
              ) : error !== null ? (
                <div className="docs-error">
                  <div className="cfg-error">{error}</div>
                  <button type="button" className="link-btn link-btn--small" onClick={reload}>Retry</button>
                </div>
              ) : list.length === 0 ? (
                searching ? (
                  <div className="cfg-empty cfg-empty--flat">{`No matches for “${debounced}”.`}</div>
                ) : (
                  <div className="docs-empty">
                    <div className="tasks-empty__title">No documents or files yet</div>
                    <p className="docs-empty__text">Documents are finished work — reports, plans, notes — that a Bot writes for you to read, and files are data exports and code a Bot keeps on its computer. Ask for one in chat (“write me a plan for X”): the Bot drafts it here. Only work it starts on its own, like a routine, arrives as a proposal you review and accept; something you ask for is saved right away. Tap a file here to download it. A Bot answers and saves documents even while its computer sleeps — only listing and downloading its saved files needs the computer awake.</p>
                    <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => useConfigUI.getState().setView('chat')}>Ask for a document</button>
                    <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { const s = useStore.getState(); if (s.selectedBotId) { s.selectBot(s.selectedBotId); s.requestDetailsTab('library'); useConfigUI.getState().setView('chat'); } }}>Browse saved files</button>
                  </div>
                )
              ) : (
                <div className="docs-list">
                  {list.map((it) => (it.type === 'document' ? (
                    <button key={`d:${it.id}`} type="button" className="docs-row" onClick={() => setOpenId(it.id)}>
                      <span className="docs-row__title">{it.title}</span>
                      <span className="docs-row__meta">
                        {it.status === 'proposed' && <span className="docs-row__chip">Waiting for you</span>}
                        <span className="docs-row__time">{updatedLabel(it.updatedAt)}</span>
                      </span>
                    </button>
                  ) : (
                    <a key={`f:${it.id}`} className="docs-row" href={`/api/files/${encodeURIComponent(it.id)}/content`} download title={`Download ${it.title}`}>
                      <span className="docs-row__title"><Glyph name="download" size={14} /> {it.title}</span>
                      <span className="docs-row__meta">
                        <span className="docs-row__time">{updatedLabel(it.updatedAt)}</span>
                      </span>
                    </a>
                  )))}
                </div>
              )}
            </>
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