import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import type { Bot } from '@shared/types';
import { api } from '../lib/api';
import { displayName, useStore } from '../store';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { endCall, isCallActive, startCall, useVoice } from '../voice/call';
import { useDictation } from '../voice/dictation';
import { AttachmentBar } from './files/AttachmentBar';
import { chipsBlock, isUnknownFailure, sendIds, useAttachments } from './files/attachments';

const MAX_H = 200;
const drafts = new Map<string, string>();
const PREFILL_EVENT = 'taskbot:prefill-composer';

/** Append `text` to a bot's composer draft and focus it. Fills only: the user still presses send.
 *  It never overwrites what is already typed there. */
export function prefillComposer(botId: string, text: string) {
  const cur = drafts.get(botId) ?? '';
  drafts.set(botId, cur.trim() ? `${cur}\n${text}` : text);
  window.dispatchEvent(new CustomEvent(PREFILL_EVENT, { detail: { botId, text } }));
}

export function Composer({ bot, running, placeholder }: { bot: Bot; running: boolean; placeholder?: string }) {
  const [text, setText] = useState(() => drafts.get(bot.id) ?? '');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const setModal = useStore((s) => s.setModal);
  const target = `bot:${bot.id}`;
  const chips = useAttachments((s) => s.byTarget[target]);
  const addUploads = useAttachments((s) => s.addUploads);
  /** The bot this composer currently shows. A send that returns after a bot switch must not
   *  clear the other bot's text: compare against this ref, not the captured id. */
  const currentBot = useRef(bot.id);

  // Per-bot drafts.
  useEffect(() => { currentBot.current = bot.id; setText(drafts.get(bot.id) ?? ''); setError(null); ref.current?.focus(); }, [bot.id]);
  useEffect(() => { drafts.set(bot.id, text); }, [bot.id, text]);

  // A card can ask for a fresh action: its button appends to the composer here, without sending
  // and without discarding what the user already typed.
  useEffect(() => {
    const onPrefill = (e: Event) => {
      const detail = (e as CustomEvent<{ botId: string; text: string }>).detail;
      if (!detail || detail.botId !== bot.id) return;
      setText((cur) => (cur.trim() ? `${cur}\n${detail.text}` : detail.text));
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
    };
    window.addEventListener(PREFILL_EVENT, onPrefill);
    return () => window.removeEventListener(PREFILL_EVENT, onPrefill);
  }, [bot.id]);

  // Auto-grow.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!text) { el.style.height = ''; el.style.overflowY = 'hidden'; return; }
    el.style.height = '0px';
    el.style.height = `${Math.min(el.scrollHeight, MAX_H)}px`;
    el.style.overflowY = el.scrollHeight > MAX_H ? 'auto' : 'hidden';
  }, [text]);

  // ⌘I focuses the prompt.
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i') { e.preventDefault(); ref.current?.focus(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  const send = async () => {
    const list = useAttachments.getState().byTarget[target] ?? [];
    const t = text.trim();
    if (sending || list.some((c) => c.sending) || chipsBlock(list) || (!t && list.length === 0)) return;
    const sentId = bot.id;
    const keys = list.map((c) => c.key);
    const ids = sendIds(list);
    const store = useAttachments.getState();
    store.markSending(target, keys, true);
    setSending(true); setError(null);
    try {
      await api.send(sentId, t, list.length > 0 ? ids : undefined);
      // The sent chips go with the message, whatever this composer shows now; only the text of
      // the bot that was sent to is cleared, and only while that bot is still on screen.
      useAttachments.getState().dropSent(target, keys);
      drafts.delete(sentId);
      if (currentBot.current === sentId) setText('');
    } catch (e) {
      // A definite server refusal (4xx) frees the chips again; a network failure or a 5xx may have
      // reached the server, so the chips are marked possibly sent and never deleted.
      if (isUnknownFailure(e)) useAttachments.getState().markSent(target, keys);
      else useAttachments.getState().markSending(target, keys, false);
      if (currentBot.current === sentId) setError((e as Error).message || 'Message failed to send');
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  };

  const stop = () => api.interrupt(bot.id).catch((e) => setError(e.message));
  const fresh = () => api.fresh(bot.id).catch((e) => setError(e.message));

  // Dictation: insert the transcript at the cursor.
  const insertText = (t: string) => {
    const el = ref.current;
    setText((cur) => {
      const start = el && document.activeElement === el ? el.selectionStart : cur.length;
      const end = el && document.activeElement === el ? el.selectionEnd : cur.length;
      const before = cur.slice(0, start);
      const after = cur.slice(end);
      const pre = before && !/\s$/.test(before) ? ' ' : '';
      const post = after && !/^\s/.test(after) ? ' ' : '';
      requestAnimationFrame(() => { if (el) { const pos = before.length + pre.length + t.length; el.focus(); el.setSelectionRange(pos, pos); } });
      return before + pre + t + post + after;
    });
  };
  const dictation = useDictation(insertText, setError, bot.voiceLanguage);
  const inCall = useVoice((s) => isCallActive(s) && s.botId === bot.id);

  const hasText = text.trim().length > 0;
  const chipList = chips ?? [];
  const canSend = hasText || chipList.length > 0;
  const blocked = chipsBlock(chipList);
  const multiline = text.includes('\n') || (ref.current?.scrollHeight ?? 0) > 30;

  // Drag-and-drop onto the composer adds files; only a drag that carries files is refused here
  // (preventDefault), so other drags keep the browser's default behaviour.
  const hasFiles = (e: DragEvent): boolean =>
    Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const onDragOver = (e: DragEvent) => { if (hasFiles(e)) e.preventDefault(); };
  const onDrop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    addUploads(target, Array.from(e.dataTransfer.files ?? []));
  };
  // Pasting files adds them. Plain text is left to the textarea; a paste with both files and text
  // keeps the text, so only files-only pastes are intercepted.
  const onPaste = (e: ClipboardEvent) => {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length === 0) return;
    if (e.clipboardData?.getData('text/plain')) return;
    e.preventDefault();
    addUploads(target, files);
  };

  return (
    <div className="composer-area" onDragOver={onDragOver} onDrop={onDrop}>
      {error && <div className="composer__error">{error} <button type="button" className="link-btn" onClick={() => setError(null)}>Dismiss</button></div>}
      <AttachmentBar key={target} target={target} />
      <div className={`composer${multiline ? ' is-multiline' : ''}`}>
        <div className="composer__left">
          <span className="composer__plus-anchor">
            <button type="button" className="composer__btn" onClick={() => setMenu(!menu)} aria-label="More actions" aria-expanded={menu}>
              <Icon name="composer_plus" opacity={0.56} />
            </button>
            {menu && (
              <Menu
                placement="above"
                onClose={() => setMenu(false)}
                items={[
                  { label: 'New conversation', onSelect: fresh },
                  { label: 'Connect apps', onSelect: () => setModal('apps') },
                ]}
              />
            )}
          </span>
          <textarea
            ref={ref}
            className="composer__input"
            rows={1}
            value={text}
            placeholder={placeholder ?? `Message ${displayName(bot)}`}
            onChange={(e) => setText(e.target.value)}
            onPaste={onPaste}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
            }}
            aria-label={`Message ${bot.name}`}
          />
        </div>
        <div className="composer__right">
          <button
            type="button"
            className={`composer__btn${dictation.state === 'recording' ? ' is-recording' : dictation.state === 'transcribing' ? ' is-transcribing' : ''}`}
            aria-label={dictation.state === 'recording' ? 'Stop dictation' : 'Dictate'}
            aria-pressed={dictation.state === 'recording'}
            title={dictation.state === 'recording' ? 'Release or click to stop · Esc cancels' : dictation.state === 'transcribing' ? 'Transcribing…' : 'Hold to dictate, or click to start'}
            disabled={dictation.state === 'transcribing'}
            onPointerDown={dictation.onPointerDown}
            onPointerUp={dictation.onPointerUp}
            onKeyDown={dictation.onKeyDown}
            onContextMenu={(e) => e.preventDefault()}
          >
            <Icon name="mic" opacity={0.56} />
          </button>
          {inCall && !canSend ? (
            <button type="button" className="composer__cta is-in-call" onClick={endCall} aria-label="End voice call" title="End voice call">
              <Icon name="voice_a" size={16} />
            </button>
          ) : running && !canSend ? (
            <button type="button" className="composer__cta" onClick={stop} aria-label="Stop" title="Stop">
              <Icon name="stop" size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="composer__cta"
              onClick={canSend ? send : () => startCall(bot.id)}
              disabled={canSend && (sending || blocked)}
              aria-label={canSend ? 'Send' : `Start voice chat with ${bot.name}`}
              title={canSend ? 'Send (Enter)' : 'Start voice chat'}
            >
              <Icon name={canSend ? 'arrow_up' : 'voice_a'} size={16} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
