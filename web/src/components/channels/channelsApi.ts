import type { Bot, LiveState } from '@shared/types';
import { req } from '../../lib/api';

export interface Channel {
  id: string;
  name: string;
  slug: string;
  icon: string;
  color: string;
  purpose: string;
  unread: boolean;
  greetingPending: boolean;
  createdAt: number;
  /** The channel's hidden bot conversation. Never appears in the store's bot list. */
  thread: Bot & { live?: LiveState };
}

export interface NewChannel { name: string; icon: string; color: string; purpose: string }
export type ChannelUpdate = Partial<Pick<Channel, 'name' | 'icon' | 'color' | 'purpose'>>;
export type GreetingChoice = 'yes' | 'no' | 'later';

export const channelsApi = {
  list: () => req<{ channels: Channel[] }>('GET', '/channels'),
  create: (c: NewChannel) => req<{ channel: Channel }>('POST', '/channels', c),
  patch: (id: string, c: ChannelUpdate) => req<{ channel: Channel }>('PATCH', `/channels/${encodeURIComponent(id)}`, c),
  del: (id: string) => req<{ ok: true }>('DELETE', `/channels/${encodeURIComponent(id)}`),
  greeting: (id: string, choice: GreetingChoice) => req<{ channel: Channel }>('POST', `/channels/${encodeURIComponent(id)}/greeting`, { choice }),
};