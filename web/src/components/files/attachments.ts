import { create } from 'zustand';
import type { CollectionItem, FileInfo } from '@shared/types';
import { ApiError, filesApi } from '../../lib/api';

/** At most this many attachments in one message (the server agrees). */
export const MAX_ATTACHMENTS = 10;
/** How often an uploaded file is checked while the server reads it. */
const POLL_MS = 1500;
/** After this many failed polls in a row the chip errors out. */
const POLL_MAX_FAILS = 3;

export type ChipStatus = 'uploading' | 'processing' | 'ready' | 'partial' | 'unreadable' | 'error';

/** One attachment waiting in a composer. `key` is local; `serverId` is null until the server knows it. */
export interface Chip {
  key: string;
  name: string;
  source: 'upload' | 'earlier';
  type: 'file' | 'document';
  serverId: string | null;
  status: ChipStatus;
  summary: string | null;
  /** Note of the first skipped part, kept for `unreadable` files. */
  note: string | null;
  error: string | null;
  /** True while a message carrying this chip is in flight: the chip cannot be removed then. */
  sending: boolean;
  /** True once a send consumed it or may have: removing the chip must not DELETE the file then. */
  sent: boolean;
}

interface AttachmentsState {
  byTarget: Record<string, Chip[]>;
  /** Per-target error line shown above the chips (cap, duplicates). */
  errorLine: Record<string, string | null>;
  addUploads(target: string, files: File[]): void;
  addEarlier(target: string, items: CollectionItem[]): void;
  removeChip(target: string, key: string): void;
  markSending(target: string, keys: string[], sending: boolean): void;
  /** A send failed without an ApiError: the server may have taken the files, so a later remove does not DELETE. */
  markSent(target: string, keys: string[]): void;
  /** Drop the chips a send succeeded with, without deleting their files. */
  dropSent(target: string, keys: string[]): void;
  clearErrorLine(target: string): void;
}

type SetState = (fn: (s: AttachmentsState) => Partial<AttachmentsState>) => void;

let seq = 0;
const nextKey = () => `a${++seq}`;

const chipsOf = (s: AttachmentsState, target: string): Chip[] => s.byTarget[target] ?? [];

const hasChip = (target: string, key: string): boolean =>
  (useAttachments.getState().byTarget[target] ?? []).some((c) => c.key === key);

const patchChip = (set: SetState, target: string, key: string, patch: Partial<Chip>) =>
  set((s) => ({ byTarget: { ...s.byTarget, [target]: (s.byTarget[target] ?? []).map((c) => (c.key === key ? { ...c, ...patch } : c)) } }));

const setErrorLine = (set: SetState, target: string, msg: string | null) =>
  set((s) => ({ errorLine: { ...s.errorLine, [target]: msg } }));

const noteOf = (info: FileInfo): string | null => info.parts.find((p) => p.status === 'skipped')?.note || null;

const toChipStatus = (status: string): ChipStatus =>
  status === 'processing' || status === 'ready' || status === 'partial' || status === 'unreadable' ? status : 'ready';

const errorMessage = (e: unknown): string => (e instanceof Error && e.message) || 'Upload failed';

/** Polls GET /api/files/:id about every 1.5 s while the server reads the file. Stops when the chip
 *  is removed or the request fails for good; a 404 turns the chip into an error. */
async function pollFile(set: SetState, target: string, key: string, id: string) {
  let fails = 0;
  while (fails < POLL_MAX_FAILS) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    if (!hasChip(target, key)) return;
    try {
      const { file } = await filesApi.get(id);
      if (!hasChip(target, key)) return;
      patchChip(set, target, key, { status: toChipStatus(file.status), summary: file.summary || null, note: noteOf(file), error: null });
      if (file.status !== 'processing') return;
      fails = 0;
    } catch (e) {
      if (!hasChip(target, key)) return;
      if (e instanceof ApiError && e.status === 404) {
        patchChip(set, target, key, { status: 'error', error: 'Could not be read' });
        return;
      }
      fails += 1;
      if (fails >= POLL_MAX_FAILS) patchChip(set, target, key, { status: 'error', error: errorMessage(e) });
    }
  }
}

/** POSTs one file, then starts polling while it is `processing`. A chip removed mid-upload has its
 *  file deleted once the POST returns. */
async function startUpload(set: SetState, target: string, key: string, file: File) {
  let info: FileInfo;
  try {
    info = await filesApi.upload(file);
  } catch (e) {
    if (hasChip(target, key)) patchChip(set, target, key, { status: 'error', error: errorMessage(e) });
    return;
  }
  if (!hasChip(target, key)) { void filesApi.remove(info.id).catch(() => {}); return; }
  patchChip(set, target, key, { serverId: info.id, status: toChipStatus(info.status), summary: info.summary || null, note: noteOf(info) });
  if (info.status === 'processing') void pollFile(set, target, key, info.id);
}

/** The send payload of a chip list: ids split the way the server wants them. */
export function sendIds(chips: Chip[]): { fileIds: string[]; documentIds: string[] } {
  return {
    fileIds: chips.filter((c) => c.type === 'file' && c.serverId).map((c) => c.serverId as string),
    documentIds: chips.filter((c) => c.type === 'document' && c.serverId).map((c) => c.serverId as string),
  };
}

/** True while any chip blocks a send: still uploading, still being read, errored, or being sent
 *  (the store-level `sending` flag survives a remount of the composer). */
export function chipsBlock(chips: Chip[]): boolean {
  return chips.some((c) => c.sending || c.status === 'uploading' || c.status === 'processing' || !!c.error);
}

/** True when a send failed in a way that leaves the server's state unknown (network failure,
 *  5xx): the request may have reached it, so its files must never be deleted afterwards. */
export function isUnknownFailure(e: unknown): boolean {
  if (!(e instanceof ApiError)) return true;
  return e.status >= 500;
}

export const useAttachments = create<AttachmentsState>((set, get) => ({
  byTarget: {},
  errorLine: {},

  addUploads: (target, files) => {
    if (files.length === 0) return;
    const chips = chipsOf(get(), target);
    if (chips.length >= MAX_ATTACHMENTS) { setErrorLine(set, target, `At most ${MAX_ATTACHMENTS} attachments.`); return; }
    const room = MAX_ATTACHMENTS - chips.length;
    if (files.length > room) setErrorLine(set, target, `At most ${MAX_ATTACHMENTS} attachments — ${files.length - room} not added.`);
    for (const f of files.slice(0, room)) {
      const key = nextKey();
      set((s) => ({
        byTarget: {
          ...s.byTarget,
          [target]: [...chipsOf(s, target), { key, name: f.name || 'file', source: 'upload', type: 'file', serverId: null, status: 'uploading', summary: null, note: null, error: null, sending: false, sent: false }],
        },
      }));
      void startUpload(set, target, key, f);
    }
  },

  addEarlier: (target, items) => {
    const chips = chipsOf(get(), target);
    const existing = new Set(chips.map((c) => c.serverId));
    const fresh = items.filter((it) => !existing.has(it.id));
    const dup = items.length - fresh.length;
    const room = Math.max(0, MAX_ATTACHMENTS - chips.length);
    const accepted = fresh.slice(0, room);
    const overflow = fresh.length - accepted.length;
    const problems: string[] = [];
    if (dup > 0) problems.push(dup === 1 ? '1 already attached' : `${dup} already attached`);
    if (overflow > 0) problems.push(`at most ${MAX_ATTACHMENTS} attachments`);
    if (problems.length) setErrorLine(set, target, `${problems.join(' · ')}.`);
    if (accepted.length === 0) return;
    const added: Chip[] = accepted.map((it) => ({
      key: nextKey(),
      name: it.title || 'Untitled',
      source: 'earlier',
      type: it.type === 'document' ? 'document' : 'file',
      serverId: it.id,
      status: it.type === 'document' ? 'ready' : toChipStatus(it.status),
      summary: null,
      note: null,
      error: null,
      sending: false,
      sent: false,
    }));
    set((s) => ({ byTarget: { ...s.byTarget, [target]: [...chipsOf(s, target), ...added] } }));
    accepted.forEach((it, i) => {
      if (it.type !== 'document' && it.status === 'processing') void pollFile(set, target, added[i].key, it.id);
    });
  },

  removeChip: (target, key) => {
    const chip = chipsOf(get(), target).find((c) => c.key === key);
    if (!chip || chip.sending) return;
    set((s) => {
      const errorLine = { ...s.errorLine };
      if (errorLine[target]) errorLine[target] = null;
      return {
        byTarget: { ...s.byTarget, [target]: (s.byTarget[target] ?? []).filter((c) => c.key !== key) },
        errorLine,
      };
    });
    // Only an upload that was never sent is deleted now. An upload still in flight is deleted when
    // its POST returns (see startUpload); a chip a failed send may have consumed is left alone —
    // the server cleans unsent uploads itself.
    if (chip.source === 'upload' && !chip.sent && chip.serverId) void filesApi.remove(chip.serverId).catch(() => {});
  },

  markSending: (target, keys, sending) => set((s) => ({
    byTarget: { ...s.byTarget, [target]: (s.byTarget[target] ?? []).map((c) => (keys.includes(c.key) ? { ...c, sending } : c)) },
  })),

  markSent: (target, keys) => set((s) => ({
    byTarget: { ...s.byTarget, [target]: (s.byTarget[target] ?? []).map((c) => (keys.includes(c.key) ? { ...c, sending: false, sent: true } : c)) },
  })),

  dropSent: (target, keys) => set((s) => {
    const chips = (s.byTarget[target] ?? []).filter((c) => !keys.includes(c.key));
    const errorLine = { ...s.errorLine };
    if (errorLine[target]) errorLine[target] = null;
    return { byTarget: { ...s.byTarget, [target]: chips }, errorLine };
  }),

  clearErrorLine: (target) => setErrorLine(set, target, null),
}));