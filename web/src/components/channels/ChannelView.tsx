import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../../lib/api';
import { useConfigUI } from '../../configStore';
import { sortedRows, useFormFactor, useStore } from '../../store';
import { Composer } from '../Composer';
import { Glyph } from '../config/glyphs';
import { Icon } from '../Icon';
import { Menu } from '../Menu';
import { Transcript } from '../Transcript';
import { channelsApi, type GreetingChoice } from './channelsApi';
import { ensureChannelsLoaded, useChannels, useSelectedChannel } from './channelsStore';
import { ChannelIcon } from './icons';

/** The channel conversation: a hidden bot thread with a channel-flavoured header. Keyed by channel id. */
export function ChannelView() {
  const channel = useSelectedChannel();
  const formFactor = useFormFactor();
  const loadError = useChannels((s) => s.loadError);
  const set = useStore((s) => s.set);
  const loadRows = useStore((s) => s.loadRows);
  const sseConnected = useStore((s) => s.sseConnected);
  const transcript = useStore((s) => (channel ? s.transcripts[channel.thread.id] : undefined));
  const liveEvent = useStore((s) => (channel ? s.live[channel.thread.id] : undefined));
  const [menu, setMenu] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [greetingBusy, setGreetingBusy] = useState(false);
  const wasConnected = useRef(sseConnected);
  const rows = useMemo(() => sortedRows(transcript), [transcript]);
  const threadId = channel?.thread.id;

  // Opening a channel: load the thread's rows and mark the channel read on the server and locally.
  useEffect(() => {
    if (!threadId) return;
    ensureChannelsLoaded();
    loadRows(threadId).catch(() => {});
    api.markRead(threadId).catch(() => {});
    useChannels.getState().setOpenThreadId(threadId);
    const st = useChannels.getState();
    const c = st.channels.find((x) => x.id === st.selectedId);
    if (c) st.markRead(c.id);
    return () => useChannels.getState().setOpenThreadId(null);
  }, [threadId, loadRows]);

  // New rows arriving while the channel is open mark it read too, so its dot never reappears.
  useEffect(() => {
    if (!threadId) return;
    return useStore.subscribe((s, prev) => {
      const t = s.transcripts[threadId];
      if (t && prev.transcripts[threadId] !== t) api.markRead(threadId).catch(() => {});
    });
  }, [threadId]);

  // After an SSE reconnect the thread's rows may have moved on: refetch them.
  useEffect(() => {
    if (sseConnected && !wasConnected.current && threadId) loadRows(threadId).catch(() => {});
    wasConnected.current = sseConnected;
  }, [sseConnected, threadId, loadRows]);

  if (!channel) {
    return (
      <main className="chat">
        <div className="empty-chat">
          <div className="empty-chat__sub">{loadError ? "Couldn't load channels." : 'Loading…'}</div>
        </div>
      </main>
    );
  }

  const thread = channel.thread;
  const live = liveEvent ?? thread.live;
  const flash = (t: string) => { setError(t); setTimeout(() => setError(null), 4000); };

  const answerGreeting = async (choice: GreetingChoice) => {
    if (greetingBusy) return;
    setGreetingBusy(true); setError(null);
    try {
      const { channel: updated } = await channelsApi.greeting(channel.id, choice);
      useChannels.getState().update(updated);
      if (choice === 'yes') await api.send(thread.id, 'Yes, suggest some tasks you can do in this channel');
    } catch (e) {
      flash((e as Error).message || "Couldn't answer the greeting.");
    } finally {
      setGreetingBusy(false);
    }
  };

  const deleteChannel = async () => {
    if (!window.confirm(`Delete #${channel.slug}?`)) return;
    setError(null);
    try {
      await channelsApi.del(channel.id);
      useChannels.getState().remove(channel.id);
      useChannels.getState().select(null);
      useConfigUI.getState().setView('chat');
      if (formFactor === 'phone') useStore.getState().set({ mobilePane: 'list' });
    } catch (e) {
      flash(e instanceof ApiError && e.status === 409 ? e.message : "Couldn't delete the channel.");
    }
  };

  const openEdit = () => useChannels.getState().startEdit(channel.id);

  return (
    <main className="chat channel-view">
      <header className="chat__header">
        {formFactor === 'phone' && (
          <button
            type="button"
            className="back-btn"
            onClick={() => { set({ mobilePane: 'list' }); useConfigUI.getState().setView('chat'); }}
            aria-label="Back to bots"
            title="Back to bots"
          >
            <Glyph name="arrow_left" size={18} opacity={0.8} />
          </button>
        )}
        <ChannelIcon icon={channel.icon} color={channel.color} size={24} />
        <span className="channel-view__title" title={channel.name}>{channel.slug}</span>
        <span className="channel-view__menu-anchor">
          <button
            type="button"
            className="icon-btn channel-view__menu-btn"
            onClick={() => setMenu(!menu)}
            aria-haspopup="menu"
            aria-expanded={menu}
            aria-label="Channel menu"
            title="Channel menu"
          >
            <Icon name="more" opacity={0.66} />
          </button>
          {menu && (
            <Menu
              align="right"
              onClose={() => setMenu(false)}
              items={[
                { label: 'Rename', onSelect: openEdit },
                { label: 'Edit icon and colour', onSelect: openEdit },
                { label: 'Delete channel', danger: true, onSelect: deleteChannel },
              ]}
            />
          )}
        </span>
        <div className="chat__header-right">
          <button type="button" className="icon-btn icon-btn--bordered" onClick={() => useConfigUI.getState().setView('tasks')} aria-label="Tasks" title="Tasks">
            <Icon name="checklist" opacity={0.66} />
          </button>
        </div>
      </header>
      <Transcript
        bot={thread}
        rows={rows}
        live={live}
        loaded={!!transcript?.loaded}
        footer={channel.greetingPending ? (
          <div className="channel-greeting" role="group" aria-label="Suggest tasks for this channel?">
            {(['yes', 'no', 'later'] as const).map((choice) => (
              <button
                key={choice}
                type="button"
                className="channel-greeting__pill"
                disabled={greetingBusy}
                onClick={() => answerGreeting(choice)}
              >
                {choice === 'yes' ? 'Yes' : choice === 'no' ? 'No' : 'Not now'}
              </button>
            ))}
          </div>
        ) : undefined}
      />
      <Composer bot={thread} running={!!live?.isRunning} placeholder={`Message #${channel.slug}`} />
      {error && <div className="toast" role="status">{error}</div>}
    </main>
  );
}