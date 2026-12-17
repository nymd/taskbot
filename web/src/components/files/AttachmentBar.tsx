import { useRef, useState } from 'react';
import type { Chip } from './attachments';
import { useAttachments } from './attachments';
import { EarlierPicker } from './EarlierPicker';
import { Icon } from '../Icon';
import './files.css';

/** The short state line of a chip: what the server is doing with it, or what it reads like. */
function chipState(chip: Chip): string {
  if (chip.error) return chip.error;
  switch (chip.status) {
    case 'uploading': return 'Uploading…';
    case 'processing': return 'Reading…';
    case 'unreadable': return chip.note || 'Could not be read';
    default: return chip.summary || (chip.type === 'document' ? 'Document' : '');
  }
}

/** Draft attachments of one composer: chips, an attach button and the earlier-results picker.
 *  Mount it keyed by target (`<AttachmentBar key={target} …/>`) so local state such as the open
 *  picker resets when the composer switches to another bot or task. */
export function AttachmentBar({ target }: { target: string }) {
  const chips = useAttachments((s) => s.byTarget[target]);
  const errorLine = useAttachments((s) => s.errorLine[target]);
  const addUploads = useAttachments((s) => s.addUploads);
  const removeChip = useAttachments((s) => s.removeChip);
  const clearErrorLine = useAttachments((s) => s.clearErrorLine);
  const inputRef = useRef<HTMLInputElement>(null);
  const [picker, setPicker] = useState(false);

  return (
    <div className="attachments">
      {(chips?.length ?? 0) > 0 && (
        <ul className="attachments__chips">
          {chips!.map((chip) => (
            <li key={chip.key} className={`attachment-chip${chip.error ? ' is-error' : ''}`}>
              <Icon name="file" size={12} opacity={0.66} />
              <span className="attachment-chip__name" title={chip.name}>{chip.name}</span>
              <span className="attachment-chip__state">{chipState(chip)}</span>
              <button
                type="button"
                className="attachment-chip__remove"
                aria-label={`Remove ${chip.name}`}
                title={chip.sending ? 'Sending…' : 'Remove'}
                disabled={chip.sending}
                onClick={() => removeChip(target, chip.key)}
              >
                <Icon name="close" size={10} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {errorLine && (
        <div className="attachments__error" role="alert">
          <span>{errorLine}</span>
          <button type="button" className="link-btn link-btn--small" onClick={() => clearErrorLine(target)}>Dismiss</button>
        </div>
      )}
      <div className="attachments__actions">
        <button
          type="button"
          className="attachments__attach"
          aria-label="Attach files"
          title="Attach files"
          onClick={() => inputRef.current?.click()}
        >
          <Icon name="paperclip" opacity={0.56} />
        </button>
        <button type="button" className="attachments__earlier" aria-expanded={picker} onClick={() => setPicker((p) => !p)}>
          Earlier results
        </button>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept="image/*,.pdf,.docx,.xlsx,.csv,.txt,.md"
          className="attachments__input"
          tabIndex={-1}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (files.length) addUploads(target, files);
            // Reset so picking the same file again still fires a change.
            e.target.value = '';
          }}
        />
        {picker && <EarlierPicker target={target} onClose={() => setPicker(false)} />}
      </div>
    </div>
  );
}