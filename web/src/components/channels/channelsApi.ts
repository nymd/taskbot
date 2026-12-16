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
  thread: unknown;
}

export interface NewChannel { name: string; icon: string; color: string; purpose: string }

export const channelsApi = {
  list: () => req<{ channels: Channel[] }>('GET', '/channels'),
  create: (c: NewChannel) => req<{ channel: Channel }>('POST', '/channels', c),
};