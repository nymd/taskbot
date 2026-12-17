import { useEffect, useState } from 'react';
import type { CollectionItem } from '@shared/types';
import { filesApi } from '../../lib/api';
import { useAttachments } from './attachments';

/** Searchable list of earlier documents and files (GET /api/review/collection). Clicking an entry
 *  adds it to the composer's draft; documents are always pickable, files still being read are not. */
export function EarlierPicker({ target, onClose }: { target: string; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [items, setItems] = useState<CollectionItem[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const chips = useAttachments((s) => s.byTarget[target]);
  const addEarlier = useAttachments((s) => s.addEarlier);

  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => {
      filesApi.collection(q)
        .then((r) => { if (alive) { setItems(r.items); setErr(null); } })
        .catch((e) => { if (alive) { setItems(null); setErr((e as Error).message || 'Could not load earlier results.'); } });
    }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [q]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);

  return (
    <div className="earlier-picker" role="dialog" aria-label="Earlier results">
      <div className="earlier-picker__head">
        <input
          className="earlier-picker__search"
          type="search"
          placeholder="Search earlier results"
          aria-label="Search earlier results"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          autoFocus
        />
        <button type="button" className="link-btn link-btn--small" onClick={onClose}>Done</button>
      </div>
      {err && <div className="earlier-picker__err" role="alert">{err}</div>}
      <ul className="earlier-picker__list">
        {items?.map((it) => {
          const added = (chips ?? []).some((c) => c.serverId === it.id);
          const reading = it.type === 'file' && it.status === 'processing';
          return (
            <li key={`${it.type}:${it.id}`}>
              <button
                type="button"
                className="earlier-picker__item"
                disabled={added || reading}
                onClick={() => addEarlier(target, [it])}
              >
                <span className="earlier-picker__item-name">{it.title}</span>
                <span className="earlier-picker__item-meta">
                  {it.type === 'document' ? 'Document' : 'File'}{reading ? ' · Reading…' : ''}{added ? ' · Added' : ''}
                </span>
              </button>
            </li>
          );
        })}
        {items && items.length === 0 && <li className="earlier-picker__empty">Nothing earlier yet.</li>}
      </ul>
    </div>
  );
}