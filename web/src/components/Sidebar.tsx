import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useConfigUI } from '../configStore';
import { TasksIsland } from './config/TasksView';
import { MeetingsIsland } from './meetings/MeetingsView';
import { InboxIsland } from './inbox/InboxView';
import { ObjectivesIsland } from './objectives/ObjectivesView';
import { MemoryIsland } from './memory/MemoryView';
import { DocumentsIsland } from './documents/DocumentsView';
import { DayIsland } from './day/DayView';
import { ChannelsSection } from './channels/ChannelsSection';
import type { Bot } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { displayName, useFormFactor, useSidebarCollapsed, toggleSidebar, useStore } from '../store';
import { api, req } from '../lib/api';
import { plainPreview } from '../lib/plainPreview';
import { dropPushSubscription } from '../lib/pushLogout';
import { Icon } from './Icon';
import { Menu } from './Menu';

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
}

export function TrafficLights() {
  return (
    <div className="traffic-lights" aria-hidden>
      <span style={{ background: '#FF5F57' }} />
      <span style={{ background: '#FEBC2E' }} />
      <span style={{ background: '#28C840' }} />
    </div>
  );
}

function previewFor(bot: Bot, running: boolean, awaiting: string | null) {
  if (awaiting) return plainPreview(`Waiting for you: ${awaiting}`);
  if (running && !bot.lastPreview) return 'Working…';
  return bot.lastPreview ? (plainPreview(bot.lastPreview) || '…') : 'No messages yet';
}

const BotRow = memo(function BotRow({ bot, selected, running, awaiting, onSelect }: { bot: Bot; selected: boolean; running: boolean; awaiting: string | null; onSelect: (id: string) => void }) {
  return (
    <button type="button" className={`bot-row${selected ? ' is-selected' : ''}`} onClick={() => onSelect(bot.id)} aria-current={selected || undefined} title={bot.isPrimary ? `${displayName(bot)} · primary bot` : bot.pinned ? `${displayName(bot)} · pinned` : displayName(bot)}>
      <span className="bot-row__avatar">
        <BotAvatarFor bot={bot} size={36} star={bot.isPrimary || bot.pinned} />
        {(running || awaiting || bot.unread > 0) && (
          <span className={`status-dot ${awaiting ? 'is-attention' : running ? 'is-working' : 'is-unread'}`} aria-label={awaiting ? 'Needs attention' : running ? 'Working' : 'Unread activity'} />
        )}
      </span>
      <span className="bot-row__text">
        <span className="bot-row__name">
          <span className="bot-row__name-text">{displayName(bot)}</span>
          {(bot.isPrimary || bot.pinned) && <span className="bot-row__pin" aria-hidden><Icon name="star" size={11} opacity={0.55} /></span>}
        </span>
        <span className="bot-row__preview">{previewFor(bot, running, awaiting)}</span>
      </span>
    </button>
  );
});

/** Sidebar notice while self-initiated work is paused, with a way back to Objectives. */
function PausedNotice() {
  const [paused, setPaused] = useState<boolean | null>(null);
  useEffect(() => {
    let stop = false;
    const load = () => {
      req<{ paused: boolean }>('GET', '/autonomy')
        .then((r) => { if (!stop) setPaused(r.paused); })
        .catch(() => { if (!stop) setPaused(null); });
    };
    load();
    const t = setInterval(load, 30000);
    return () => { stop = true; clearInterval(t); };
  }, []);
  if (!paused) return null;
  return (
    <div className="paused-note">
      <span className="paused-note__dot" aria-hidden />
      <span className="paused-note__text">Proactive work is paused</span>
      <button type="button" className="paused-note__link" onClick={() => useConfigUI.getState().setView('objectives')}>Objectives</button>
    </div>
  );
}

export function Sidebar() {
  const bots = useStore((s) => s.bots);
  const live = useStore((s) => s.live);
  const storeSelectedBotId = useStore((s) => s.selectedBotId);
  const inChat = useConfigUI((s) => s.view === 'chat');
  const selectedBotId = inChat ? storeSelectedBotId : null; // nothing highlighted while Tasks/Meetings is open
  const user = useStore((s) => s.user);
  const collapsed = useSidebarCollapsed();
  const formFactor = useFormFactor();
  const storeSelectBot = useStore((s) => s.selectBot);
  // Picking a bot (even the one already selected) leaves the Tasks view.
  const selectBot = useCallback((id: string) => { useConfigUI.getState().setView('chat'); storeSelectBot(id); }, [storeSelectBot]);
  const setModal = useStore((s) => s.setModal);
  const [accountMenu, setAccountMenu] = useState(false);
  const logout = async () => { await dropPushSubscription(); await api.logout().catch(() => {}); location.reload(); };

  // Pinned and primary bots lead the list; the rest follow their latest activity.
  const ordered = useMemo(
    () => [...bots].sort((a, b) => Number(b.isPrimary || b.pinned) - Number(a.isPrimary || a.pinned) || b.lastActivityAt - a.lastActivityAt),
    [bots],
  );

  return (
    <aside className={`sidebar${collapsed ? ' is-collapsed' : ''}`}>
      <div className="sidebar__titlebar">
        <TrafficLights />
        <div className="sidebar__controls">
          {formFactor !== 'phone' && (
            <button type="button" className="icon-btn icon-btn--plain" onClick={toggleSidebar} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title="Toggle sidebar (⌘B)">
              <Icon name="sidebar" opacity={0.66} />
            </button>
          )}
          {!collapsed && (
            <>
              <button type="button" className="icon-btn" onClick={() => setModal('search')} aria-label="Find a bot" title="Find a bot (⌘K)">
                <Icon name="search" opacity={0.66} />
              </button>
              <button type="button" className="icon-btn" onClick={() => setModal('create')} aria-label="New Bot" title="New Bot">
                <Icon name="plus" opacity={0.66} />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="sidebar__scroll">
        <InboxIsland />
        <TasksIsland />
        <ObjectivesIsland />
        <MemoryIsland />
        <DayIsland />
        <DocumentsIsland />
        <MeetingsIsland />
        {!collapsed && <PausedNotice />}
        <ChannelsSection />
        {!collapsed && (
          <div className="bot-section__head">
            <span className="bot-section__title">Bots</span>
          </div>
        )}
        <div className="bot-list">
          {ordered.map((b) =>
            collapsed ? (
              <button key={b.id} type="button" className={`bot-rail-item${selectedBotId === b.id ? ' is-selected' : ''}`} onClick={() => selectBot(b.id)} title={displayName(b)} aria-label={displayName(b)}>
                <BotAvatarFor bot={b} size={36} star={b.isPrimary || b.pinned} />
              </button>
            ) : (
              <BotRow key={b.id} bot={b} selected={selectedBotId === b.id} running={!!live[b.id]?.isRunning} awaiting={live[b.id]?.awaiting?.reason ?? null} onSelect={selectBot} />
            ),
          )}
          {!collapsed && ordered.every((b) => b.isPrimary) && (
            <button type="button" className="bot-list__empty" onClick={() => setModal('create')} aria-label="Create a Bot" title="Create a Bot">
              <span className="bot-list__empty-plus"><Icon name="plus" size={14} opacity={0.66} /></span>
              <span>
                <span className="bot-row__name">Create a Bot</span>
                <span className="bot-row__preview">Give it a job, like research or inbox triage</span>
              </span>
            </button>
          )}
        </div>
      </div>

      <div className="sidebar__footer">
        <div className="sidebar__fade" />
        {!collapsed && (
          <div className="account">
            <button type="button" className="account__btn" onClick={() => setAccountMenu(!accountMenu)} aria-haspopup="menu" aria-expanded={accountMenu} title={user?.email}>
              <span className="account__initials">{initials(user?.name ?? user?.email ?? '')}</span>
              <span className="account__name">{user?.name ?? user?.email}</span>
            </button>
            {accountMenu && (
              <Menu
                placement="above"
                onClose={() => setAccountMenu(false)}
                items={[
                  { label: 'Settings', hint: '⌘,', onSelect: () => useConfigUI.getState().openAppSettings() },
                  { label: 'Connect apps', onSelect: () => setModal('apps') },
                  { label: 'Log out', danger: true, onSelect: logout },
                ]}
              >
                <div className="menu__header">{user?.email}</div>
              </Menu>
            )}
          </div>
        )}
        <button type="button" className="icon-btn icon-btn--bordered" onClick={() => setModal('apps')} aria-label="Connect apps" title="Connect apps">
          <Icon name="apps" />
        </button>
      </div>
    </aside>
  );
}
