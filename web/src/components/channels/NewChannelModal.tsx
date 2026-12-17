import { useCallback, useState } from 'react';
import { CHANNEL_COLORS, CHANNEL_COLOR_ORDER, CHANNEL_ICONS, ChannelIcon } from './icons';
import type { ChannelColor, ChannelIconName } from './icons';
import { channelsApi } from './channelsApi';
import { useChannels } from './channelsStore';
import { Modal } from '../modals/Modal';
import { Icon } from '../Icon';
import { useConfigUI } from '../../configStore';
import { useStore } from '../../store';

const ICON_ROWS: ChannelIconName[][] = [CHANNEL_ICONS.slice(0, 8), CHANNEL_ICONS.slice(8, 16), CHANNEL_ICONS.slice(16, 24), CHANNEL_ICONS.slice(24)];
const COLOR_ROWS: ChannelColor[][] = [CHANNEL_COLOR_ORDER.slice(0, 5), CHANNEL_COLOR_ORDER.slice(5)];

export function NewChannelModal() {
  const setDialogOpen = useChannels((s) => s.setDialogOpen);
  const create = useChannels((s) => s.create);
  const select = useChannels((s) => s.select);
  const update = useChannels((s) => s.update);
  const editing = useChannels((s) => s.channels.find((c) => c.id === s.editingId));
  const [name, setName] = useState(editing?.name ?? '');
  const [icon, setIcon] = useState<ChannelIconName>((editing?.icon as ChannelIconName) ?? 'checkbox');
  const [color, setColor] = useState<ChannelColor>((editing?.color as ChannelColor) ?? 'blue');
  const [purpose, setPurpose] = useState(editing?.purpose ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = useCallback(() => setDialogOpen(false), [setDialogOpen]);
  const canCreate = name.trim().length > 0 && !busy;

  const submit = async () => {
    if (!canCreate) return;
    setBusy(true); setError(null);
    try {
      if (editing) {
        const { channel } = await channelsApi.patch(editing.id, { name: name.trim(), icon, color, purpose: purpose.trim() });
        update(channel);
        close();
        return;
      }
      const channel = await create({ name: name.trim(), icon, color, purpose: purpose.trim() });
      select(channel.id);
      useStore.getState().set({ mobilePane: 'chat' });
      useConfigUI.getState().setView('channel');
      close();
    } catch {
      setError(editing ? "Couldn't save the channel." : "Couldn't create the channel.");
      setBusy(false);
    }
  };

  return (
    <Modal onClose={close} className="new-channel-modal" label={editing ? 'Edit channel' : 'New channel'}>
      <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <div className="modal__header">
          <div className="modal__title">{editing ? 'Edit channel' : 'New channel'}</div>
          <button type="button" className="modal__close" onClick={close} aria-label="Close"><Icon name="close" size={14} opacity={0.68} /></button>
        </div>
        <div className="new-channel-modal__body">
          {!editing && <p className="new-channel-modal__sub">A place to talk about one topic. Your main channel stays as it is.</p>}
          <ChannelIcon icon={icon} color={color} size={56} />
          <div className="new-channel-modal__hint">Choose an icon</div>
          <label className="new-channel-modal__label" htmlFor="new-channel-name">Name</label>
          <input
            id="new-channel-name"
            className="text-input new-channel-modal__name"
            placeholder="Name"
            value={name}
            maxLength={60}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
          <div className="channel-icon-grid" role="radiogroup" aria-label="Icon">
            {ICON_ROWS.map((row, i) => (
              <div key={i} className="channel-icon-grid__row">
                {row.map((n) => (
                  <button key={n} type="button" role="radio" aria-checked={icon === n} aria-label={n} className={`channel-icon-cell${icon === n ? ' is-selected' : ''}`} onClick={() => setIcon(n)}>
                    <ChannelIcon icon={n} color={color} size={24} bare />
                  </button>
                ))}
              </div>
            ))}
          </div>
          <label className="new-channel-modal__label" htmlFor="new-channel-purpose">Purpose (optional)</label>
          <textarea
            id="new-channel-purpose"
            className="text-input new-channel-modal__purpose"
            value={purpose}
            maxLength={280}
            onChange={(e) => setPurpose(e.target.value)}
          />
          <div className="new-channel-modal__label">Color</div>
          <div className="channel-swatches" role="radiogroup" aria-label="Color">
            {COLOR_ROWS.map((row, i) => (
              <div key={i} className="channel-swatches__row">
                {row.map((c) => (
                  <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c} className={`channel-swatch-cell${color === c ? ' is-selected' : ''}`} onClick={() => setColor(c)}>
                    <span className="channel-swatch" style={{ background: CHANNEL_COLORS[c] }} />
                  </button>
                ))}
              </div>
            ))}
          </div>
          {error && <div className="new-channel-modal__error" role="alert">{error}</div>}
        </div>
        <div className="modal__footer">
          <button type="button" className="btn btn--secondary btn--sm" onClick={close}>Cancel</button>
          <button type="submit" className="btn btn--primary btn--sm" disabled={!canCreate}>{busy ? (editing ? 'Saving…' : 'Creating…') : editing ? 'Save' : 'Create'}</button>
        </div>
      </form>
    </Modal>
  );
}