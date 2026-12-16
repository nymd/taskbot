import { useEffect, useId, useRef, useState } from 'react';
import type { InboxItem, Task } from '@shared/types';
import { useConfigUI } from '../configStore';
import './area.css';

/** Mirrors server/src/types.ts once the server field lands; until then the field may be absent. */
export type Area = 'work' | 'personal' | null;

/** A task or inbox item as the API returns it today: `area` may still be missing. */
export type RowWithArea = (Task | InboxItem) & { area?: Area };

const AREAS: Exclude<Area, null>[] = ['work', 'personal'];
export const AREA_LABEL: Record<Exclude<Area, null> | 'none', string> = { work: 'Work', personal: 'Personal', none: 'None' };

/** The area of a task or an inbox item, treating "absent" (server not migrated yet) as null. */
export function areaOf(row: RowWithArea): Area {
  const v = row.area;
  return AREAS.includes(v as Exclude<Area, null>) ? (v as Exclude<Area, null>) : null;
}

/** True when the API returns the field, so offering an editor is not pointless. */
export function areaSupported(row: RowWithArea | null | undefined): boolean {
  return !!row && 'area' in row;
}

/** Which endpoint sets the area. */
export type AreaTarget = { kind: 'task'; id: string } | { kind: 'inbox'; id: string };

async function patchArea(target: AreaTarget, area: Area): Promise<void> {
  const path = target.kind === 'task' ? `/tasks/${encodeURIComponent(target.id)}/area` : `/inbox/${encodeURIComponent(target.id)}/area`;
  const res = await fetch(`/api${path}`, {
    method: 'PATCH',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ area }),
  });
  if (!res.ok) throw new Error(res.status === 404 ? 'That item is no longer available.' : 'Could not set the area.');
}

/** Saves the area and refetches the list the row came from. */
export async function setArea(target: AreaTarget, area: Area): Promise<void> {
  await patchArea(target, area);
  useConfigUI.getState().bump(target.kind === 'task' ? 'tasks' : 'inbox');
}

/** Pressing the pill offers Work / Personal / None, saves it, and shows the old value again on failure. */
export function AreaTag({ target, value, row, size = 'md', label }: {
  target: AreaTarget;
  /** Current area; absent means null. */
  value: Area;
  /** The task or inbox item behind the pill. Editing is only offered once the API returns `area`. */
  row?: RowWithArea;
  size?: 'sm' | 'md';
  /** Wording for the null state; defaults to a plain pill. */
  label?: string;
}) {
  const editable = row === undefined || areaSupported(row);
  const [current, setCurrent] = useState<Area>(value);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const menuId = useId();
  useEffect(() => setCurrent(value), [value]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const choose = async (next: Area) => {
    setOpen(false);
    if (next === current) return;
    const previous = current;
    setCurrent(next); setError(false); setBusy(true);
    try { await setArea(target, next); } catch { setCurrent(previous); setError(true); } finally { setBusy(false); }
  };

  // Read-only pill: nothing at all for null, as on a read-only surface.
  if (!editable) return current === null ? null : <span className={`area-tag is-${current} area-tag--${size}`}>{AREA_LABEL[current]}</span>;

  return (
    <div className={`area-tag-wrap${error ? ' has-error' : ''}`} ref={wrap}>
      <button
        type="button"
        className={`area-tag area-tag--btn is-${current ?? 'none'} area-tag--${size}${busy ? ' is-busy' : ''}`}
        onClick={() => { if (!busy) setOpen((o) => !o); }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={current === null ? 'Set area' : `Area: ${AREA_LABEL[current]}`}
        title={current === null ? 'Set area' : `Area: ${AREA_LABEL[current]}`}
      >
        {current === null ? (label ?? 'Area') : AREA_LABEL[current]}
      </button>
      {open && (
        <div className="area-menu" role="menu" aria-label="Area" id={menuId}>
          {(['work', 'personal', 'none'] as const).map((a) => {
            const next: Area = a === 'none' ? null : a;
            return (
              <button
                key={a}
                type="button"
                role="menuitemradio"
                aria-checked={current === next}
                className={`area-menu__item${current === next ? ' is-active' : ''}`}
                onClick={() => { void choose(next); }}
              >
                {AREA_LABEL[a]}
              </button>
            );
          })}
        </div>
      )}
      {error && <span className="area-tag__error" role="alert">Could not set the area.</span>}
    </div>
  );
}

