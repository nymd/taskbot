import { create } from 'zustand';
import { moveItem, refreshPlan } from './dayApi';

/**
 * Pending asks live here and not in the view: a refresh or a move can take minutes, and leaving the view
 * must not forget that one is in flight. The promise is never rejected to the caller; the view reads the
 * state and polls the plan.
 */
interface DayStore {
  /** The Bot was asked to build a plan, and has not answered yet. */
  refreshing: boolean;
  /** Item id of the appointment the Bot was asked to move, with the text the user gave. */
  moving: { id: string; when: string } | null;
  /** Set once a move answered, until the user leaves the view or starts another ask. */
  moveAsked: string | null;
  /** What the Bot answered, for the view to show. */
  askError: string | null;
  refresh(date?: string): void;
  move(id: string, when: string): void;
  reset(): void;
  clearAsked(): void;
}

export const useDay = create<DayStore>((set, get) => ({
  refreshing: false,
  moving: null,
  moveAsked: null,
  askError: null,
  /** An answer means the plan may have changed; the view polls again right away. */
  refresh: (date) => {
    if (get().refreshing) return;
    set({ refreshing: true, askError: null });
    refreshPlan(date)
      .then(() => { if (get().refreshing) set({ refreshing: false }); })
      .catch((e: unknown) => { if (get().refreshing) set({ refreshing: false, askError: e instanceof Error ? e.message : String(e) }); });
  },
  move: (id, when) => {
    if (get().moving) return;
    set({ moving: { id, when }, moveAsked: null, askError: null });
    moveItem(id, when)
      .then(() => { if (get().moving?.id === id) set({ moving: null, moveAsked: id }); })
      .catch((e: unknown) => { if (get().moving?.id === id) set({ moving: null, askError: e instanceof Error ? e.message : String(e) }); });
  },
  /** Leaving the view forgets the success note and the error; a pending ask itself keeps running. */
  reset: () => set({ moveAsked: null, askError: null }),
  /** A genuinely new plan came in, so the old success note and the old error no longer apply. */
  clearAsked: () => set({ moveAsked: null, askError: null }),
}));
