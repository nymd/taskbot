import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WEB_TOOLS, isBlockedAddress, htmlToText, parseSearxResults, searchLinks, setWebFetch } from '../src/agent/websearch.js';
import { env } from '../src/env.js';

test('isBlockedAddress blocks private and special IPv4 ranges', () => {
  for (const ip of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '198.18.0.1', '224.0.0.1']) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
});

test('isBlockedAddress blocks IPv6 loopback, unique-local, link-local and multicast', () => {
  for (const ip of ['::', '::1', 'fd00::1', 'fe80::1', 'ff02::1']) {
    assert.equal(isBlockedAddress(ip), true, ip);
  }
});

test('isBlockedAddress applies the IPv4 rule to IPv4-mapped addresses', () => {
  assert.equal(isBlockedAddress('::ffff:127.0.0.1'), true);
  assert.equal(isBlockedAddress('::ffff:8.8.8.8'), false);
});

test('isBlockedAddress rejects unparsable input', () => {
  assert.equal(isBlockedAddress('not-an-ip'), true);
});

test('isBlockedAddress allows public addresses', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '2606:4700::1111']) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
});

test('htmlToText extracts title and readable text', () => {
  const html = '<html><head><title>A &amp; B</title><style>x{}</style></head><body><script>bad()</script><h1>Hi</h1><p>one&nbsp;two</p><ul><li>x</li><li>y</li></ul>&#65;&#x42;</body></html>';
  const { title, text } = htmlToText(html);
  assert.equal(title, 'A & B');
  assert.ok(text.includes('Hi'));
  assert.ok(text.includes('one two'));
  assert.ok(text.includes('AB'));
  assert.ok(text.includes('x'));
  assert.ok(text.includes('y'));
  const lines = text.split('\n').map((line) => line.trim());
  assert.ok(lines.includes('x'));
  assert.ok(lines.includes('y'));
  assert.ok(!text.includes('bad()'));
  assert.ok(!text.includes('x{}'));
});

test('parseSearxResults filters, dedupes and truncates', () => {
  const body = {
    results: [
      { title: 'T', url: 'https://a', content: ' c ' },
      { url: 'https://a' },
      { url: 'ftp://b' },
      { title: 5, url: 'http://c', content: 'z'.repeat(400) },
    ],
  };
  const results = parseSearxResults(body, 10);
  assert.equal(results.length, 2);
  assert.deepEqual(results[0], { title: 'T', url: 'https://a', snippet: 'c' });
  assert.equal(results[1].title, 'http://c');
  assert.equal(results[1].url, 'http://c');
  assert.equal(results[1].snippet.length, 300);
  assert.deepEqual(parseSearxResults(body, 1), [results[0]]);
  assert.deepEqual(parseSearxResults(null, 10), []);
  assert.deepEqual(parseSearxResults({}, 10), []);
});

test('WEB_TOOLS exposes search_web and read_webpage', () => {
  assert.deepEqual(WEB_TOOLS.map((tool) => tool.name), ['search_web', 'read_webpage']);
});

test('search_web calls searxng and summarizes results', async () => {
  const urls: string[] = [];
  setWebFetch(async (input, init) => {
    urls.push(String(input));
    void init;
    return new Response(JSON.stringify({ results: [{ title: 'T', url: 'https://a', content: 'c' }] }), { status: 200 });
  });
  const result = await WEB_TOOLS[0].impl({ query: 'hono js' }, {} as any);
  assert.equal(urls.length, 1);
  assert.match(String(urls[0]), /^http:\/\/127\.0\.0\.1:9\/search\?q=hono(%20|\+)js&format=json&safesearch=0$/);
  const output = JSON.parse(String(result.output));
  assert.deepEqual(output, { results: [{ title: 'T', url: 'https://a', snippet: 'c' }] });
  assert.equal(result.summary, '1 results');
});

test('search_web reports a non-2xx response as a failure', async () => {
  setWebFetch(async () => new Response('nope', { status: 502 }));
  const result = await WEB_TOOLS[0].impl({ query: 'hono js' }, {} as any);
  assert.ok(String(result.output).startsWith('Search failed:'));
});

test('searchLinks returns the SearXNG results', async () => {
  const urls: string[] = [];
  setWebFetch(async (input) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ results: [{ title: 'Linear', url: 'https://linear.app/', content: 'Issue tracking' }] }), { status: 200 });
  });
  try {
    const results = await searchLinks('Linear issue tracker', 5);
    assert.equal(urls.length, 1);
    assert.match(urls[0], /^http:\/\/127\.0\.0\.1:9\/search\?q=Linear/);
    assert.deepEqual(results, [{ title: 'Linear', url: 'https://linear.app/', snippet: 'Issue tracking' }]);
  } finally {
    setWebFetch(null);
  }
});

test('searchLinks returns [] when SearXNG answers with an error status', async () => {
  setWebFetch(async () => new Response('nope', { status: 500 }));
  try {
    assert.deepEqual(await searchLinks('Linear issue tracker', 5), []);
  } finally {
    setWebFetch(null);
  }
});

test('searchLinks returns [] when SearXNG is off', async () => {
  const saved = env.searxngUrl;
  env.searxngUrl = '';
  try {
    assert.deepEqual(await searchLinks('Linear issue tracker', 5), []);
  } finally {
    env.searxngUrl = saved;
  }
});
