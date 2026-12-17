import { test } from 'node:test';
import assert from 'node:assert/strict';
import { env } from '../src/env.js';
import {
  setMeetingsLlmForTests,
  nameSpeakers,
  extractNotes,
  parseLlmJson,
  buildMeetingsRequest,
  responseLabel,
  type MeetingsLlm,
} from '../src/meetings/llm.js';
import type { MeetingAttendee } from '../src/types.js';

const attendees: MeetingAttendee[] = [
  { name: 'Ana', email: 'ana@example.test', self: false },
  { name: 'Bob', email: 'bob@example.test', self: false },
  { name: 'Me', email: 'me@example.test', self: true },
];

test('nameSpeakers with no labels does not call the LLM', async () => {
  let called = false;
  setMeetingsLlmForTests((() => {
    called = true;
    return {};
  }) as MeetingsLlm);
  try {
    const out = await nameSpeakers({ transcript: 'x', labels: [], attendees, userName: 'Me', known: {} });
    assert.deepEqual(out, {});
    assert.equal(called, false);
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('nameSpeakers maps a valid answer and post-processes it', async () => {
  let sys = '';
  let usr = '';
  setMeetingsLlmForTests(((system: string, user: string) => {
    sys = system;
    usr = user;
    return {
      speakers: [
        { label: 'S1', name: 'Dana', evidence: 'Dana, can you take this?' },
        { label: 'S2', name: 'Bob', evidence: '' },
        { label: 'S3', name: 'Me', evidence: 'I will do it' },
        { label: 'S4', name: 'Ana', evidence: 'Ana here' },
        { label: 'S5', name: 'Ana', evidence: 'also Ana' },
        { label: 'S9', name: 'Ghost', evidence: 'not requested' },
      ],
    };
  }) as MeetingsLlm);
  try {
    const out = await nameSpeakers({
      transcript: 'S1: hi\nS2: hello\nS3: mine\nS4: dup\nS5: dup2',
      labels: ['S1', 'S2', 'S3', 'S4', 'S5', 'S6'],
      attendees,
      userName: 'Me',
      known: {},
    });
    assert.equal(out.S1, 'Dana');
    assert.equal(out.S2, null);
    assert.equal(out.S3, null);
    assert.equal(out.S4, null);
    assert.equal(out.S5, null);
    assert.equal(out.S6, null);
    assert.ok(usr.includes('Speaker 1 (label S1)'));
    assert.ok(usr.includes('ana@example.test'));
    assert.ok(usr.includes('S1: hi'));
    assert.ok(sys.length > 0);
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('nameSpeakers uses email name hints for attendees without a display name', async () => {
  let sys = '';
  let usr = '';
  setMeetingsLlmForTests(((system: string, user: string) => {
    sys = system;
    usr = user;
    return { speakers: [{ label: 'S1', name: 'Takwa', evidence: 'I get what you\'re saying, Takwa.' }] };
  }) as MeetingsLlm);
  const list: MeetingAttendee[] = [
    { name: null, email: 'takwa@ipfs.io', self: false },
    { name: null, email: 'hugo.dias@x.io', self: false },
    { name: null, email: 'all@filoz.org', self: false },
    { name: 'All', email: 'all@filoz.org', self: false },
    { name: 'Ann', email: 'ann@x.io', self: false },
    { name: 'Me', email: 'me@example.test', self: true },
  ];
  try {
    const out = await nameSpeakers({
      transcript: 'S1: But I get what you\'re saying, Takwa.',
      labels: ['S1'],
      attendees: list,
      userName: 'Me',
      known: {},
    });
    assert.equal(out.S1, 'Takwa');
    assert.ok(usr.includes('Takwa (from email) <takwa@ipfs.io>'));
    assert.ok(usr.includes('Hugo Dias (from email) <hugo.dias@x.io>'));
    assert.ok(!usr.includes('all@filoz.org'));
    assert.ok(usr.includes('Ann <ann@x.io>'));
    assert.ok(sys.includes('replies to them by name'));
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('nameSpeakers drops names equal to a known value', async () => {
  setMeetingsLlmForTests((() => ({
    speakers: [{ label: 'S1', name: 'Carol', evidence: 'Carol speaks' }],
  })) as MeetingsLlm);
  try {
    const out = await nameSpeakers({
      transcript: 'S1: hi',
      labels: ['S1'],
      attendees,
      userName: 'Me',
      known: { S7: 'Carol' },
    });
    assert.equal(out.S1, null);
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('extractNotes keeps input title, defaults, due empty -> null, caps items', async () => {
  let usr = '';
  setMeetingsLlmForTests(((_s: string, user: string) => {
    usr = user;
    return {
      title: 'Model Title',
      summary: 'A summary.',
      decisions: ['d1', '  ', 'd2'],
      facts: ['f1'],
      actionItems: Array.from({ length: 41 }, (_, i) => ({
        owner: 'Ana',
        task: `task ${i}`,
        due: i === 0 ? '' : null,
        mine: 1,
        evidence: 'line',
      })),
    };
  }) as MeetingsLlm);
  try {
    const notes = await extractNotes({
      transcript: 'Ana: I will ship it',
      userName: 'Me',
      title: 'Given Title',
      attendees,
      startedAt: Date.UTC(2026, 0, 2, 12),
    });
    assert.equal(notes.title, 'Given Title');
    assert.equal(notes.decisions.length, 2);
    assert.equal(notes.actionItems.length, 40);
    assert.equal(notes.actionItems[0].due, null);
    assert.equal(notes.actionItems[0].mine, true);
    assert.ok(usr.includes('ana@example.test'));
    assert.ok(usr.includes('2026-01-02'));
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('extractNotes empty model title with empty input -> Meeting', async () => {
  setMeetingsLlmForTests((() => ({
    title: '',
    summary: 's',
    decisions: [],
    facts: [],
    actionItems: [],
  })) as MeetingsLlm);
  try {
    const notes = await extractNotes({
      transcript: 'x',
      userName: 'Me',
      title: '',
      attendees,
      startedAt: Date.UTC(2026, 0, 2),
    });
    assert.equal(notes.title, 'Meeting');
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('extractNotes DATE uses the desktop timezone, not UTC', async () => {
  const savedTz = env.desktopTimezone;
  env.desktopTimezone = 'America/Vancouver';
  let usr = '';
  setMeetingsLlmForTests(((_s: string, user: string) => {
    usr = user;
    return { title: 'T', summary: 's', decisions: [], facts: [], actionItems: [] };
  }) as MeetingsLlm);
  try {
    await extractNotes({
      transcript: 'x',
      userName: 'Me',
      title: 'T',
      attendees,
      startedAt: Date.parse('2026-11-18T02:00:00.000Z'),
    });
    assert.ok(usr.includes('DATE: 2026-11-17'));
  } finally {
    setMeetingsLlmForTests(null);
    env.desktopTimezone = savedTz;
  }
});

test('NOTES_SCHEMA requires headline and mentions', async () => {
  let schema: any = null;
  setMeetingsLlmForTests(((_s: string, _u: string, _n: string, sc: object) => {
    schema = sc;
    return { title: 'T', headline: 'H', summary: 's', decisions: [], facts: [], actionItems: [], mentions: [] };
  }) as MeetingsLlm);
  try {
    await extractNotes({
      transcript: 'x',
      userName: 'Me',
      title: 'T',
      attendees,
      startedAt: Date.UTC(2026, 0, 2),
    });
    assert.ok(Array.isArray(schema.required));
    assert.ok(schema.required.includes('headline'));
    assert.ok(schema.required.includes('mentions'));
    assert.equal(schema.properties.headline.type, 'string');
    assert.equal(schema.properties.mentions.type, 'array');
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('extractNotes normalizes headline and mentions', async () => {
  setMeetingsLlmForTests((() => ({
    title: 'T',
    headline: '  Launch review  ',
    summary: 's',
    decisions: [],
    facts: [],
    actionItems: [],
    mentions: [
      { name: 'Cursor', url: null, said: 'Team uses it.', query: 'Cursor AI editor' },
      { name: 'cursor', url: 'x', said: 'dup', query: '' },
      { name: 'Linear', url: 'linear.app/team', said: 'Tracks bugs.', query: '' },
      { name: ' ', url: null, said: 'x', query: '' },
      { name: 'Docs', url: 'https://example.com/a', said: 'Spec lives here.', query: 'docs' },
    ],
  })) as MeetingsLlm);
  try {
    const notes = await extractNotes({
      transcript: 'x',
      userName: 'Me',
      title: 'T',
      attendees,
      startedAt: Date.UTC(2026, 0, 2),
    });
    assert.equal(notes.headline, 'Launch review');
    assert.deepEqual(notes.mentions, [
      { name: 'Cursor', url: null, said: 'Team uses it.', query: 'Cursor AI editor' },
      { name: 'Linear', url: 'https://linear.app/team', said: 'Tracks bugs.', query: 'Linear' },
      { name: 'Docs', url: 'https://example.com/a', said: 'Spec lives here.', query: 'docs' },
    ]);
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('extractNotes drops a url that is only the tool name and folds whitespace in mentions', async () => {
  setMeetingsLlmForTests((() => ({
    title: 'T',
    headline: 'H',
    summary: 's',
    decisions: [],
    facts: [],
    actionItems: [],
    mentions: [
      { name: 'Next.js', url: 'next.js', said: 'We use Next  for the site.', query: '' },
      { name: 'Linear', url: 'linear.app', said: 'Tracks  bugs.', query: '' },
      { name: 'Figma', url: 'figma.com', said: 'a\n\nb', query: '' },
    ],
  })) as MeetingsLlm);
  try {
    const notes = await extractNotes({
      transcript: 'x',
      userName: 'Me',
      title: 'T',
      attendees,
      startedAt: Date.UTC(2026, 0, 2),
    });
    assert.deepEqual(notes.mentions, [
      { name: 'Next.js', url: null, said: 'We use Next for the site.', query: 'Next.js' },
      { name: 'Linear', url: 'https://linear.app', said: 'Tracks bugs.', query: 'Linear' },
      { name: 'Figma', url: 'https://figma.com', said: 'a b', query: 'Figma' },
    ]);
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('extractNotes missing headline -> empty string, mentions always an array', async () => {
  setMeetingsLlmForTests((() => ({
    title: 'T',
    summary: 's',
    decisions: [],
    facts: [],
    actionItems: [],
  })) as MeetingsLlm);
  try {
    const notes = await extractNotes({
      transcript: 'x',
      userName: 'Me',
      title: 'T',
      attendees,
      startedAt: Date.UTC(2026, 0, 2),
    });
    assert.equal(notes.headline, '');
    assert.deepEqual(notes.mentions, []);
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('extractNotes attendee lines carry response and organizer', async () => {
  let usr = '';
  setMeetingsLlmForTests(((_s: string, user: string) => {
    usr = user;
    return { title: 'T', headline: 'H', summary: 's', decisions: [], facts: [], actionItems: [], mentions: [] };
  }) as MeetingsLlm);
  const list: MeetingAttendee[] = [
    { name: 'Ann', email: 'ann@x.io', self: false, response: 'declined', organizer: true },
    { name: null, email: 'bob@x.io', self: false },
  ];
  try {
    await extractNotes({
      transcript: 'x',
      userName: 'Me',
      title: 'T',
      attendees: list,
      startedAt: Date.UTC(2026, 0, 2),
    });
    assert.ok(usr.includes('Ann <ann@x.io> (no) (organizer)'));
    assert.ok(usr.includes('(no name) <bob@x.io>\n'));
    assert.ok(!usr.includes('bob@x.io)'));
  } finally {
    setMeetingsLlmForTests(null);
  }
});

test('responseLabel maps responses', () => {
  assert.equal(responseLabel('accepted'), 'yes');
  assert.equal(responseLabel('declined'), 'no');
  assert.equal(responseLabel('tentative'), 'maybe');
  assert.equal(responseLabel('needsAction'), 'no response');
  assert.equal(responseLabel(null), 'no response');
  assert.equal(responseLabel(undefined), null);
});

test('parseLlmJson handles fenced json and prose before the object', () => {
  assert.deepEqual(parseLlmJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseLlmJson('Sure! Here you go:\n{"a":1}\nHope that helps.'), { a: 1 });
});

test('parseLlmJson throws on garbage', () => {
  assert.throws(() => parseLlmJson('no object here'), /meeting LLM returned invalid JSON/);
  assert.throws(() => parseLlmJson(''), /meeting LLM returned invalid JSON/);
});

test('buildMeetingsRequest uses chat completions with response_format for local models', () => {
  const schema = { type: 'object', properties: { a: { type: 'string' } } };
  const { api, body } = buildMeetingsRequest(false, 'local-model', 'sys', 'usr', 'my_schema', schema);
  assert.equal(api, 'chat');
  assert.equal(body.model, 'local-model');
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'usr' },
  ]);
  assert.deepEqual(body.response_format, {
    type: 'json_schema',
    json_schema: { name: 'my_schema', strict: true, schema },
  });
});

test('buildMeetingsRequest keeps the Responses API for xai', () => {
  const schema = { type: 'object', properties: { a: { type: 'string' } } };
  const { api, body } = buildMeetingsRequest(true, 'grok-4.6', 'sys', 'usr', 'my_schema', schema);
  assert.equal(api, 'responses');
  assert.equal(body.model, 'grok-4.6');
  assert.deepEqual(body.input, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'usr' },
  ]);
  assert.deepEqual(body.text, { format: { type: 'json_schema', name: 'my_schema', schema, strict: true } });
  assert.deepEqual(body.reasoning, { effort: 'low' });
  assert.equal(body.store, false);
});
