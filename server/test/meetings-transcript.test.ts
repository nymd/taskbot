import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeSegments,
  cosine,
  matchVoiceprints,
  displayName,
  transcriptText,
  withSpeakerNames,
  notesMarkdown,
} from '../src/meetings/transcript.js';
import type { MeetingSegment, MeetingNotes } from '../src/types.js';

const seg = (stream: 'mic' | 'remote', speaker: string, start: number, end: number, text: string): MeetingSegment => ({
  stream,
  speaker,
  start,
  end,
  text,
});

test('mergeSegments drops an echoing mic segment', () => {
  const segments = [
    seg('mic', 'me', 10, 12, "I'll send the deck Friday"),
    seg('remote', 'S1', 10.2, 12.1, "I'll send the deck on Friday"),
  ];
  const merged = mergeSegments(segments);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].stream, 'remote');
});

test('mergeSegments keeps a mic segment whose remote echo does not match', () => {
  const segments = [
    seg('mic', 'me', 10, 12, "I'll send the deck Friday"),
    seg('remote', 'S1', 10.2, 12.1, 'Sounds good'),
  ];
  const merged = mergeSegments(segments);
  assert.equal(merged.length, 2);
});

test('mergeSegments keeps a mic segment overlapping a matching remote for under half its duration', () => {
  const segments = [
    seg('mic', 'me', 10, 12, "I'll send the deck Friday"),
    seg('remote', 'S1', 11.5, 13.5, "I'll send the deck Friday"),
  ];
  const merged = mergeSegments(segments);
  assert.equal(merged.length, 2);
});

test('mergeSegments sorts, drops empty text, and does not mutate input', () => {
  const segments = [
    seg('remote', 'S1', 20, 21, 'later'),
    seg('mic', 'me', 5, 6, '   '),
    seg('mic', 'me', 10, 11, 'first'),
  ];
  const copy = JSON.parse(JSON.stringify(segments));
  const merged = mergeSegments(segments);
  assert.deepEqual(segments, copy);
  assert.equal(merged.length, 2);
  assert.deepEqual(
    merged.map((s) => [s.start, s.text]),
    [
      [10, 'first'],
      [20, 'later'],
    ],
  );
});

test('cosine basics', () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.equal(cosine([1], [1, 2]), 0);
  assert.equal(cosine([0, 0], [1, 1]), 0);
});

// Perpendicular offset by angle a (cosine 1 - a^2/2 to second order).
const rotated = (a: number) => [Math.cos(a), Math.sin(a)];

test('matchVoiceprints assigns greedily', () => {
  const ana = [1, 0];
  const bo = [0, 1];
  const s1 = rotated(0.45); // cos = 0.9004
  const s2 = rotated(0.55); // cos = 0.8525
  const result = matchVoiceprints({ S1: { embedding: s1 }, S2: { embedding: s2 } }, [{ name: 'Ana', embedding: ana }, { name: 'Bo', embedding: bo }], 0.8);
  assert.equal(result.S1.name, 'Ana');
  assert.ok(Math.abs(result.S1.score - 0.9) < 0.005, `S1 score ${result.S1.score}`);
  assert.ok(!('S2' in result), 'S2 must not be assigned (Ana taken, Bo below threshold)');
});

test('matchVoiceprints uses the best of multiple prints and applies threshold', () => {
  const s1 = rotated(0.4); // cos = 0.9211
  let r = matchVoiceprints({ S1: { embedding: s1 } }, [
    { name: 'Bo', embedding: [1, 0.2] }, // cos = 0.9806
    { name: 'Bo', embedding: [1, 0.5] }, // cos = 0.8944
  ], 0.8);
  assert.ok(r.S1, 'S1 should match Bo');
  assert.ok(r.S1.score >= 0.98, `best-print score ${r.S1.score}`);

  const off = rotated(0.82); // cos = 0.682
  r = matchVoiceprints({ S1: { embedding: off } }, [{ name: 'Ana', embedding: [1, 0] }], 0.7);
  assert.deepEqual(r, {}, '0.68 must be excluded by a 0.7 threshold');
});

test('transcriptText merges runs, resolves names, and formats timestamps', () => {
  const segments = [
    seg('mic', 'me', 10, 12, 'hi'),
    seg('mic', 'me', 12, 13, 'there'),
    seg('remote', 'S3', 65, 66, 'hello'),
    seg('remote', 'Ana', 3725, 3726, 'bye'),
  ];
  const speakers = { Ana: { name: 'Ana' } as any, S3: { name: null } as any };
  const text = transcriptText(mergeSegments(segments), speakers as any, 'Riley');
  assert.equal(text, '[0:10] Riley: hi there\n[1:05] Speaker 3: hello\n[1:02:05] Ana: bye');
});

test('displayName', () => {
  const speakers = { S1: { name: 'Ana' }, S2: { name: '' }, S3: { name: null }, X9: { name: null } };
  assert.equal(displayName('me', speakers, 'Riley'), 'Riley');
  assert.equal(displayName('S1', speakers, 'Riley'), 'Ana');
  assert.equal(displayName('S2', speakers, 'Riley'), 'Speaker 2');
  assert.equal(displayName('X9', speakers, 'Riley'), 'X9');
});

test('withSpeakerNames replaces every Speaker <n> whose label got a name', () => {
  const notes: MeetingNotes = {
    title: 'Weekly sync',
    headline: 'Speaker 2 joins late',
    summary: 'Speaker 2 and Speaker 12 discussed the deck.',
    decisions: ['Speaker 2 owns the deck.', 'Speaker 1 stays out.'],
    facts: ['Speaker 12 is on leave.'],
    actionItems: [{ owner: 'Speaker 2', task: 'Mail it to Speaker 12', due: 'Friday', mine: false, evidence: 'Speaker 2 will mail it' }],
    mentions: [{ name: 'Linear', url: null, said: 'Speaker 2 tracks bugs there.', query: 'Linear' }],
  };
  const out = withSpeakerNames(notes, { S2: { name: 'Bart' }, S1: { name: null } }, 'Riley');
  assert.equal(out.headline, 'Bart joins late');
  assert.equal(out.summary, 'Bart and Speaker 12 discussed the deck.');
  assert.deepEqual(out.decisions, ['Bart owns the deck.', 'Speaker 1 stays out.']);
  assert.deepEqual(out.facts, ['Speaker 12 is on leave.']);
  assert.deepEqual(out.actionItems, [{ owner: 'Bart', task: 'Mail it to Speaker 12', due: 'Friday', mine: false, evidence: 'Speaker 2 will mail it' }]);
  assert.deepEqual(out.mentions, [{ name: 'Linear', url: null, said: 'Bart tracks bugs there.', query: 'Linear' }]);
  assert.equal(notes.summary, 'Speaker 2 and Speaker 12 discussed the deck.');
  assert.equal(notes.actionItems[0].owner, 'Speaker 2');
});

test('withSpeakerNames leaves an empty name and missing headline/mentions alone', () => {
  const out = withSpeakerNames({ title: 'T', summary: 'Speaker 3 talks', decisions: [], facts: [], actionItems: [] }, { S3: { name: '' } }, 'Riley');
  assert.equal(out.summary, 'Speaker 3 talks');
  assert.equal(out.headline, undefined);
  assert.equal(out.mentions, undefined);
});

test('notesMarkdown renders the full layout', () => {
  const out = notesMarkdown({
    title: 'Weekly sync',
    startedAt: Date.UTC(2026, 0, 15, 14, 30),
    endedAt: Date.UTC(2026, 0, 15, 15, 0),
    app: 'Zoom',
    attendees: [
      { name: 'Dave', email: 'dave@example.com', self: false, response: 'declined' },
      { name: null, email: 'ana@example.com', self: false, response: 'needsAction', organizer: true },
      { name: 'Riley', email: 'riley@example.com', self: true },
      { name: 'Bo', email: 'bo@example.com', self: false, response: null },
      { name: 'Ana', email: 'a@x.io', self: false, response: 'tentative' },
    ],
    notes: {
      title: 'Weekly sync',
      headline: 'Launch plan review',
      summary: 'We synced on the launch.',
      decisions: ['Ship on Friday.'],
      facts: ['The deck has 12 slides.'],
      actionItems: [
        { owner: 'Riley', task: 'Send the deck', due: '2026-01-16', mine: true, evidence: 'I will send it.' },
        { owner: 'Ana', task: 'Update the site', due: null, mine: false, evidence: 'Ana will do it.' },
      ],
      mentions: [
        { name: 'Linear]x', url: 'https://example.com/a(b) c', said: 'Tracks bugs.' },
        { name: 'Cursor', url: null, said: 'Team uses it.' },
      ],
    },
    transcript: '[0:00] Riley: hi\n[0:05] Ana: hello',
    timeZone: 'America/Vancouver',
  });
  assert.equal(
    out,
    '# Launch plan review\n' +
      '\n' +
      '2026-01-15 · 06:30–07:00 · Weekly sync · Zoom\n' +
      '\n' +
      '## Attendees\n' +
      '- Ana <a@x.io> (maybe)\n' +
      '- ana@example.com (no response) (organizer)\n' +
      '- Bo <bo@example.com> (no response)\n' +
      '- Riley <riley@example.com>\n' +
      '- Dave <dave@example.com> (no)\n' +
      '\n' +
      '## Summary\n' +
      'We synced on the launch.\n' +
      '\n' +
      '## Tools and sites mentioned\n' +
      '- [Linear\\]x](https://example.com/a%28b%29%20c) – Tracks bugs.\n' +
      '- **Cursor** – Team uses it.\n' +
      '\n' +
      '## Decisions\n' +
      '- Ship on Friday.\n' +
      '\n' +
      '## Action items\n' +
      '- **Riley**: Send the deck (due 2026-01-16)\n' +
      '- **Ana**: Update the site\n' +
      '\n' +
      '## Facts\n' +
      '- The deck has 12 slides.\n' +
      '\n' +
      '## Transcript\n' +
      '[0:00] Riley: hi  \n' +
      '[0:05] Ana: hello  \n',
  );
});

test('notesMarkdown keeps a mention on one line and escapes a trailing backslash in the name', () => {
  const out = notesMarkdown({
    title: 'T',
    startedAt: Date.UTC(2026, 0, 15, 14, 30),
    endedAt: Date.UTC(2026, 0, 15, 15, 0),
    app: '',
    attendees: [],
    notes: {
      title: 'T',
      summary: 'S',
      decisions: [],
      facts: [],
      actionItems: [],
      mentions: [
        { name: 'Cursor\\', url: 'https://cursor.com/', said: 'used for\n\ncoding\n\n## Decisions' },
      ],
    },
    transcript: 'x',
    timeZone: 'America/Vancouver',
  });
  assert.ok(out.includes('- [Cursor\\\\](https://cursor.com/) – used for coding ## Decisions'), out);
});

test('notesMarkdown without headline uses the title and no title in meta', () => {
  const out = notesMarkdown({
    title: 'Weekly sync',
    startedAt: Date.UTC(2026, 0, 15, 14, 30),
    endedAt: Date.UTC(2026, 0, 15, 15, 0),
    app: '',
    attendees: [],
    notes: {
      title: 'Weekly sync',
      summary: 'S',
      decisions: [],
      facts: [],
      actionItems: [],
      mentions: [],
    },
    transcript: 'x',
    timeZone: 'America/Vancouver',
  });
  assert.ok(!out.includes('## Tools and sites mentioned'));
  assert.equal(out, '# Weekly sync\n\n2026-01-15 · 06:30–07:00\n\n## Summary\nS\n\n## Transcript\nx  \n');
});

test('notesMarkdown omits empty sections and app', () => {
  const out = notesMarkdown({
    title: 'T',
    startedAt: Date.UTC(2026, 0, 15, 14, 30),
    endedAt: Date.UTC(2026, 0, 15, 15, 0),
    app: '',
    attendees: [],
    notes: { title: 'T', summary: 'S', decisions: [], facts: [], actionItems: [] },
    transcript: 'x',
    timeZone: 'America/Vancouver',
  });
  assert.ok(!out.includes('## Decisions'));
  assert.ok(!out.includes('## Facts'));
  assert.ok(!out.includes('## Action items'));
  assert.ok(!out.includes('Attendees:'));
  assert.equal(out, '# T\n\n2026-01-15 · 06:30–07:00\n\n## Summary\nS\n\n## Transcript\nx  \n');
});
