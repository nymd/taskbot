import { useEffect, useMemo, useRef, useState } from 'react';
import type { Bot, Row } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { api } from '../lib/api';
import { botVars } from '../lib/colors';
import { displayName, setDetailsOpen, sortedRows, useFormFactor, useDetailsOpen, useSelectedBot, useStore } from '../store';
import { useConfigUI } from '../configStore';
import { Composer } from './Composer';
import { Glyph } from './config/glyphs';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { Transcript } from './Transcript';
import { VoiceCallBar } from './VoiceCallBar';

/** Plain-text rendering of a conversation: who said what, in order. */
function conversationText(bot: Bot, rows: Row[]): string {
  const out: string[] = [];
  for (const r of rows) {
    if (r.kind !== 'message') continue;
    const b = r.body;
    if (b.type !== 'message') continue;
    const sender = b.from ? b.from.name : b.role === 'user' ? 'You' : bot.name;
    const attach = b.attachments && b.attachments.length > 0 ? ` [attachments: ${b.attachments.map((a) => a.name).join(', ')}]` : '';
    out.push(`${sender}: ${b.text}${attach}`);
  }
  return out.join('\n\n');
}

/** Header action that copies the whole conversation, showing what will be copied first. */
function CopyConversation({ bot, rows, onFlash }: { bot: Bot; rows: Row[]; onFlash: (t: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const text = useMemo(() => conversationText(bot, rows), [bot, rows]);
  const preview = useMemo(() => {
    const head = text.length > 400 ? `${text.slice(0, 400).trimEnd()}…` : text;
    return head || 'This conversation has no messages yet.';
  }, [text]);
  const count = rows.filter((r) => r.kind === 'message').length;

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key, true); };
  }, [open]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setOpen(false);
      onFlash(count === 1 ? 'Last message copied' : `Last ${count} messages copied`);
    } catch { onFlash('Could not copy the conversation'); }
  };

  return (
    <span className="copy-conv" ref={ref}>
      <button type="button" className="icon-btn icon-btn--bordered" onClick={() => setOpen((o) => !o)} aria-label="Copy conversation" aria-expanded={open} title="Copy conversation">
        <Icon name="copy" opacity={0.66} />
      </button>
      {open && (
        <span className="copy-conv__panel" role="dialog" aria-label="Copy conversation">
          <span className="copy-conv__head">
            <span className="copy-conv__title">Copy conversation</span>
            <span className="copy-conv__count">Copies the last {count} {count === 1 ? 'message' : 'messages'}</span>
          </span>
          <span className="copy-conv__preview">{preview}</span>
          <span className="copy-conv__actions">
            <button type="button" className="btn btn--sm btn--secondary" onClick={() => setOpen(false)}>Cancel</button>
            <button type="button" className="btn btn--sm btn--primary" disabled={count === 0} onClick={() => void copy()}>Copy</button>
          </span>
        </span>
      )}
    </span>
  );
}

export function ChatView() {
  const bot = useSelectedBot();
  const transcript = useStore((s) => (bot ? s.transcripts[bot.id] : undefined));
  const live = useStore((s) => (bot ? s.live[bot.id] : undefined));
  const detailsOpen = useDetailsOpen();
  const formFactor = useFormFactor();
  const set = useStore((s) => s.set);
  const setModal = useStore((s) => s.setModal);
  const [menu, setMenu] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const rows = useMemo(() => sortedRows(transcript), [transcript]);

  if (!bot) {
    return (
      <main className="chat chat--empty">
        <div className="empty-chat"><div className="empty-chat__sub">No Bot selected.</div></div>
      </main>
    );
  }

  const flash = (t: string) => { setToast(t); setTimeout(() => setToast(null), 2000); };

  return (
    <main className="chat" style={botVars(bot.avatarColor)}>
      <Transcript bot={bot} rows={rows} live={live} loaded={!!transcript?.loaded} />
      <VoiceCallBar />
      <Composer bot={bot} running={!!live?.isRunning} />
      <header className="chat__header">
        {formFactor === 'phone' && (
          <button type="button" className="back-btn" onClick={() => set({ mobilePane: 'list' })} aria-label="Back to bots" title="Back to bots">
            <Glyph name="arrow_left" size={18} opacity={0.8} />
          </button>
        )}
        <span className="chat__pill-anchor">
          <button type="button" className="chat__pill" onClick={() => setMenu(!menu)} aria-haspopup="menu" aria-expanded={menu}>
            <BotAvatarFor bot={bot} size={24} />
            <span className="chat__pill-name">{displayName(bot)}</span>
          </button>
          {menu && (
            <Menu
              align="center"
              onClose={() => setMenu(false)}
              items={[
                { label: detailsOpen ? 'Hide details' : 'Show details', hint: '⇧⌘,', onSelect: () => setDetailsOpen(!detailsOpen) },
                { label: 'Open computer', onSelect: () => set({ viewerOpen: true }) },
                { label: 'New conversation', onSelect: () => api.fresh(bot.id).then(() => flash('Started a new conversation')).catch((e) => flash(e.message)) },
                { label: 'Conversations', onSelect: () => setModal('conversations') },
                { label: 'Bot settings', onSelect: () => useConfigUI.getState().openBotSettings(bot.id) },
              ]}
            />
          )}
        </span>
        <button type="button" className="chat__history" onClick={() => setModal('conversations')} aria-label="Conversation history" title="Conversation history">
          <Icon name="clock" opacity={0.66} />
        </button>
        <div className="chat__header-right">
          {!detailsOpen && (
            <button type="button" className="icon-btn icon-btn--bordered" onClick={() => setDetailsOpen(true)} aria-label="Show details" title="Show details">
              <Icon name="sidebar" opacity={0.66} style={{ transform: 'scaleX(-1)' }} />
            </button>
          )}
          <CopyConversation bot={bot} rows={rows} onFlash={flash} />
        </div>
      </header>
      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
  );
}
