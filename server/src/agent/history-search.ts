import { db } from '../db.js';

export interface HistoryHit {
  ref: string;
  at: number | null;
  source: 'chat' | 'archive';
  generation: number;
  current: boolean;
  who: string;
  snippet: string;
}

export interface HistoryEntry {
  ref: string;
  at: number | null;
  who: string;
  text: string;
  hit: boolean;
}

export interface HistoryPage {
  ref: string;
  at: number | null;
  who: string;
  text: string;
  offset: number;
  nextOffset: number | null;
  total: number;
}

const CLIP = 1500;
const CLIP_MARKER = '…[cut, use read_history with around 0 for the full text]';
const TOTAL_CAP = 16000;
const PAGE = 8000;

export function ftsQuery(text: string, mode: 'and' | 'or'): string | null {
  const tokens = (text.match(/[\p{L}\p{N}]+/gu) ?? []).map((t) => t.toLowerCase()).slice(0, 12);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"*`).join(mode === 'or' ? ' OR ' : ' AND ');
}

function zoneOffsetMs(timeZone: string, instantMs: number): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts: Record<string, string> = {};
  for (const p of dtf.formatToParts(new Date(instantMs))) parts[p.type] = p.value;
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  const asUTC = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), hour, Number(parts.minute), Number(parts.second));
  return asUTC - instantMs;
}

function wallToInstant(timeZone: string, y: number, mo: number, d: number, h: number, mi: number, s: number): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  let inst = guess - zoneOffsetMs(timeZone, guess);
  inst = guess - zoneOffsetMs(timeZone, inst);
  return inst;
}

export function parseWhen(
  s: string | undefined,
  timeZone: string,
  opts?: { end?: boolean }
): number | undefined {
  if (s === undefined) return undefined;
  const trimmed = s.trim();
  if (trimmed === '') return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2})(?::(\d{2}))?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(trimmed);
  if (!m) throw new Error('Use a date like 2026-11-03 or 2026-11-03T14:00');
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hasTime = m[4] !== undefined;
  const offset = m[7];
  const bad = () => new Error('Use a date like 2026-11-03 or 2026-11-03T14:00');
  if (mo < 1 || mo > 12) throw bad();
  const dayCheck = new Date(Date.UTC(y, mo - 1, d));
  if (dayCheck.getUTCFullYear() !== y || dayCheck.getUTCMonth() !== mo - 1 || dayCheck.getUTCDate() !== d) throw bad();
  if (hasTime) {
    const h = Number(m[4]);
    const mi = Number(m[5]);
    const sec = m[6] !== undefined ? Number(m[6]) : 0;
    if (h > 23 || mi > 59 || sec > 59) throw bad();
  }
  if (offset !== undefined) {
    let off = offset;
    if (off !== 'Z') off = `${off.slice(0, 3)}${off.length === 5 ? ':' : ''}${off.slice(3)}`;
    let yy = m[1];
    let mm = m[2];
    let dd = m[3];
    if (opts?.end && !hasTime) {
      const next = new Date(Date.UTC(y, mo - 1, d + 1));
      yy = String(next.getUTCFullYear()).padStart(4, '0');
      mm = String(next.getUTCMonth() + 1).padStart(2, '0');
      dd = String(next.getUTCDate()).padStart(2, '0');
    }
    const hh = m[4] ?? '00';
    const mi = m[5] ?? '00';
    const ss = m[6] ?? '00';
    const iso = `${yy}-${mm}-${dd}T${hh}:${mi}:${ss}${off}`;
    const t = Date.parse(iso);
    if (Number.isNaN(t)) throw bad();
    return t;
  }
  if (hasTime) {
    return wallToInstant(timeZone, y, mo, d, Number(m[4]), Number(m[5]), Number(m[6] ?? '0'));
  }
  if (opts?.end) {
    const next = new Date(Date.UTC(y, mo - 1, d + 1));
    return wallToInstant(timeZone, next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, 0);
  }
  return wallToInstant(timeZone, y, mo, d, 0, 0, 0);
}

function botGeneration(botId: string): number | undefined {
  const row = db.prepare('SELECT generation FROM bots WHERE id=?').get(botId) as { generation: number } | undefined;
  return row?.generation;
}

function chatWho(body: any): string {
  if (body.role === 'assistant') return 'you';
  if (body.from) return `${body.from.kind} ${String(body.from.name ?? '')}`.trim();
  return 'user';
}

function archiveWho(kind: string, name: string): string {
  switch (kind) {
    case 'tool_call':
      return `tool ${name}`;
    case 'tool_result':
      return `tool ${name} result`;
    case 'summary':
      return 'summary';
    case 'assistant':
      return 'you';
    default:
      return 'user';
  }
}

interface ChatHit {
  ref: string;
  at: number;
  generation: number;
  who: string;
  snippet: string;
  rank: number;
}

interface ArchiveHit {
  ref: string;
  at: number | null;
  generation: number;
  who: string;
  snippet: string;
  rank: number;
}

function searchChat(botId: string, match: string | null, after: number | undefined, before: number | undefined, cap: number): ChatHit[] {
  const where: string[] = ['rows_fts.bot_id = ?'];
  const params: any[] = [botId];
  if (match) {
    where.unshift('rows_fts MATCH ?');
    params.unshift(match);
  }
  if (after !== undefined) {
    where.push('r.created_at >= ?');
    params.push(after);
  }
  if (before !== undefined) {
    where.push('r.created_at <= ?');
    params.push(before);
  }
  const select = match
    ? `bm25(rows_fts) AS rank, snippet(rows_fts, 0, '[', ']', '…', 24) AS snippet`
    : `0 AS rank, substr(coalesce(json_extract(r.body, '$.text'), ''), 1, 200) AS snippet`;
  const order = match ? 'rank' : 'r.created_at DESC';
  params.push(cap);
  const rows = db
    .prepare(
      `SELECT r.generation AS generation, r.seq AS seq, r.created_at AS created_at, r.body AS body, ${select}
       FROM rows_fts
       JOIN rows r ON r.bot_id = rows_fts.bot_id AND r.generation = rows_fts.generation AND r.seq = rows_fts.seq
       WHERE ${where.join(' AND ')}
       ORDER BY ${order}
       LIMIT ?`
    )
    .all(...params) as any[];
  return rows.map((r) => ({
    ref: `c:${r.generation}:${r.seq}`,
    at: r.created_at,
    generation: r.generation,
    who: chatWho(JSON.parse(r.body)),
    snippet: r.snippet,
    rank: r.rank,
  }));
}

function searchArchive(botId: string, match: string | null, after: number | undefined, before: number | undefined, cap: number): ArchiveHit[] {
  const where: string[] = ['ha.bot_id = ?', "ha.kind IN ('tool_call','tool_result','summary')"];
  const params: any[] = [botId];
  if (match) {
    where.unshift('history_archive_fts MATCH ?');
    params.unshift(match);
  }
  if (after !== undefined) {
    where.push('ha.at IS NOT NULL AND ha.at >= ?');
    params.push(after);
  }
  if (before !== undefined) {
    where.push('ha.at IS NOT NULL AND ha.at <= ?');
    params.push(before);
  }
  const select = match
    ? `bm25(history_archive_fts) AS rank, snippet(history_archive_fts, 0, '[', ']', '…', 24) AS snippet`
    : `0 AS rank, substr(ha.text, 1, 200) AS snippet`;
  const order = match ? 'rank' : 'ha.at DESC';
  params.push(cap);
  const rows = db
    .prepare(
      `SELECT ha.id AS id, ha.generation AS generation, ha.kind AS kind, ha.name AS name, ha.at AS at, ${select}
       FROM history_archive_fts
       JOIN history_archive ha ON ha.id = history_archive_fts.rowid
       WHERE ${where.join(' AND ')}
       ORDER BY ${order}
       LIMIT ?`
    )
    .all(...params) as any[];
  return rows.map((r) => ({
    ref: `a:${r.id}`,
    at: r.at,
    generation: r.generation,
    who: archiveWho(r.kind, r.name),
    snippet: r.snippet,
    rank: r.rank,
  }));
}

export function searchHistory(
  botId: string,
  opts: { query?: string; after?: number; before?: number; limit?: number }
): HistoryHit[] {
  let limit = opts.limit ?? 10;
  if (!Number.isFinite(limit)) limit = 10;
  else {
    limit = Math.floor(limit);
    if (limit > 30) limit = 30;
    if (limit < 1) limit = 1;
  }
  const gen = botGeneration(botId);
  const current = (g: number) => gen !== undefined && g === gen;

  const andQ = ftsQuery(opts.query ?? '', 'and');
  const hasTime = opts.after !== undefined || opts.before !== undefined;

  if (andQ === null) {
    if (!hasTime) throw new Error('Give words to search for, or a time range.');
    const chat = searchChat(botId, null, opts.after, opts.before, limit);
    const archive = searchArchive(botId, null, opts.after, opts.before, limit);
    const merged: HistoryHit[] = [
      ...chat.map((c) => ({ ref: c.ref, at: c.at, source: 'chat' as const, generation: c.generation, current: current(c.generation), who: c.who, snippet: c.snippet })),
      ...archive.map((a) => ({ ref: a.ref, at: a.at, source: 'archive' as const, generation: a.generation, current: current(a.generation), who: a.who, snippet: a.snippet })),
    ];
    merged.sort((x, y) => (y.at ?? 0) - (x.at ?? 0));
    return merged.slice(0, limit);
  }

  let chat = searchChat(botId, andQ, opts.after, opts.before, limit);
  let archive = searchArchive(botId, andQ, opts.after, opts.before, limit);
  if (chat.length === 0 && archive.length === 0) {
    const orQ = ftsQuery(opts.query ?? '', 'or');
    if (orQ) {
      chat = searchChat(botId, orQ, opts.after, opts.before, limit);
      archive = searchArchive(botId, orQ, opts.after, opts.before, limit);
    }
  }

  const hits: HistoryHit[] = [];
  const n = Math.max(chat.length, archive.length);
  for (let i = 0; i < n; i++) {
    if (i < chat.length) {
      const c = chat[i];
      hits.push({ ref: c.ref, at: c.at, source: 'chat', generation: c.generation, current: current(c.generation), who: c.who, snippet: c.snippet });
    }
    if (i < archive.length) {
      const a = archive[i];
      hits.push({ ref: a.ref, at: a.at, source: 'archive', generation: a.generation, current: current(a.generation), who: a.who, snippet: a.snippet });
    }
  }
  return hits.slice(0, limit);
}

function clipText(text: string): string {
  if (text.length <= CLIP) return text;
  return text.slice(0, CLIP) + CLIP_MARKER;
}

function toolCallText(body: any): string {
  if (body.origin === 'self') return String(body.name ?? '');
  const label = String(body.label ?? body.name ?? '');
  const summary = String(body.summary ?? '').trim();
  const args = body.args !== undefined ? JSON.stringify(body.args).slice(0, 300) : '';
  const head = label ? `${label}:` : '';
  return [head, summary, args].filter((p) => p !== '').join(' ').trim();
}

export function readHistory(botId: string, ref: string, around?: number): HistoryEntry[] | null {
  let a = around ?? 5;
  if (!Number.isFinite(a)) a = 5;
  else {
    a = Math.floor(a);
    if (a < 1) a = 1;
    if (a > 20) a = 20;
  }

  if (ref.startsWith('c:')) {
    const parts = ref.slice(2).split(':');
    if (parts.length !== 2) return null;
    const gen = Number(parts[0]);
    const seq = Number(parts[1]);
    if (!Number.isInteger(gen) || !Number.isInteger(seq)) return null;
    const anchor = db
      .prepare("SELECT generation, seq FROM rows WHERE bot_id=? AND generation=? AND seq=? AND kind IN ('message','tool-call')")
      .get(botId, gen, seq) as { generation: number; seq: number } | undefined;
    if (!anchor) return null;
    const rows = db
      .prepare(
        "SELECT generation, seq, kind, body, created_at FROM rows WHERE bot_id=? AND generation=? AND seq>=? AND seq<=? AND kind IN ('message','tool-call') ORDER BY seq"
      )
      .all(botId, gen, seq - a, seq + a) as any[];
    const entries: (HistoryEntry & { _d: number })[] = rows.map((r) => {
      const body = JSON.parse(r.body);
      const text = r.kind === 'tool-call' ? toolCallText(body) : String(body.text ?? '');
      return {
        ref: `c:${r.generation}:${r.seq}`,
        at: r.created_at,
        who: r.kind === 'tool-call' ? `tool ${body.name ?? ''}` : chatWho(body),
        text: clipText(text),
        hit: r.seq === seq,
        _d: Math.abs(r.seq - seq),
      };
    });
    return capEntries(entries);
  }

  if (ref.startsWith('a:')) {
    const id = Number(ref.slice(2));
    if (!Number.isInteger(id)) return null;
    const anchor = db
      .prepare('SELECT id, bot_id, generation, ord FROM history_archive WHERE id=? AND bot_id=?')
      .get(id, botId) as { id: number; bot_id: string; generation: number; ord: number } | undefined;
    if (!anchor) return null;
    const rows = db
      .prepare('SELECT id, generation, ord, kind, name, text, at FROM history_archive WHERE bot_id=? AND generation=? AND ord>=? AND ord<=? ORDER BY ord')
      .all(botId, anchor.generation, anchor.ord - a, anchor.ord + a) as any[];
    const entries: (HistoryEntry & { _d: number })[] = rows.map((r) => ({
      ref: `a:${r.id}`,
      at: r.at,
      who: archiveWho(r.kind, r.name),
      text: clipText(String(r.text ?? '')),
      hit: r.id === id,
      _d: Math.abs(r.ord - anchor.ord),
    }));
    return capEntries(entries);
  }

  return null;
}

function capEntries(entries: (HistoryEntry & { _d: number })[]): HistoryEntry[] {
  const byDist = [...entries].sort((x, y) => x._d - y._d);
  const keepIds = new Set<HistoryEntry>();
  let total = 0;
  for (const e of byDist) {
    if (keepIds.size === 0 || total + e.text.length <= TOTAL_CAP) {
      total += e.text.length;
      keepIds.add(e);
    }
  }
  return entries.filter((e) => keepIds.has(e)).map(({ _d, ...rest }) => rest);
}

export function readHistoryEntry(botId: string, ref: string, offset?: number): HistoryPage | null {
  let off = offset ?? 0;
  if (!Number.isFinite(off)) off = 0;
  else off = Math.max(0, Math.floor(off));
  if (ref.startsWith('c:')) {
    const parts = ref.slice(2).split(':');
    if (parts.length !== 2) return null;
    const gen = Number(parts[0]);
    const seq = Number(parts[1]);
    if (!Number.isInteger(gen) || !Number.isInteger(seq)) return null;
    const r = db
      .prepare("SELECT generation, seq, kind, body, created_at FROM rows WHERE bot_id=? AND generation=? AND seq=? AND kind IN ('message','tool-call')")
      .get(botId, gen, seq) as any;
    if (!r) return null;
    const body = JSON.parse(r.body);
    const full = r.kind === 'tool-call' ? toolCallText(body) : String(body.text ?? '');
    const who = r.kind === 'tool-call' ? `tool ${body.name ?? ''}` : chatWho(body);
    return page(`c:${r.generation}:${r.seq}`, r.created_at, who, full, off);
  }
  if (ref.startsWith('a:')) {
    const id = Number(ref.slice(2));
    if (!Number.isInteger(id)) return null;
    const r = db.prepare('SELECT id, kind, name, text, at FROM history_archive WHERE id=? AND bot_id=?').get(id, botId) as any;
    if (!r) return null;
    return page(`a:${r.id}`, r.at, archiveWho(r.kind, r.name), String(r.text ?? ''), off);
  }
  return null;
}

function page(ref: string, at: number | null, who: string, full: string, offset: number): HistoryPage {
  const total = full.length;
  const text = full.slice(offset, offset + PAGE);
  const nextOffset = offset + PAGE < total ? offset + PAGE : null;
  return { ref, at, who, text, offset, nextOffset, total };
}
