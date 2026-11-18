import { db, now } from '../db.js';

export type ArchiveKind = 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'summary';

export const SUMMARY_PREFIX = '[Automatic summary of the earlier conversation';

/** Render message content (string, or an array of text/image parts) to plain text. Images become `[screenshot]`. */
function contentText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c: any) => (c?.type === 'input_image' ? '[screenshot]' : c?.text ?? ''))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

export function renderArchiveItem(
  item: any
): { kind: ArchiveKind; name: string; callId: string | null; text: string } | null {
  if (!item || typeof item !== 'object') return null;
  const type = item.type;
  const role = item.role;
  if (type === 'reasoning' || type === 'compaction') return null;
  if (type === 'function_call') {
    const args = typeof item.arguments === 'string' ? item.arguments : '';
    return {
      kind: 'tool_call',
      name: String(item.name ?? ''),
      callId: item.call_id != null ? String(item.call_id) : null,
      text: `(${args})`,
    };
  }
  if (type === 'function_call_output') {
    const text = contentText(item.output);
    if (!text) return null;
    return {
      kind: 'tool_result',
      name: '',
      callId: item.call_id != null ? String(item.call_id) : null,
      text,
    };
  }
  if (role === 'user') {
    const text = contentText(item.content);
    if (!text) return null;
    const kind: ArchiveKind = text.startsWith(SUMMARY_PREFIX) ? 'summary' : 'user';
    return { kind, name: '', callId: null, text };
  }
  if (role === 'assistant' || type === 'message') {
    const text = contentText(item.content);
    if (!text) return null;
    return { kind: 'assistant', name: '', callId: null, text };
  }
  return null;
}

export function archiveItems(
  botId: string,
  generation: number,
  items: { item: any; createdAt: number | null }[]
): number {
  // Batch call_id -> name from the function_call items in this batch.
  const batchNames = new Map<string, string>();
  for (const { item } of items) {
    if (item?.type === 'function_call' && item.call_id != null) batchNames.set(String(item.call_id), String(item.name ?? ''));
  }

  // One query: all tool-call rows of this bot+generation -> callId -> { name, created_at }.
  const rowMap = new Map<string, { name: string; created_at: number | null }>();
  const rows = db.prepare("SELECT body, created_at FROM rows WHERE bot_id=? AND generation=? AND kind='tool-call'").all(botId, generation) as any[];
  for (const r of rows) {
    let body: any;
    try {
      body = JSON.parse(r.body);
    } catch {
      continue;
    }
    const cid = body?.callId != null ? String(body.callId) : null;
    if (cid) rowMap.set(cid, { name: String(body?.name ?? ''), created_at: r.created_at ?? null });
  }

  // Render each item, drop nulls.
  type Rendered = { kind: ArchiveKind; name: string; callId: string | null; text: string; createdAt: number | null };
  const rendered: Rendered[] = [];
  for (const { item, createdAt } of items) {
    const r = renderArchiveItem(item);
    if (r) rendered.push({ ...r, createdAt });
  }

  // Drop summary entries whose exact text is already archived for this bot+generation (or earlier in this batch).
  const seenSummaries = new Set<string>();
  for (const e of db.prepare("SELECT text FROM history_archive WHERE bot_id=? AND generation=? AND kind='summary'").all(botId, generation) as any[]) {
    seenSummaries.add(e.text);
  }
  const kept: Rendered[] = [];
  for (const r of rendered) {
    if (r.kind === 'summary') {
      if (seenSummaries.has(r.text)) continue;
      seenSummaries.add(r.text);
    }
    kept.push(r);
  }

  // Fill tool_result names: batch calls first, then the tool-call rows map.
  for (const r of kept) {
    if (r.kind === 'tool_result' && !r.name && r.callId) {
      r.name = batchNames.get(r.callId) ?? rowMap.get(r.callId)?.name ?? '';
    }
  }

  // `at`: own createdAt, else the tool-call row time for its callId, then forward-fill, then back-fill.
  const ats: (number | null)[] = kept.map((r) => {
    if (r.createdAt != null) return r.createdAt;
    if (r.callId && rowMap.has(r.callId)) return rowMap.get(r.callId)!.created_at;
    return null;
  });
  for (let i = 1; i < ats.length; i++) if (ats[i] == null) ats[i] = ats[i - 1];
  let next: number | null = null;
  for (let i = ats.length - 1; i >= 0; i--) {
    if (ats[i] != null) next = ats[i];
    else ats[i] = next;
  }

  // `ord` continues from the bot+generation max, in batch order.
  const maxOrd = (db.prepare('SELECT COALESCE(MAX(ord), -1) AS m FROM history_archive WHERE bot_id=? AND generation=?').get(botId, generation) as any).m;
  let ord = maxOrd + 1;
  const archivedAt = now();
  const ins = db.prepare('INSERT INTO history_archive(bot_id,generation,ord,kind,name,call_id,text,at,archived_at) VALUES (?,?,?,?,?,?,?,?,?)');
  for (let i = 0; i < kept.length; i++) {
    const r = kept[i];
    ins.run(botId, generation, ord++, r.kind, r.name, r.callId, r.text, ats[i], archivedAt);
  }
  return kept.length;
}
