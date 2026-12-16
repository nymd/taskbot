import { useEffect, useState } from 'react';
import type { Area } from './AreaTag';

/** All / Work / Personal, remembered per view in localStorage. "all" also matches items with no area. */
export type AreaFilter = 'all' | Exclude<Area, null>;

const AREA_FILTERS: AreaFilter[] = ['all', 'work', 'personal'];
export const AREA_FILTER_LABEL: Record<AreaFilter, string> = { all: 'All', work: 'Work', personal: 'Personal' };

export function matchesAreaFilter(area: Area | undefined, filter: AreaFilter): boolean {
  if (filter === 'all') return true;
  const value = area === undefined ? null : area;
  return value === filter;
}

export function useAreaFilter(key: string, fallback: AreaFilter = 'all'): [AreaFilter, (f: AreaFilter) => void] {
  const [filter, setFilter] = useState<AreaFilter>(() => {
    try {
      const v = localStorage.getItem(`grokbot.areaFilter.${key}`);
      return AREA_FILTERS.includes(v as AreaFilter) ? (v as AreaFilter) : fallback;
    } catch { return fallback; }
  });
  useEffect(() => {
    try { localStorage.setItem(`grokbot.areaFilter.${key}`, filter); } catch { /* ignore */ }
  }, [key, filter]);
  return [filter, setFilter];
}

/** The segmented All / Work / Personal control, rendered above a task or inbox list. */
export function AreaFilterBar({ value, onChange, label }: { value: AreaFilter; onChange: (f: AreaFilter) => void; label: string }) {
  return (
    <div className="segmented area-filter" role="group" aria-label={label}>
      {AREA_FILTERS.map((f) => (
        <button
          key={f}
          type="button"
          aria-pressed={value === f}
          className={value === f ? 'is-active' : ''}
          onClick={() => onChange(f)}
        >
          {AREA_FILTER_LABEL[f]}
        </button>
      ))}
    </div>
  );
}
