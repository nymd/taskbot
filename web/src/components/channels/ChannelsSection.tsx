import { useEffect, useMemo, useState } from 'react';
import { useConfigUI } from '../../configStore';
import { useFormFactor, useSidebarCollapsed, useStore } from '../../store';
import { Glyph } from '../config/glyphs';
import { Icon } from '../Icon';
import { ChannelIcon } from './icons';
import { NewChannelModal } from './NewChannelModal';
import { ensureChannelsLoaded, useChannels, useSelectedChannel } from './channelsStore';
import type { Channel } from './channelsApi';
import './channels.css';

type Sort = 'recent' | 'alpha';

function openChannel(id: string) {
  const st = useStore.getState();
  st.set({ mobilePane: 'chat' });
  useConfigUI.getState().setView('channel');
  useChannels.getState().select(id);
}

/** Sidebar section listing channels, below the nav entries and above the bots. Hidden when the sidebar is a rail. */
export function ChannelsSection() {
  const collapsed = useSidebarCollapsed();
  const view = useConfigUI((s) => s.view);
  const selectedId = useChannels((s) => s.selectedId);
  const dialogOpen = useChannels((s) => s.dialogOpen);
  const setDialogOpen = useChannels((s) => s.setDialogOpen);
  const [filterOpen, setFilterOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<Sort>('recent');

  useEffect(() => { ensureChannelsLoaded(); }, []);

  const channels = useChannels((s) => s.channels);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? channels.filter((c) => c.name.toLowerCase().includes(q)) : channels.slice();
    return sort === 'alpha' ? list.sort((a, b) => a.name.localeCompare(b.name)) : list.sort((a, b) => b.createdAt - a.createdAt);
  }, [channels, query, sort]);

  if (collapsed) return null;

  return (
    <section className="channels-section">
      <div className="channels-section__head">
        <span className="channels-section__title">Channels</span>
        <span className="channels-section__actions">
          <button type="button" className={`icon-btn icon-btn--plain channels-section__btn${filterOpen ? ' is-active' : ''}`} onClick={() => { setFilterOpen((o) => !o); setQuery(''); }} aria-label={filterOpen ? 'Hide channel filter' : 'Search channels'} title="Search channels">
            <Icon name="search" opacity={0.66} />
          </button>
          <button type="button" className="icon-btn icon-btn--plain channels-section__btn" onClick={() => setDialogOpen(true)} aria-label="New channel" title="New channel">
            <Icon name="plus" opacity={0.66} />
          </button>
          <button type="button" className="icon-btn icon-btn--plain channels-section__btn" onClick={() => setSort((s) => (s === 'recent' ? 'alpha' : 'recent'))} aria-label={sort === 'recent' ? 'Sort alphabetically' : 'Sort by recent'} title={sort === 'recent' ? 'Sorted: recent — click for A/Z' : 'Sorted: A/Z — click for recent'}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" opacity={0.66}><path d="M7 5v14m0 0-3-3m3 3 3-3M14 7h7M14 12h5M14 17h3" /></svg>
          </button>
        </span>
      </div>
      {filterOpen && (
        <input
          className="text-input channels-section__filter"
          placeholder="Filter by name"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Filter channels by name"
          autoFocus
        />
      )}
      {shown.map((c) => (
        <ChannelRow key={c.id} channel={c} selected={view === 'channel' && selectedId === c.id} onSelect={openChannel} />
      ))}
      {dialogOpen && <NewChannelModal />}
    </section>
  );
}

function ChannelRow({ channel, selected, onSelect }: { channel: Channel; selected: boolean; onSelect: (id: string) => void }) {
  return (
    <button type="button" className={`channel-row${selected ? ' is-selected' : ''}`} onClick={() => onSelect(channel.id)} aria-current={selected || undefined} title={channel.name}>
      <ChannelIcon icon={channel.icon} color={channel.color} size={20} />
      <span className="channel-row__name">{channel.slug}</span>
      {channel.unread && <span className="channel-row__dot" aria-label="Unread" />}
    </button>
  );
}

/** Stand-in for a channel conversation until the chat view lands: icon, name, purpose, phone back button. */
export function ChannelPlaceholder() {
  const formFactor = useFormFactor();
  const channel = useSelectedChannel();
  if (!channel) return null;
  return (
    <main className="chat channel-placeholder">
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
        <div className="tasks-view__title">{channel.name}</div>
      </header>
      <div className="channel-placeholder__body">
        <ChannelIcon icon={channel.icon} color={channel.color} size={56} />
        <div className="channel-placeholder__name">{channel.name}</div>
        {channel.purpose && <div className="channel-placeholder__purpose">{channel.purpose}</div>}
      </div>
    </main>
  );
}