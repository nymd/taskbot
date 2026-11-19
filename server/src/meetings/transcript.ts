import type { MeetingAttendee, MeetingNotes, MeetingSegment } from '../types.js';
import { responseLabel } from './llm.js';

/** Pure transcript helpers: merging, voiceprint matching, display names, rendering. */

function words(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (w) out.add(w);
  }
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

function overlap(a: MeetingSegment, b: MeetingSegment): number {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

export function mergeSegments(segments: MeetingSegment[]): MeetingSegment[] {
  const kept = segments.filter((s) => s.text.trim() !== '');
  const sorted = [...kept].sort((a, b) => a.start - b.start);
  const remotes = sorted.filter((s) => s.stream === 'remote');
  return sorted.filter((s) => {
    if (s.stream !== 'mic') return true;
    const duration = s.end - s.start;
    const minOverlap = duration > 0 ? 0.5 * duration : 0;
    const micWords = words(s.text);
    return !remotes.some((r) => {
      const ov = overlap(s, r);
      if (duration > 0 ? ov < minOverlap : ov <= 0) return false;
      return jaccard(micWords, words(r.text)) >= 0.6;
    });
  });
}

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function matchVoiceprints(
  speakers: Record<string, { embedding: number[] }>,
  prints: { name: string; embedding: number[] }[],
  threshold: number,
): Record<string, { name: string; score: number }> {
  const names: Record<string, number[][]> = {};
  for (const p of prints) {
    (names[p.name] ??= []).push(p.embedding);
  }
  const candidates: { label: string; name: string; score: number }[] = [];
  for (const label of Object.keys(speakers)) {
    for (const name of Object.keys(names)) {
      let best = 0;
      for (const emb of names[name]) {
        const score = cosine(speakers[label].embedding, emb);
        if (score > best) best = score;
      }
      if (best >= threshold) candidates.push({ label, name, score: best });
    }
  }
  candidates.sort((x, y) => y.score - x.score || x.label.localeCompare(y.label) || x.name.localeCompare(y.name));
  const usedLabels = new Set<string>();
  const usedNames = new Set<string>();
  const result: Record<string, { name: string; score: number }> = {};
  for (const c of candidates) {
    if (usedLabels.has(c.label) || usedNames.has(c.name)) continue;
    usedLabels.add(c.label);
    usedNames.add(c.name);
    result[c.label] = { name: c.name, score: c.score };
  }
  return result;
}

export function displayName(label: string, speakers: Record<string, { name: string | null }>, userName: string): string {
  if (label === 'me') return userName;
  const name = speakers[label]?.name;
  if (name) return name;
  const m = /^S(\d+)$/.exec(label);
  if (m) return `Speaker ${m[1]}`;
  return label;
}

export function formatTime(start: number): string {
  const total = Math.floor(start);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

const SPEAKER_PLACEHOLDER = /\bSpeaker (\d+)\b(?!\d)/g;

/** The notes as written, with every "Speaker <n>" that has since been named replaced by that name. */
export function withSpeakerNames(
  notes: MeetingNotes,
  speakers: Record<string, { name: string | null }>,
  userName: string, // only the "Speaker <n>" placeholders are replaced, never the user's own name
): MeetingNotes {
  const named = (n: string): string | null => {
    const name = speakers[`S${n}`]?.name;
    return name && name.trim() ? name.trim() : null;
  };
  const say = (text: string): string =>
    String(text ?? '').replace(SPEAKER_PLACEHOLDER, (whole, n: string) => named(n) ?? whole);
  return {
    ...notes,
    headline: notes.headline === undefined ? undefined : say(notes.headline),
    summary: say(notes.summary),
    decisions: (notes.decisions ?? []).map(say),
    facts: (notes.facts ?? []).map(say),
    actionItems: (notes.actionItems ?? []).map((a) => ({ ...a, owner: say(a.owner), task: say(a.task) })),
    mentions: notes.mentions === undefined ? undefined : notes.mentions.map((mt) => ({ ...mt, said: say(mt.said) })),
  };
}

export function transcriptText(segments: MeetingSegment[], speakers: Record<string, { name: string | null }>, userName: string): string {
  const lines: string[] = [];
  let i = 0;
  while (i < segments.length) {
    let j = i;
    while (j + 1 < segments.length && segments[j + 1].speaker === segments[i].speaker) j++;
    const run = segments.slice(i, j + 1);
    const name = displayName(run[0].speaker, speakers, userName);
    lines.push(`[${formatTime(run[0].start)}] ${name}: ${run.map((s) => s.text.trim()).join(' ')}`);
    i = j + 1;
  }
  return lines.join('\n');
}

export function notesMarkdown(m: {
  title: string;
  startedAt: number;
  endedAt: number;
  app: string;
  attendees: MeetingAttendee[];
  notes: MeetingNotes;
  transcript: string;
  timeZone: string;
}): string {
  const start = new Date(m.startedAt);
  const end = new Date(m.endedAt);
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: m.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(start);
  const time = (d: Date) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: m.timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(d);
  const headline = (m.notes.headline ?? '').trim();
  const h1 = headline || m.title;
  const blocks: string[] = [];
  blocks.push(`# ${h1}`);
  let meta = `${date} · ${time(start)}–${time(end)}`;
  if (headline && m.title.trim() && m.title.trim() !== headline) meta += ` · ${m.title}`;
  if (m.app) meta += ` · ${m.app}`;
  blocks.push(meta);
  if (m.attendees.length > 0) {
    const groupRank = (a: MeetingAttendee): number => {
      if (a.response === 'accepted') return 0;
      if (a.response === 'tentative') return 1;
      if (a.response === 'needsAction' || a.response === null) return 2;
      if (a.response === undefined) return 3;
      return 4;
    };
    const sorted = [...m.attendees].sort((a, b) => groupRank(a) - groupRank(b));
    blocks.push(
      `## Attendees\n${sorted
        .map((a) => {
          let line = a.name ? `- ${a.name} <${a.email}>` : `- ${a.email}`;
          const rl = responseLabel(a.response);
          if (rl) line += ` (${rl})`;
          if (a.organizer) line += ' (organizer)';
          return line;
        })
        .join('\n')}`,
    );
  }
  blocks.push(`## Summary\n${m.notes.summary}`);
  const mentions = m.notes.mentions ?? [];
  if (mentions.length > 0) {
    const fold = (s: string) => s.replace(/\s+/g, ' ').trim();
    const escName = (n: string) => n.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
    const escUrl = (u: string) => u.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/ /g, '%20');
    blocks.push(
      `## Tools and sites mentioned\n${mentions
        .map((mt) =>
          mt.url ? `- [${escName(fold(mt.name))}](${escUrl(fold(mt.url))}) – ${fold(mt.said)}` : `- **${escName(fold(mt.name))}** – ${fold(mt.said)}`,
        )
        .join('\n')}`,
    );
  }
  if (m.notes.decisions.length > 0) {
    blocks.push(`## Decisions\n${m.notes.decisions.map((d) => `- ${d}`).join('\n')}`);
  }
  if (m.notes.actionItems.length > 0) {
    blocks.push(
      `## Action items\n${m.notes.actionItems
        .map((a) => `- **${a.owner}**: ${a.task}${a.due ? ` (due ${a.due})` : ''}`)
        .join('\n')}`,
    );
  }
  if (m.notes.facts.length > 0) {
    blocks.push(`## Facts\n${m.notes.facts.map((f) => `- ${f}`).join('\n')}`);
  }
  blocks.push(`## Transcript\n${m.transcript.split('\n').map((l) => `${l}  `).join('\n')}`);
  return blocks.join('\n\n') + '\n';
}
