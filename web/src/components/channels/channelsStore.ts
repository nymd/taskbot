import { create } from 'zustand';
import type { Bot } from '@shared/types';
import type { Channel, NewChannel } from './channelsApi';
import { channelsApi } from './channelsApi';

interface ChannelsState {
  channels: Channel[];
  loaded: boolean;
  loadError: boolean;
  selectedId: string | null;
  /** Thread id of the channel currently displayed, or null when no channel view is open. */
  openThreadId: string | null;
  dialogOpen: boolean;
  /** Channel the dialog edits, when it is open in edit mode. */
  editingId: string | null;
  load(): Promise<void>;
  create(c: NewChannel): Promise<Channel>;
  update(channel: Channel): void;
  /** Apply a `bot` event for a channel thread: hidden threads never join the bot list. */
  applyThread(thread: Bot): void;
  remove(id: string): void;
  markRead(id: string): void;
  select(id: string | null): void;
  setOpenThreadId(id: string | null): void;
  setDialogOpen(open: boolean): void;
  startNew(): void;
  startEdit(id: string): void;
}

let loadInFlight = false;
let trailingLoadQueued = false;

async function runLoad(set: (partial: Partial<ChannelsState>) => void) {
  loadInFlight = true;
  try {
    const { channels } = await channelsApi.list();
    set({ channels, loaded: true, loadError: false });
  } catch {
    // The API may not exist yet; stay unloaded so the next mount retries, and render the section empty.
    set({ loadError: true });
  } finally {
    loadInFlight = false;
    if (trailingLoadQueued) {
      trailingLoadQueued = false;
      void runLoad(set);
    }
  }
}

export const useChannels = create<ChannelsState>((set) => ({
  channels: [],
  loaded: false,
  loadError: false,
  selectedId: null,
  openThreadId: null,
  dialogOpen: false,
  editingId: null,
  load: async () => {
    if (loadInFlight) { trailingLoadQueued = true; return; }
    await runLoad(set);
  },
  create: async (c) => {
    const { channel } = await channelsApi.create(c);
    set((s) => ({ channels: s.channels.some((x) => x.id === channel.id) ? s.channels : [...s.channels, channel] }));
    return channel;
  },
  update: (channel) => set((s) => ({ channels: s.channels.map((c) => (c.id === channel.id ? channel : c)) })),
  applyThread: (thread) => set((s) => ({
    channels: s.channels.map((c) => (c.thread.id === thread.id ? { ...c, thread: { ...thread, live: c.thread.live } } : c)),
  })),
  remove: (id) => set((s) => ({ channels: s.channels.filter((c) => c.id !== id) })),
  markRead: (id) => set((s) => {
    const c = s.channels.find((x) => x.id === id);
    if (!c || !c.unread) return {};
    return { channels: s.channels.map((x) => (x.id === id ? { ...x, unread: false } : x)) };
  }),
  select: (id) => set({ selectedId: id }),
  setOpenThreadId: (id) => set({ openThreadId: id }),
  setDialogOpen: (open) => set({ dialogOpen: open, ...(open ? {} : { editingId: null }) }),
  startNew: () => set({ editingId: null, dialogOpen: true }),
  startEdit: (id) => set({ editingId: id, dialogOpen: true }),
}));

export const useSelectedChannel = (): Channel | null => {
  const channels = useChannels((s) => s.channels);
  const selectedId = useChannels((s) => s.selectedId);
  return channels.find((c) => c.id === selectedId) ?? null;
};

/** Load once per app session; safe to call from several places. */
export function ensureChannelsLoaded() {
  if (!useChannels.getState().loaded) void useChannels.getState().load();
}