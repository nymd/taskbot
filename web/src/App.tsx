import { useEffect } from 'react';
import { startEvents } from './lib/events';
import { useStore, useFormFactor, useDetailsOpen, useSidebarCollapsed, toggleSidebar, toggleDetailsOpen, takePendingScreen } from './store';
import { ChatView } from './components/ChatView';
import { ComputerViewer } from './components/ComputerViewer';
import { DetailsPanel } from './components/DetailsPanel';
import { Sidebar } from './components/Sidebar';
import { SignIn } from './components/SignIn';
import { ConnectAppsModal } from './components/modals/ConnectAppsModal';
import { CreateBotModal } from './components/modals/CreateBotModal';
import { CreateGroupModal } from './components/modals/CreateGroupModal';
import { SearchModal } from './components/modals/SearchModal';
import { ConversationsModal } from './components/modals/ConversationsModal';
import { ConfigLayer } from './components/config/ConfigLayer';
import { TasksScreen } from './components/tasks/TasksScreen';
import { MeetingsView } from './components/meetings/MeetingsView';
import { InboxView } from './components/inbox/InboxView';
import { ObjectivesView } from './components/objectives/ObjectivesView';
import { MemoryView } from './components/memory/MemoryView';
import { DocumentsView } from './components/documents/DocumentsView';
import { DayView } from './components/day/DayView';
import { ChannelView } from './components/channels/ChannelView';
import { NewChannelModal } from './components/channels/NewChannelModal';
import { useChannels } from './components/channels/channelsStore';
import { useConfigUI } from './configStore';

function Shell() {
  const detailsOpen = useDetailsOpen();
  const modal = useStore((s) => s.modal);
  const viewerOpen = useStore((s) => s.viewerOpen);
  const collapsed = useSidebarCollapsed();
  const hasBot = useStore((s) => !!s.selectedBotId);
  const mobilePane = useStore((s) => s.mobilePane);
  const formFactor = useFormFactor();
  const view = useConfigUI((s) => s.view);
  const channelId = useChannels((s) => s.selectedId);
  const channelDialogOpen = useChannels((s) => s.dialogOpen);

  useEffect(() => {
    const st = useStore.getState();
    st.loadBots()
      .then(() => {
        // Deep link `/?screen=<botId>`: open that bot's computer in control mode.
        const id = takePendingScreen();
        if (!id || !useStore.getState().bots.some((b) => b.id === id)) return;
        const s = useStore.getState();
        s.selectBot(id);
        s.set({ viewerMode: 'control', viewerOpen: true });
      })
      .catch(console.error);
    st.loadComputer().catch(console.error);
    const stop = startEvents();
    // OAuth popups post back here; refresh connection-dependent views and the open transcript.
    const onMsg = (e: MessageEvent) => {
      if ((e.data as { type?: string })?.type !== 'taskbot-connected') return;
      const s = useStore.getState();
      s.set({ connectionsVersion: s.connectionsVersion + 1 });
      if (s.selectedBotId) s.loadRows(s.selectedBotId).catch(() => {});
    };
    window.addEventListener('message', onMsg);
    return () => { stop(); window.removeEventListener('message', onMsg); };
  }, []);

  // A push notification click (sw.js) or the /?view=inbox deep link opens the inbox.
  useEffect(() => {
    const openInbox = () => useConfigUI.getState().setView('inbox');
    const params = new URLSearchParams(location.search);
    if (params.get('view') === 'inbox') {
      params.delete('view');
      const qs = params.toString();
      history.replaceState(null, '', location.pathname + (qs ? `?${qs}` : '') + location.hash);
      // The initial loadBots may pick a default bot, which flips the view back to chat,
      // so set the inbox view only after that settles.
      useStore.getState().loadBots().then(openInbox, openInbox);
    }
    const onSwMsg = (e: MessageEvent) => {
      if ((e.data as { type?: string })?.type === 'taskbot-open-inbox') openInbox();
    };
    const sw = navigator.serviceWorker;
    sw?.addEventListener('message', onSwMsg);
    return () => { sw?.removeEventListener('message', onSwMsg); };
  }, []);

  // Opening Tasks on a phone replaces the chat pane, so the back button has somewhere to go.
  useEffect(() => {
    if (view !== 'chat') useStore.getState().set({ mobilePane: 'chat' });
  }, [view]);

  // Global shortcuts: ⌘K search, ⌘B sidebar, ⇧⌘, details, ⌘N new bot.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const st = useStore.getState();
      const key = e.key.toLowerCase();
      if (key === 'k') { e.preventDefault(); st.setModal(st.modal === 'search' ? null : 'search'); }
      else if (key === 'b') { e.preventDefault(); toggleSidebar(); }
      else if (e.shiftKey && (key === ',' || key === '<')) { e.preventDefault(); toggleDetailsOpen(); }
      else if (key === ',') { e.preventDefault(); useConfigUI.getState().openAppSettings(); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  const phone = formFactor === 'phone';
  const paneList = !hasBot || mobilePane === 'list';
  const classes = [
    'app',
    collapsed ? 'is-sidebar-collapsed' : '',
    detailsOpen && hasBot && view === 'chat' ? 'has-details' : '',
    phone ? 'is-phone' : '',
    formFactor === 'tablet' ? 'is-tablet' : '',
    phone ? (paneList ? 'pane-list' : 'pane-chat') : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={classes}>
      <Sidebar />
      {view === 'tasks' ? <TasksScreen /> : view === 'meetings' ? <MeetingsView /> : view === 'inbox' ? <InboxView /> : view === 'objectives' ? <ObjectivesView /> : view === 'memory' ? <MemoryView /> : view === 'documents' ? <DocumentsView /> : view === 'day' ? <DayView /> : view === 'channel' ? <ChannelView key={channelId ?? ''} /> : <ChatView />}
      {detailsOpen && hasBot && view === 'chat' && <DetailsPanel />}
      {modal === 'create' && <CreateBotModal />}
      {modal === 'group' && <CreateGroupModal />}
      {modal === 'search' && <SearchModal />}
      {modal === 'apps' && <ConnectAppsModal />}
      {modal === 'conversations' && <ConversationsModal />}
      {channelDialogOpen && <NewChannelModal />}
      {viewerOpen && <ComputerViewer />}
      <ConfigLayer />
    </div>
  );
}

export function App() {
  const authChecked = useStore((s) => s.authChecked);
  const user = useStore((s) => s.user);
  useEffect(() => { useStore.getState().checkAuth(); }, []);
  if (!authChecked) return <div className="boot" />;
  return user ? <Shell /> : <SignIn />;
}
