import { useCallback, useEffect, useRef, useState } from 'react';
import { useConfigUI, useVersion } from '../../configStore';
import { useFormFactor, useStore } from '../../store';
import { Glyph } from '../config/glyphs';
import '../config/ui';
import { ConfirmButton, Field } from '../config/ui';
import { Icon } from '../Icon';
import './memory.css';
import { MEMORY_KINDS, MEMORY_STATUS_LABEL, memoryApi } from './api';
import type { SharedMemory, SharedMemoryDraft, SharedMemoryKind } from './api';

const KIND_LABEL: Record<SharedMemoryKind, string> = { person: 'Person', org: 'Org', project: 'Project', preference: 'Preference', fact: 'Fact' };
const SUBJECT_MAX = 120;
const TEXT_MAX = 1000;

export function useSharedMemory() {
  const v = useVersion('memory');
  const [memories, setMemories] = useState<SharedMemory[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    let alive = true;
    memoryApi.list()
      .then((r) => { if (alive) { setMemories(r.items); setError(null); } })
      .catch((e: Error) => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, []);
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => {
    cleanup.current?.();
    cleanup.current = reload();
    return () => cleanup.current?.();
  }, [v, reload]);
  const bumpMemory = useCallback(() => { useConfigUI.getState().bump('memory'); }, []);
  return { memories, error, reload: bumpMemory };
}

function dateLabel(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Clusters entries saved around the same moment (e.g. one meeting) into one expandable card. */
function MemoryCluster({ items, byId, openIds, onToggle, onChanged }: { items: SharedMemory[]; byId: Map<string, SharedMemory>; openIds: Set<string>; onToggle: (id: string) => void; onChanged: () => void }) {
  const id = items[0].id;
  const row = <MemoryRow key={id} m={items[0]} replacedBy={items[0].replacesId ? byId.get(items[0].replacesId) ?? null : null} onChanged={onChanged} />;
  if (items.length === 1) return <div className="mem-cluster">{row}</div>;
  const open = openIds.has(id);
  const dates = items.map((m) => m.createdAt);
  const newest = Math.max(...dates);
  const oldest = Math.min(...dates);
  const label = newest === oldest ? dateLabel(newest) : `${dateLabel(oldest)} – ${dateLabel(newest)}`;
  return (
    <div className="mem-cluster">
      <button type="button" className="mem-cluster__toggle" onClick={() => onToggle(id)} aria-expanded={open}>
        <span className="mem-cluster__count">{items.length} memories from {label}</span>
        <span className="mem-cluster__hint">{open ? 'Hide' : 'Show'}</span>
      </button>
      {open && (
        <div className="mem-cluster__list">
          {items.slice(1).map((m) => <MemoryRow key={m.id} m={m} replacedBy={m.replacesId ? byId.get(m.replacesId) ?? null : null} onChanged={onChanged} />)}
        </div>
      )}
    </div>
  );
}

const CLUSTER_WINDOW_MS = 30 * 60 * 1000;

/** Entries saved within the window of one another (e.g. a single meeting) can share an expandable header. */
function clusterItems(items: SharedMemory[]): SharedMemory[][] {
  const sorted = items.slice().sort((a, b) => b.createdAt - a.createdAt);
  const groups: SharedMemory[][] = [];
  let last: SharedMemory[] | null = null;
  for (const m of sorted) {
    const cur = last?.[last.length - 1] ?? null;
    if (last && cur && cur.createdAt - m.createdAt <= CLUSTER_WINDOW_MS) last.push(m);
    else { last = [m]; groups.push(last); }
  }
  return groups;
}

function MemoryRow({ m, replacedBy, onChanged }: { m: SharedMemory; replacedBy: SharedMemory | null; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<SharedMemoryKind>(m.kind);
  const [subject, setSubject] = useState(m.subject);
  const [text, setText] = useState(m.text);
  const [err, setErr] = useState<string | null>(null);

  const act = (fn: () => Promise<unknown>) => {
    setErr(null);
    fn().then(onChanged).catch((e: Error) => setErr(e.message));
  };
  const startEdit = () => { setKind(m.kind); setSubject(m.subject); setText(m.text); setErr(null); setEditing(true); };
  const save = () => {
    const draft: SharedMemoryDraft = { kind, subject: subject.trim(), text: text.trim() };
    act(async () => { await memoryApi.update(m.id, draft); setEditing(false); });
  };
  const valid = text.trim().length > 0 && text.length <= TEXT_MAX && subject.length <= SUBJECT_MAX;

  return (
    <div className="mem-row">
      <div className="mem-row__head">
        <span className="cfg-chip">{KIND_LABEL[m.kind]}</span>
        {m.subject && <span className="mem-row__subject">{m.subject}</span>}
        <span className="cfg-chip cfg-chip--muted">{MEMORY_STATUS_LABEL[m.status]}</span>
      </div>
      <div className="mem-row__text">{m.text}</div>
      {replacedBy && (
        <div className="mem-row__replaces">
          <span className="mem-row__replaces-label">Replaces</span>
          <span className="mem-row__text">{replacedBy.text}</span>
        </div>
      )}
      <div className="mem-row__actions">
        {m.status === 'proposed' ? (
          <>
            <button type="button" className="cfg-btn cfg-btn--secondary mem-row__act" onClick={() => act(() => memoryApi.update(m.id, { status: 'active' }))}>Remember</button>
            <ConfirmButton className="cfg-btn cfg-btn--ghost-danger mem-row__act" confirmLabel="Discard memory" title="Discard this suggestion" onConfirm={() => act(() => memoryApi.remove(m.id))}>Discard</ConfirmButton>
          </>
        ) : (
          <>
            {m.status === 'active' && <button type="button" className="cfg-btn cfg-btn--secondary mem-row__act" onClick={editing ? () => setEditing(false) : startEdit}>{editing ? 'Close' : 'Edit'}</button>}
            {m.status === 'active' && <button type="button" className="cfg-btn cfg-btn--secondary mem-row__act" onClick={() => act(() => memoryApi.update(m.id, { status: 'outdated' }))}>Mark outdated</button>}
            <ConfirmButton className="cfg-btn cfg-btn--ghost-danger mem-row__act" confirmLabel="Delete memory" title="Delete this memory" onConfirm={() => act(() => memoryApi.remove(m.id))}>Delete</ConfirmButton>
          </>
        )}
      </div>
      {err && <div className="cfg-error cfg-error--small mem-row__err">{err}</div>}
      {editing && m.status === 'active' && (
        <div className="mem-edit">
          <div className="mem-add__grid">
            <Field label="Kind" htmlFor={`mem-kind-${m.id}`}>
              <select id={`mem-kind-${m.id}`} className="text-input" value={kind} onChange={(e) => setKind(e.target.value as SharedMemoryKind)}>
                {MEMORY_KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
              </select>
            </Field>
            <Field label="Subject" htmlFor={`mem-subject-${m.id}`} hint={`Optional, up to ${SUBJECT_MAX} characters`}>
              <input id={`mem-subject-${m.id}`} className="text-input" value={subject} maxLength={SUBJECT_MAX} onChange={(e) => setSubject(e.target.value)} />
            </Field>
          </div>
          <Field label="Text" htmlFor={`mem-text-${m.id}`}>
            <textarea id={`mem-text-${m.id}`} className="text-input cfg-textarea" rows={3} value={text} maxLength={TEXT_MAX} required onChange={(e) => setText(e.target.value)} />
          </Field>
          <div className="cfg-editor__actions">
            <span className="cfg-editor__scope">Every Bot can use this. Saving replaces the text they read from now on.</span>
            <button type="button" className="cfg-btn cfg-btn--primary" onClick={save} disabled={!valid}>Save</button>
          </div>
        </div>
      )}
    </div>
  );
}

function MemoryGroup({ title, items, byId, openIds, onToggle, onChanged }: { title: string; items: SharedMemory[]; byId: Map<string, SharedMemory>; openIds: Set<string>; onToggle: (id: string) => void; onChanged: () => void }) {
  if (items.length === 0) return null;
  return (
    <section className="mem-section">
      <div className="section-label">{title}</div>
      <div className="mem-list">
        {clusterItems(items).map((cluster) => (
          <MemoryCluster key={cluster[0].id} items={cluster} byId={byId} openIds={openIds} onToggle={onToggle} onChanged={onChanged} />
        ))}
      </div>
    </section>
  );
}

function AddForm({ onAdded }: { onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<SharedMemoryKind>('fact');
  const [subject, setSubject] = useState('');
  const [text, setText] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const valid = text.trim().length > 0 && text.length <= TEXT_MAX && subject.length <= SUBJECT_MAX;
  const add = () => {
    setErr(null);
    memoryApi.add({ kind, subject: subject.trim(), text: text.trim() })
      .then(() => { setSubject(''); setText(''); onAdded(); })
      .catch((e: Error) => setErr(e.message));
  };
  if (!open) {
    return (
      <button type="button" className="cfg-btn cfg-btn--secondary mem-add__toggle" onClick={() => setOpen(true)} aria-expanded={false} aria-controls="mem-add-form">
        <Icon name="plus" size={14} /> Add a memory
      </button>
    );
  }
  return (
    <div className="cfg-editor" id="mem-add-form">
      <div className="mem-add__title">Add a memory</div>
      <div className="mem-add__grid">
        <Field label="Kind" htmlFor="mem-add-kind">
          <select id="mem-add-kind" className="text-input" value={kind} onChange={(e) => setKind(e.target.value as SharedMemoryKind)}>
            {MEMORY_KINDS.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
          </select>
        </Field>
        <Field label="Subject" htmlFor="mem-add-subject" hint={`Optional, up to ${SUBJECT_MAX} characters`}>
          <input id="mem-add-subject" className="text-input" placeholder="e.g. Alice" value={subject} maxLength={SUBJECT_MAX} onChange={(e) => setSubject(e.target.value)} />
        </Field>
      </div>
      <Field label="Text" htmlFor="mem-add-text">
        <textarea id="mem-add-text" className="text-input cfg-textarea" rows={3} placeholder="What should every Bot remember?" value={text} maxLength={TEXT_MAX} required onChange={(e) => setText(e.target.value)} />
      </Field>
      {err && <div className="cfg-error cfg-error--small">{err}</div>}
      <div className="cfg-editor__actions">
        <span className="cfg-editor__scope">Every Bot can use this. Saved straight away, with nothing to review.</span>
        <button type="button" className="cfg-btn cfg-btn--primary" onClick={add} disabled={!valid}>Add</button>
      </div>
    </div>
  );
}

export function MemoryView() {
  const formFactor = useFormFactor();
  const { memories, error, reload } = useSharedMemory();
  const byId = new Map((memories ?? []).map((m) => [m.id, m]));
  const list = memories ?? [];
  const proposed = list.filter((m) => m.status === 'proposed');
  const stale = list.filter((m) => m.status === 'active' && m.stale);
  const active = list.filter((m) => m.status === 'active' && !m.stale);
  const outdated = list.filter((m) => m.status === 'outdated');
  const [openIds, setOpenIds] = useState<Set<string>>(new Set());
  const toggle = (id: string) => setOpenIds((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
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
        <div className="tasks-view__title">Shared memory</div>
      </header>
      <div className="tasks-view__scroll">
        <div className="tasks-view__inner mem-view">
          <p className="mem-view__intro">Entries here can be used by every Bot, so each one of them can rely on what is kept. Memories saved in a Bot’s “Only this bot” tab stay with that one Bot. Newer entries come first.</p>
          {memories === null && !error ? (
            <div className="cfg-empty cfg-empty--flat">Loading…</div>
          ) : error ? (
            <div className="mem-error">
              <div className="cfg-error">{error}</div>
              <button type="button" className="link-btn link-btn--small" onClick={reload}>Retry</button>
            </div>
          ) : list.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">Nothing remembered yet.</div>
          ) : (
            <>
              <MemoryGroup title="Proposed by a Bot" items={proposed} byId={byId} openIds={openIds} onToggle={toggle} onChanged={reload} />
              <MemoryGroup title="Worth checking" items={stale} byId={byId} openIds={openIds} onToggle={toggle} onChanged={reload} />
              <MemoryGroup title="Remembered" items={active} byId={byId} openIds={openIds} onToggle={toggle} onChanged={reload} />
              <MemoryGroup title="Outdated" items={outdated} byId={byId} openIds={openIds} onToggle={toggle} onChanged={reload} />
            </>
          )}
          <AddForm onAdded={reload} />
        </div>
      </div>
    </main>
  );
}

/** Sidebar entry for the memory view, with a count of proposals waiting on the user. */
export function MemoryIsland() {
  const view = useConfigUI((s) => s.view);
  const { memories } = useSharedMemory();
  const waiting = memories?.filter((m) => m.status === 'proposed').length ?? 0;
  return (
    <button type="button" className={`sidebar-island${view === 'memory' ? ' is-active' : ''}`} onClick={() => useConfigUI.getState().setView(view === 'memory' ? 'chat' : 'memory')} title="Memory" aria-pressed={view === 'memory'}>
      <span className="sidebar-island__icon"><Glyph name="spark" size={18} /></span>
      <span className="sidebar-island__label">Memory</span>
      {waiting > 0 && <span className="sidebar-island__count" aria-label={`${waiting} waiting`}>{waiting}</span>}
    </button>
  );
}
