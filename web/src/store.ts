import { useSyncExternalStore } from 'react';
import { create } from 'zustand';
import type { Bot, ComputerState, LiveState, Routine, Row, ServerEvent, User } from '@shared/types';
import { api } from './lib/api';
import { useChannels } from './components/channels/channelsStore';

export type ModalKind = 'create' | 'search' | 'apps' | 'group' | 'conversations' | null;

/** Tabs of the details panel. `detailsTabRequest` asks the panel to open on one of them. */
export type DetailsTab = 'activity' | 'tasks' | 'library';

interface Transcript { generation: number; bySeq: Record<number, Row>; loaded: boolean }

interface State {
  user: User | null;
  devLogin: boolean;
  authChecked: boolean;

  bots: Bot[];
  live: Record<string, LiveState>;
  selectedBotId: string | null;
  transcripts: Record<string, Transcript>;
  routines: Record<string, Routine[]>;
  computer: ComputerState | null;
  /** Bumped on every `connections` event so open views can refetch. */
  connectionsVersion: number;
  conversationsRev: number;
  sseConnected: boolean;

  detailsOpen: boolean;
  sidebarCollapsed: boolean;
  modal: ModalKind;
  viewerOpen: boolean;
  /** Which pane a phone shows. Never persisted: desktop state stays untouched. */
  mobilePane: 'list' | 'chat';
  /** Details state on phone and tablet, where details are an overlay instead of a column. */
  overlayDetailsOpen: boolean;
  /** Tablet sidebar state; the desktop one keeps its own persisted value. */
  tabletSidebarCollapsed: boolean;
  /** How the next ComputerViewer opens. */
  viewerMode: 'watch' | 'control';
  /** Asks the details panel to switch to a tab and come to the front. `seq` makes repeat requests fire again. */
  detailsTabRequest: { tab: DetailsTab; seq: number } | null;

  checkAuth(): Promise<void>;
  loadBots(): Promise<void>;
  selectBot(id: string, opts?: { auto?: boolean }): void;
  loadRows(id: string): Promise<void>;
  loadRoutines(id: string): Promise<void>;
  loadComputer(): Promise<void>;
  upsertRows(botId: string, generation: number, rows: Row[]): void;
  handleEvent(ev: ServerEvent): void;
  setModal(m: ModalKind): void;
  requestDetailsTab(tab: DetailsTab): void;
  set(p: Partial<State>): void;
}

const LS_SELECTED = 'taskbot.selectedBot';
const LS_DETAILS = 'taskbot.detailsOpen';
const LS_SIDEBAR = 'taskbot.sidebarCollapsed';
const SS_PENDING_SCREEN = 'taskbot.pendingScreen';
/** Per-bot sequence so stale `loadRows` results (superseded by a newer load) never touch state. */
const loadSeq = new Map<string, number>();
const lsGet = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };

/**
 * `/?screen=<botId>` survives the Google sign-in redirect, which lands on `APP_URL/` and drops the query.
 * Stash it at module load, before any auth runs.
 */
function stashPendingScreen() {
  try {
    const params = new URLSearchParams(location.search);
    if (!params.get('screen')) return;
    sessionStorage.setItem(SS_PENDING_SCREEN, params.get('screen') as string);
    params.delete('screen');
    const qs = params.toString();
    history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
  } catch { /* ignore */ }
}
stashPendingScreen();

/** Reads and clears the stashed screen id, so a StrictMode double mount only opens it once. */
export function takePendingScreen(): string | null {
  try {
    const id = sessionStorage.getItem(SS_PENDING_SCREEN);
    sessionStorage.removeItem(SS_PENDING_SCREEN);
    return id;
  } catch { return null; }
}

export type FormFactor = 'phone' | 'tablet' | 'desktop';
const MQ_PHONE = '(max-width: 700px)';
// Matches the CSS: the details panel is an overlay from 701px up to 1279px.
const MQ_TABLET = '(min-width: 701px) and (max-width: 1279px)';
// The sidebar collapses to icons only on the narrower tablet range (up to 1100px);
// 1101-1279px keeps the full sidebar while the details panel is still an overlay.
const MQ_SIDEBAR_TABLET = '(min-width: 701px) and (max-width: 1100px)';

function currentFormFactor(): FormFactor {
  if (typeof window === 'undefined' || !window.matchMedia) return 'desktop';
  if (window.matchMedia(MQ_PHONE).matches) return 'phone';
  if (window.matchMedia(MQ_TABLET).matches) return 'tablet';
  return 'desktop';
}

function subscribeFormFactor(onChange: () => void) {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const phone = window.matchMedia(MQ_PHONE);
  const tablet = window.matchMedia(MQ_TABLET);
  phone.addEventListener('change', onChange);
  tablet.addEventListener('change', onChange);
  return () => { phone.removeEventListener('change', onChange); tablet.removeEventListener('change', onChange); };
}

export function useFormFactor(): FormFactor {
  return useSyncExternalStore(subscribeFormFactor, currentFormFactor, () => 'desktop');
}

function currentSidebarTablet(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia(MQ_SIDEBAR_TABLET).matches;
}

function subscribeSidebarTablet(onChange: () => void) {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const mq = window.matchMedia(MQ_SIDEBAR_TABLET);
  mq.addEventListener('change', onChange);
  return () => mq.removeEventListener('change', onChange);
}

export function useSidebarTablet(): boolean {
  return useSyncExternalStore(subscribeSidebarTablet, currentSidebarTablet, () => false);
}

/** Details visibility: the overlay field on phone and tablet, the persisted column field on desktop. */
export function useDetailsOpen(): boolean {
  const ff = useFormFactor();
  return useStore((s) => (ff === 'desktop' ? s.detailsOpen : s.overlayDetailsOpen));
}

export function setDetailsOpen(v: boolean) {
  useStore.getState().set(currentFormFactor() === 'desktop' ? { detailsOpen: v } : { overlayDetailsOpen: v });
}

export function toggleDetailsOpen() {
  const s = useStore.getState();
  setDetailsOpen(!(currentFormFactor() === 'desktop' ? s.detailsOpen : s.overlayDetailsOpen));
}

/** Sidebar visibility: never collapsed on a phone; its own field on the tablet sidebar range. */
export function useSidebarCollapsed(): boolean {
  const phone = useFormFactor() === 'phone';
  const tabletSidebar = useSidebarTablet();
  return useStore((s) => (phone ? false : tabletSidebar ? s.tabletSidebarCollapsed : s.sidebarCollapsed));
}

export function toggleSidebar() {
  if (currentFormFactor() === 'phone') return;
  const s = useStore.getState();
  if (currentSidebarTablet()) s.set({ tabletSidebarCollapsed: !s.tabletSidebarCollapsed });
  else s.set({ sidebarCollapsed: !s.sidebarCollapsed });
}

export const useStore = create<State>((set, get) => ({
  user: null,
  devLogin: false,
  authChecked: false,
  bots: [],
  live: {},
  selectedBotId: lsGet(LS_SELECTED),
  transcripts: {},
  routines: {},
  computer: null,
  connectionsVersion: 0,
  conversationsRev: 0,
  sseConnected: false,
  detailsOpen: lsGet(LS_DETAILS) !== '0',
  sidebarCollapsed: lsGet(LS_SIDEBAR) === '1',
  modal: null,
  viewerOpen: false,
  mobilePane: 'list',
  overlayDetailsOpen: false,
  tabletSidebarCollapsed: true,
  viewerMode: 'watch',
  detailsTabRequest: null,

  async checkAuth() {
    try {
      const { user, devLogin } = await api.me();
      set({ user, devLogin, authChecked: true });
    } catch {
      set({ user: null, authChecked: true });
    }
  },

  async loadBots() {
    const { bots, live } = await api.bots();
    // Keep live entries for ids the list does not include (e.g. channel threads).
    const liveMap: Record<string, LiveState> = { ...get().live };
    for (const l of live) liveMap[l.botId] = l;
    // Hidden bots (e.g. a task's thread bot) are not in the list; keep their live state.
    for (const [id, state] of Object.entries(get().live)) if (!liveMap[id]) liveMap[id] = state;
    const sel = get().selectedBotId;
    const selectedBotId = sel && bots.some((b) => b.id === sel) ? sel : (bots.find((b) => b.isPrimary) ?? bots[0])?.id ?? null;
    set({ bots, live: liveMap });
    if (selectedBotId !== get().selectedBotId || !get().transcripts[selectedBotId ?? '']) {
      if (selectedBotId) get().selectBot(selectedBotId, { auto: true });
    }
  },

  selectBot(id, opts) {
    // A bot picked by the user also brings up the chat pane on a phone; the default on load does not.
    set(opts?.auto ? { selectedBotId: id } : { selectedBotId: id, mobilePane: 'chat' });
    lsSet(LS_SELECTED, id);
    const t = get().transcripts[id];
    if (!t?.loaded) get().loadRows(id).catch(console.error);
    get().loadRoutines(id).catch(console.error);
    const bot = get().bots.find((b) => b.id === id);
    if (bot?.unread) api.markRead(id).catch(() => {});
  },

  async loadRows(id) {
    const mine = (loadSeq.get(id) ?? 0) + 1;
    loadSeq.set(id, mine);
    const { generation, rows } = await api.rows(id);
    if (loadSeq.get(id) !== mine) return;
    const cur = get().transcripts[id];
    // A different generation means the conversation was switched (e.g. reopened on another
    // device): replace the transcript instead of merging, and let open views refetch.
    const replacing = !!cur && cur.generation !== generation;
    const bySeq: Record<number, Row> = {};
    for (const r of rows) bySeq[r.seq] = r;
    // Merge with anything that streamed in while we were fetching.
    const prev = get().transcripts[id];
    if (prev && !replacing) {
      for (const r of Object.values(prev.bySeq)) if (!bySeq[r.seq] || bySeq[r.seq].updatedSeq < r.updatedSeq) bySeq[r.seq] = r;
    }
    set((s) => ({
      transcripts: { ...s.transcripts, [id]: { generation, bySeq, loaded: true } },
      ...(replacing ? { conversationsRev: s.conversationsRev + 1 } : {}),
    }));
    if (import.meta.env.DEV && new URLSearchParams(location.search).has('fixtures')) {
      import('./dev/fixtures').then((m) => m.injectFixtures());
    }
  },

  async loadRoutines(id) {
    const { routines } = await api.routines(id);
    set((s) => ({ routines: { ...s.routines, [id]: routines } }));
  },

  async loadComputer() {
    const { computer } = await api.computer();
    set({ computer });
  },

  upsertRows(botId, generation, rows) {
    set((s) => {
      const prev = s.transcripts[botId];
      if (prev && generation < prev.generation) return {};
      const base: Transcript = !prev || generation > prev.generation ? { generation, bySeq: {}, loaded: prev?.loaded ?? false } : prev;
      const bySeq = { ...base.bySeq };
      for (const r of rows) {
        const cur = bySeq[r.seq];
        if (!cur || r.updatedSeq >= cur.updatedSeq) bySeq[r.seq] = r;
      }
      return { transcripts: { ...s.transcripts, [botId]: { ...base, generation, bySeq } } };
    });
  },

  handleEvent(ev) {
    const s = get();
    switch (ev.type) {
      case 'hello':
      case 'ping':
        return;
      case 'rows': {
        s.upsertRows(ev.botId, ev.generation, ev.rows);
        // Rows for a known channel's thread arriving while that channel is not the open one
        // can change its unread dot: reload the channels store so the sidebar reflects it.
        const cs = useChannels.getState();
        const ch = cs.channels.find((c) => c.thread.id === ev.botId);
        if (ch && cs.openThreadId !== ev.botId) cs.load();
        return;
      }
      case 'cleared':
        set((st) => ({ transcripts: { ...st.transcripts, [ev.botId]: { generation: ev.generation, bySeq: {}, loaded: true } }, conversationsRev: st.conversationsRev + 1 }));
        return;
      case 'switched':
        // Lower the stored generation directly: `upsertRows` would drop older-generation rows.
        set((st) => ({ transcripts: { ...st.transcripts, [ev.botId]: { generation: ev.generation, bySeq: {}, loaded: false } }, conversationsRev: st.conversationsRev + 1 }));
        get().loadRows(ev.botId).catch(console.error);
        return;
      case 'live':
        set((st) => ({ live: { ...st.live, [ev.state.botId]: ev.state } }));
        return;
      case 'roster':
        s.loadBots().catch(console.error);
        return;
      case 'bot': {
        // Channel threads are hidden bots: the server emits `bot` events for them too.
        // Route those to the channel instead of the sidebar bot list.
        if (useChannels.getState().channels.some((c) => c.thread.id === ev.bot.id)) {
          useChannels.getState().applyThread(ev.bot);
          return;
        }
        const exists = s.bots.some((b) => b.id === ev.bot.id);
        // Opening a bot marks it read; keep the open bot at 0 unread.
        if (ev.bot.id === s.selectedBotId && ev.bot.unread > 0 && document.visibilityState === 'visible') api.markRead(ev.bot.id).catch(() => {});
        set((st) => ({ bots: exists ? st.bots.map((b) => (b.id === ev.bot.id ? ev.bot : b)) : [...st.bots, ev.bot] }));
        return;
      }
      case 'computer':
        set({ computer: ev.state });
        return;
      case 'routines':
        if (s.routines[ev.botId] || ev.botId === s.selectedBotId) s.loadRoutines(ev.botId).catch(console.error);
        return;
      case 'tasks':
      case 'memories':
      case 'meetings':
      case 'inbox':
      case 'objectives':
        // Picked up by configStore.ts (Tasks view, Library/Tasks tabs, bot settings).
        window.dispatchEvent(new CustomEvent('taskbot:event', { detail: ev }));
        return;
      case 'connections':
        set((st) => ({ connectionsVersion: st.connectionsVersion + 1 }));
        return;
      case 'channels':
        // A channel changed on the server: reload the channels store so the sidebar (unread dots) updates.
        useChannels.getState().load();
        return;
    }
  },

  setModal(modal) { set({ modal }); },

  requestDetailsTab(tab) {
    set({ detailsTabRequest: { tab, seq: (get().detailsTabRequest?.seq ?? 0) + 1 } });
    // Bring the panel to the front, honouring the form factor like `setDetailsOpen` does.
    get().set(currentFormFactor() === 'desktop' ? { detailsOpen: true } : { overlayDetailsOpen: true });
  },

  set(p) {
    if (p.detailsOpen !== undefined) lsSet(LS_DETAILS, p.detailsOpen ? '1' : '0');
    if (p.sidebarCollapsed !== undefined) lsSet(LS_SIDEBAR, p.sidebarCollapsed ? '1' : '0');
    set(p);
  },
}));

/** Rows for a bot, ordered by seq. */
export function sortedRows(t: Transcript | undefined): Row[] {
  if (!t) return [];
  return Object.values(t.bySeq).sort((a, b) => a.seq - b.seq);
}

export const displayName = (b: Pick<Bot, 'name' | 'label'>) => (b.label ? `${b.name} · ${b.label}` : b.name);

export function useSelectedBot(): Bot | undefined {
  return useStore((s) => s.bots.find((b) => b.id === s.selectedBotId));
}
