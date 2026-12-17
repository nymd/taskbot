import { useEffect, useMemo, useRef, useState } from 'react';
import type { Bot, ComputerState, Routine } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { api, openPopup } from '../lib/api';
import { botVars } from '../lib/colors';
import { nextRunLabel } from './config/ui';
import { endCall, isCallActive, startCall, useVoice } from '../voice/call';
import { displayName, setDetailsOpen, useSelectedBot, useStore, type DetailsTab } from '../store';
import { Icon } from './Icon';
import { ToolkitLogo } from './ToolkitLogo';
import { VoiceSettings } from './VoiceSettings';
import { MembersCard } from './MembersCard';
import { useConfigUI } from '../configStore';
import { Glyph } from './config/glyphs';
import { LibraryTab } from './config/LibraryTab';
import { BotTasks } from './config/TasksView';

export function computerStatusText(c: ComputerState | null): string {
  switch (c?.status) {
    case 'running': return 'Awake';
    case 'starting': case 'resuming': return 'Waking up…';
    case 'creating': return 'Setting up…';
    case 'suspending': return 'Going to sleep…';
    case 'error': return 'Unreachable';
    case 'suspended': case 'stopped': case 'absent': case undefined: return 'Asleep';
    default: return 'Asleep';
  }
}

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className={`toggle${on ? ' is-on' : ''}`} onClick={() => onChange(!on)}>
      <span className="toggle__knob" />
    </button>
  );
}

/** "Next today 8:00 AM" for the soonest enabled routine; '' when nothing is scheduled. */
function useNextRun(botId: string): string {
  const v = useConfigUI((s) => s.versions[`routines:${botId}`] ?? 0);
  const [next, setNext] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    api.routines(botId)
      .then((r) => {
        if (!alive) return;
        const upcoming = r.routines.filter((x) => x.enabled && x.nextRunAt !== null).map((x) => x.nextRunAt as number).sort((a, b) => a - b);
        setNext(upcoming[0] ?? null);
      })
      .catch(() => { if (alive) setNext(null); });
    return () => { alive = false; };
  }, [botId, v]);
  return next === null ? '' : nextRunLabel(next).replace(/^Next /, '');
}

function RoutineRow({ r }: { r: Routine }) {
  const [enabled, setEnabled] = useState(r.enabled);
  useEffect(() => setEnabled(r.enabled), [r.enabled]);
  const toggle = async (v: boolean) => {
    setEnabled(v);
    try { await api.setRoutine(r.id, v); } catch { setEnabled(!v); }
  };
  return (
    <div className="panel-row panel-row--routine" title={r.prompt}>
      <span className="panel-row__icon"><Icon name="clock" opacity={0.52} /></span>
      <span className="panel-row__text">
        <span className="panel-row__title">{r.name}</span>
        <span className="panel-row__sub">{enabled ? nextRunLabel(r.nextRunAt) || r.description || r.schedule : 'Paused'}</span>
      </span>
      <Toggle on={enabled} onChange={toggle} label={`${r.name} ${enabled ? 'on' : 'off'}`} />
    </div>
  );
}

const SLEEPING_STATUSES = new Set(['suspended', 'stopped', 'absent']);

function ComputerCard({ bot }: { bot: Bot }) {
  const computer = useStore((s) => s.computer);
  const set = useStore((s) => s.set);
  const [shot, setShot] = useState<string | null>(null);
  const running = computer?.status === 'running';

  // Refresh the thumbnail every ~4s while visible and awake. 204 = no screen yet.
  useEffect(() => {
    setShot(null);
    if (!running) return;
    let alive = true;
    let url: string | null = null;
    const load = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const res = await fetch(`/api/bots/${bot.id}/screenshot`, { credentials: 'include', cache: 'no-store' });
        if (!alive) return;
        if (res.status === 204) { setShot(null); return; }
        if (res.status === 200) {
          const blob = await res.blob();
          if (!alive) return;
          const next = URL.createObjectURL(blob);
          setShot(next);
          if (url) URL.revokeObjectURL(url);
          url = next;
        }
      } catch { /* keep last frame */ }
    };
    load();
    const t = setInterval(load, 4000);
    return () => { alive = false; clearInterval(t); if (url) URL.revokeObjectURL(url); };
  }, [bot.id, running]);

  const busy = computer?.status === 'starting' || computer?.status === 'resuming' || computer?.status === 'creating';
  // Decide from the server's provider, not orgoId's presence: a local Docker desktop stores an id
  // too, and it is always 'taskbot-desktop-<hash>' (containerName in server/src/desktop/provider.ts).
  const isLocal = !!computer?.orgoId?.startsWith('taskbot-desktop-');
  const asleep = !!computer && SLEEPING_STATUSES.has(computer.status);
  return (
    <div className="panel-card">
      <div className="panel-row panel-row--computer" role="button" tabIndex={0} onClick={() => set({ viewerOpen: true })} onKeyDown={(e) => { if (e.key === 'Enter') set({ viewerOpen: true }); }} title="Open the computer viewer">
        <span className="panel-row__text">
          <span className="panel-row__title">{isLocal ? 'Local computer' : "Bot's computer"}</span>
          <span className="panel-row__meta">{computerStatusText(computer)}{computer?.error && computer.status === 'error' ? ` · ${computer.error}` : ''}</span>
        </span>
        <span className={`computer-thumb${shot ? ' has-shot' : ''}`}>
          {shot ? <img src={shot} alt="Bot's screen" /> : running || busy ? (
            <span className="computer-thumb__awake"><span className={`status-dot ${busy ? 'is-attention' : 'is-working'}`} /></span>
          ) : (
            <>
              <span className="computer-thumb__face"><i /><i /></span>
              <span className="computer-thumb__z1">z</span>
              <span className="computer-thumb__z2">z</span>
            </>
          )}
        </span>
      </div>
      {!running && !busy && (
        <button type="button" className="panel-row panel-row--action" onClick={() => api.ensureComputer().catch(() => {})}>
          <Icon name="monitor" size={14} opacity={0.56} /> {asleep ? `Wake ${isLocal ? 'local computer' : 'computer'}` : 'Wake computer'}
        </button>
      )}
    </div>
  );
}

/** The Activity lead: what the bot is doing right now, the next scheduled run, and any blocker. */
function NowCard({ bot }: { bot: Bot }) {
  const live = useStore((s) => s.live[bot.id]);
  const next = useNextRun(bot.id);
  const lines = useMemo(() => {
    const out: { text: string; cls: string }[] = [];
    if (live?.awaiting?.reason) out.push({ text: `Blocked — waiting on you: ${live.awaiting.reason}`, cls: 'is-blocked' });
    else if (live?.isRunning && live.activity) out.push({ text: `Working — ${live.activity.kind === 'on_its_computer' || live.activity.kind === 'running_commands' ? 'on its computer' : humanActivity(live.activity.kind)}`, cls: 'is-working' });
    else if (live?.activity?.kind === 'waiting_for_you') out.push({ text: 'Waiting for you', cls: 'is-blocked' });
    if (next) out.push({ text: `Next run — ${next}`, cls: '' });
    return out;
  }, [live, next]);
  if (lines.length === 0) return null;
  return (
    <div className="panel-card details-now">
      {lines.map((l) => <div key={l.text} className={`details-now__line${l.cls ? ` ${l.cls}` : ''}`}>{l.text}</div>)}
    </div>
  );
}

function humanActivity(kind: string): string {
  switch (kind) {
    case 'thinking': return 'thinking';
    case 'working': return 'working';
    case 'searching_web': case 'reading_web': case 'browsing_web': return 'browsing the web';
    case 'on_its_computer': case 'running_commands': return 'on its computer';
    case 'waiting_on_command': return 'waiting on a command';
    case 'messaging_named': return 'sending messages';
    case 'connecting_service': return 'connecting a service';
    case 'drafting_file': return 'drafting a file';
    case 'remembering': return 'taking notes';
    default: return 'working';
  }
}

export function DetailsPanel() {
  const bot = useSelectedBot();
  const botId = bot?.id;
  const routines = useStore((s) => (botId ? s.routines[botId] : undefined));
  const [tab, setTab] = useState<DetailsTab>('activity');
  const [hideSuggested, setHideSuggested] = useState(() => { try { return localStorage.getItem('taskbot.hideSuggested') === '1'; } catch { return false; } });
  const tabRequest = useStore((s) => s.detailsTabRequest);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const voiceRef = useRef<HTMLDivElement>(null);
  const inCall = useVoice((s) => isCallActive(s) && s.botId === botId);
  const prevBot = useRef(bot?.id);
  useEffect(() => {
    if (prevBot.current !== bot?.id) { prevBot.current = bot?.id; setVoiceOpen(false); }
  }, [bot?.id]);
  // A view (e.g. Documents' "Browse saved files") asked for a specific tab: switch to it,
  // then clear the request so a remount does not jump back to it.
  useEffect(() => {
    if (!tabRequest) return;
    setTab(tabRequest.tab);
    useStore.getState().set({ detailsTabRequest: null });
  }, [tabRequest]);
  useEffect(() => {
    if (!voiceOpen) return;
    const onDown = (e: MouseEvent) => { if (voiceRef.current && !voiceRef.current.contains(e.target as Node)) setVoiceOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setVoiceOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [voiceOpen]);
  if (!bot) return null;

  const addSlack = async () => {
    const popup = openPopup('about:blank');
    try { const { redirectUrl } = await api.connect('slack'); if (popup) popup.location.href = redirectUrl; } catch { popup?.close(); }
  };

  return (
    <aside className="details" style={botVars(bot.avatarColor)} aria-label="Conversation details">
      <div className="details__top">
        <button type="button" className="icon-btn icon-btn--bordered details__gear" onClick={() => useConfigUI.getState().openBotSettings(bot.id)} aria-label="Bot settings" title="Bot settings">
          <Glyph name="gear" size={16} opacity={0.7} />
        </button>
        <button type="button" className="icon-btn icon-btn--bordered details__close" onClick={() => setDetailsOpen(false)} aria-label="Close details">
          <Icon name="close" opacity={0.92} />
        </button>
      </div>
      <div className="details__scroll">
        <div className="details__identity">
          <BotAvatarFor bot={bot} size={48} />
          <div className="details__name" title={displayName(bot)}>{displayName(bot)}</div>
        </div>
        <div className="details__tabs">
          <div className="segmented">
            <button type="button" className={tab === 'activity' ? 'is-active' : ''} onClick={() => setTab('activity')}>Activity</button>
            <button type="button" className={tab === 'tasks' ? 'is-active' : ''} onClick={() => setTab('tasks')}>Tasks</button>
            <button type="button" className={tab === 'library' ? 'is-active' : ''} onClick={() => setTab('library')}>Library</button>
          </div>
        </div>
        {tab === 'activity' ? (
          <div className="details__sections">
            {bot.kind !== 'room' && <NowCard bot={bot} />}
            <section>
              <div className="section-label section-label--row">
                <span>Upcoming</span>
                <button type="button" className="link-btn link-btn--small" onClick={() => useConfigUI.getState().openBotSettings(bot.id, 'routines')}>Manage</button>
              </div>
              <div className="panel-card">
                {routines?.length ? routines.map((r) => <RoutineRow key={r.id} r={r} />) : (
                  <div className="panel-empty">Nothing scheduled. Try asking in chat, for example “send me a summary every weekday at 8am”.</div>
                )}
              </div>
            </section>
            {bot.kind === 'room' && (
              <section>
                <div className="section-label">Members</div>
                <MembersCard room={bot} />
              </section>
            )}
            {bot.kind !== 'room' && (
              <section>
                <div className="section-label">Computer</div>
                <ComputerCard bot={bot} />
              </section>
            )}
            {bot.kind !== 'room' && (
              <section ref={voiceRef}>
                <div className="section-label section-label--row">
                  <span>Voice chat</span>
                  <button
                    type="button"
                    className="link-btn link-btn--small"
                    onClick={() => setVoiceOpen((o) => !o)}
                    aria-expanded={voiceOpen}
                    aria-controls="details-voice-rows"
                  >
                    {voiceOpen ? 'Hide settings' : 'Preferences'}
                  </button>
                </div>
                <div className="panel-card">
                  <button type="button" className={`panel-row panel-row--action panel-row--call${inCall ? ' is-active' : ''}`} onClick={() => (inCall ? endCall() : startCall(bot.id))}>
                    <Icon name="voice_a" size={14} opacity={inCall ? 1 : 0.56} /> {inCall ? 'End voice chat' : 'Start voice chat'}
                  </button>
                  {voiceOpen && <div className="details-voice-inline"><VoiceSettings bot={bot} /></div>}
                </div>
              </section>
            )}
            {bot.kind !== 'room' && !hideSuggested && (
              <section>
                <div className="section-label section-label--row">
                  <span>Suggested</span>
                  <button type="button" className="link-btn link-btn--small" onClick={() => { setHideSuggested(true); try { localStorage.setItem('taskbot.hideSuggested', '1'); } catch { /* ignore */ } }}>Hide</button>
                </div>
                <div className="panel-card">
                  <button type="button" className="panel-row panel-row--link" onClick={addSlack}>
                    <span className="panel-row__glyph"><ToolkitLogo name="Slack" logo="/assets/icons/slack.svg" size={16} radius={4} /></span>
                    <span className="panel-row__title" style={{ flex: 1 }}>Add to Slack</span>
                    <Icon name="chev_right" size={12} opacity={0.56} />
                  </button>
                </div>
              </section>
            )}
          </div>
        ) : tab === 'tasks' ? <BotTasks bot={bot} /> : <LibraryTab bot={bot} />}
      </div>
    </aside>
  );
}