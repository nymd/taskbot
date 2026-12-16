import { create } from 'zustand';
import type { Channel, NewChannel } from './channelsApi';
import { channelsApi } from './channelsApi';

interface ChannelsState {
  channels: Channel[];
  loaded: boolean;
  selectedId: string | null;
  dialogOpen: boolean;
  load(): Promise<void>;
  create(c: NewChannel): Promise<Channel>;
  select(id: string | null): void;
  setDialogOpen(open: boolean): void;
}

export const useChannels = create<ChannelsState>((set) => ({
  channels: [],
  loaded: false,
  selectedId: null,
  dialogOpen: false,
  load: async () => {
    try {
      const { channels } = await channelsApi.list();
      set({ channels, loaded: true });
    } catch {
      // The API may not exist yet; render the section empty instead of spamming the console.
      set({ loaded: true });
    }
  },
  create: async (c) => {
    const { channel } = await channelsApi.create(c);
    set((s) => ({ channels: s.channels.some((x) => x.id === channel.id) ? s.channels : [...s.channels, channel] }));
    return channel;
  },
  select: (id) => set({ selectedId: id }),
  setDialogOpen: (open) => set({ dialogOpen: open }),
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