import { useCallback, useEffect, useState } from 'react';
import type { ConversationSummary } from '@shared/types';
import { api } from '../../lib/api';
import { plainPreview } from '../../lib/plainPreview';
import { useSelectedBot, useStore } from '../../store';
import { Icon } from '../Icon';
import { Modal } from './Modal';

const dateFmt = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function ConversationsModal() {
  const bot = useSelectedBot();
  const setModal = useStore((s) => s.setModal);
  const conversationsRev = useStore((s) => s.conversationsRev);
  const isRunning = useStore((s) => (bot ? s.live[bot.id]?.isRunning : false));

  const close = useCallback(() => setModal(null), [setModal]);

  const [rows, setRows] = useState<ConversationSummary[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!bot) return;
    setError(null);
    try {
      const { conversations } = await api.conversations(bot.id);
      setRows(conversations);
      setLoaded(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [bot?.id]);

  useEffect(() => {
    void load();
  }, [load, conversationsRev]);

  if (!bot) return null;

  const open = async (generation: number) => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.openConversation(bot.id, generation);
      close();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const del = async (generation: number) => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    setConfirming(null);
    try {
      await api.deleteConversation(bot.id, generation);
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const fresh = async () => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.fresh(bot.id);
      close();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={close} className="conv-modal" label="Conversations">
      <div className="modal__header">
        <span className="modal__title">Conversations</span>
        <button type="button" className="modal__close" onClick={close} aria-label="Close"><Icon name="close" size={14} opacity={0.68} /></button>
      </div>
      <div className="conv-modal__list">
        {isRunning && <div className="conv-modal__note">The bot is working. Stop it to switch conversations.</div>}
        {actionError && <div className="conv-modal__error">{actionError}</div>}
        {error ? (
          <div className="conv-modal__error">
            {error} <button type="button" className="btn btn--sm btn--secondary" disabled={busy} onClick={() => void load()}>Retry</button>
          </div>
        ) : !loaded ? (
          <div className="conv-modal__note">Loading…</div>
        ) : rows.length === 0 ? (
          <div className="conv-modal__note">No conversations yet.</div>
        ) : (
          rows.map((c) => (
            <div key={c.generation} className={`conv-row${c.current ? ' is-current' : ''}`}>
              <button
                type="button"
                className="conv-row__main"
                disabled={!c.current && isRunning}
                title={!c.current && isRunning ? 'Stop the bot to switch conversations' : undefined}
                onClick={() => { if (c.current) close(); else void open(c.generation); }}
              >
                <span className="conv-row__title">{c.title ?? plainPreview(c.fallbackTitle)}</span>
                <span className="conv-row__sub">{c.messageCount} {c.messageCount === 1 ? 'message' : 'messages'} · {dateFmt.format(c.lastActivityAt)}</span>
              </button>
              {c.current ? (
                <span className="conv-row__tag">Current</span>
              ) : confirming === c.generation ? (
                <span className="conv-row__confirm">
                  <span>Delete?</span>
                  <button type="button" className="btn btn--sm btn--primary" disabled={busy} onClick={() => void del(c.generation)}>Yes</button>
                  <button type="button" className="btn btn--sm btn--secondary" disabled={busy} onClick={() => setConfirming(null)}>No</button>
                </span>
              ) : (
                <button type="button" className="btn btn--sm btn--secondary conv-row__delete" aria-label="Delete conversation" disabled={busy} onClick={() => setConfirming(c.generation)}>Delete</button>
              )}
            </div>
          ))
        )}
      </div>
      <div className="modal__footer">
        <button type="button" className="btn btn--sm btn--primary" disabled={busy} onClick={() => void fresh()}>New conversation</button>
      </div>
    </Modal>
  );
}
