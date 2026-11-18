import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { env } from '../src/env.js';
import {
  READER_SYSTEM,
  parseReaderReply,
  readerClientCountForTests,
  readerExtract,
  readerRequest,
  setReaderForTests,
} from '../src/agent/reader.js';
import type { PageSource } from '../src/agent/reader.js';

function startServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: (server.address() as AddressInfo).port });
    });
  });
}

function replyBody(content: string | null, finishReason = 'stop'): string {
  return JSON.stringify({
    id: 'x',
    object: 'chat.completion',
    created: 0,
    model: 'reader',
    choices: [{ index: 0, finish_reason: finishReason, message: { role: 'assistant', content } }],
  });
}

test('parseReaderReply', async (t) => {
  await t.test('valid JSON with all fields round-trips', () => {
    const raw = JSON.stringify({ relevant: true, unreadable: false, summary: 'The thing is $5', price: '$5', shipping: 'free', stock: 'in stock' });
    assert.deepEqual(parseReaderReply(raw), { relevant: true, unreadable: false, summary: 'The thing is $5', price: '$5', shipping: 'free', stock: 'in stock' });
  });

  await t.test('JSON wrapped in prose parses', () => {
    const raw = 'Sure: {"relevant":false,"unreadable":true,"summary":"err","price":"","shipping":"s","stock":"st"} done';
    assert.deepEqual(parseReaderReply(raw), { relevant: false, unreadable: true, summary: 'err', price: '', shipping: 's', stock: 'st' });
  });

  await t.test('missing and wrong-typed fields fall back', () => {
    assert.deepEqual(parseReaderReply('{}'), { relevant: true, unreadable: false, summary: '', price: '', shipping: '', stock: '' });
    assert.deepEqual(parseReaderReply('{"relevant":"yes","unreadable":1,"summary":7,"price":null}'), {
      relevant: true, unreadable: false, summary: '', price: '', shipping: '', stock: '',
    });
  });

  await t.test('non-JSON text gives summary = the text', () => {
    assert.deepEqual(parseReaderReply('no braces here'), { relevant: true, unreadable: false, summary: 'no braces here', price: '', shipping: '', stock: '' });
    assert.deepEqual(parseReaderReply('{broken json}'), { relevant: true, unreadable: false, summary: '{broken json}', price: '', shipping: '', stock: '' });
  });

  await t.test('summary cut to 400 chars, price cut to 80', () => {
    const summary = 'a'.repeat(1000);
    const price = 'b'.repeat(200);
    const r = parseReaderReply(JSON.stringify({ relevant: true, unreadable: false, summary, price, shipping: '', stock: '' }));
    assert.equal(r.summary.length, 400);
    assert.equal(r.price.length, 80);
    assert.ok(r.summary.startsWith('aaaa'));
    assert.ok(r.price.startsWith('bbbb'));
  });
});

test('readerRequest against a local server', async (t) => {
  const GOOD = replyBody('{"relevant":true,"unreadable":false,"summary":"S","price":"$1","shipping":"","stock":"in stock"}');
  let baseUrl = '';
  let recorded: { path: string; auth: string; body: Record<string, unknown> }[] = [];
  let mode: 'good' | 'error' | 'null' | 'cutoff' | 'lengthok' = 'good';
  const { server, port } = await startServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404);
      res.end();
      return;
    }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      recorded.push({ path: req.url ?? '', auth: String(req.headers.authorization ?? ''), body });
      if (mode === 'error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{"error":"boom"}');
      } else if (mode === 'null') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(replyBody(null));
      } else if (mode === 'cutoff') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(replyBody('{"relevant": true, "summ', 'length'));
      } else if (mode === 'lengthok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(replyBody('{"relevant":true,"unreadable":false,"summary":"S","price":"$1","shipping":"","stock":"in stock"}', 'length'));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(GOOD);
      }
    });
  });
  baseUrl = `http://127.0.0.1:${port}/v1`;

  after(() => server.close());

  await t.test('text source: body fields and messages', async () => {
    recorded = [];
    mode = 'good';
    const src: PageSource = { url: 'https://shop/x', title: 'X', text: 'the page text' };
    const r = await readerRequest(baseUrl, 'q', src);
    assert.deepEqual(r, { relevant: true, unreadable: false, summary: 'S', price: '$1', shipping: '', stock: 'in stock' });
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].path, '/v1/chat/completions');
    const body = recorded[0].body;
    assert.equal(body.model, env.readerModel);
    assert.equal(body.temperature, 0);
    assert.equal(body.max_tokens, 400);
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
    const messages = body.messages as { role: string; content: unknown }[];
    assert.equal(messages[0].role, 'system');
    assert.equal(messages[0].content, READER_SYSTEM);
    assert.ok(READER_SYSTEM.includes('save 20% when you add to cart'), 'reader looks for in-cart discounts');
    assert.equal(messages[1].role, 'user');
    const user = messages[1].content as string;
    assert.ok(typeof user === 'string');
    assert.ok(user.includes('Question: q'));
    assert.ok(user.includes('the page text'));
  });

  await t.test('text longer than env.readerPageChars is cut', async () => {
    recorded = [];
    mode = 'good';
    const saved = env.readerPageChars;
    env.readerPageChars = 1000;
    try {
      const src: PageSource = { url: 'https://shop/y', title: 'Y', text: 'x'.repeat(1500) };
      await readerRequest(baseUrl, 'q', src);
    } finally {
      env.readerPageChars = saved;
    }
    const body = recorded[0].body;
    const user = (body.messages as { content: unknown }[])[1].content as string;
    const tail = user.slice(user.indexOf('Page text:\n') + 'Page text:\n'.length);
    assert.equal(tail.length, 1000);
  });

  await t.test('image source: user content is a text and an image_url part', async () => {
    recorded = [];
    mode = 'good';
    const img = 'data:image/jpeg;base64,AAAA';
    const src: PageSource = { url: 'https://shop/z', title: 'Z', image: img };
    const r = await readerRequest(baseUrl, 'q', src);
    assert.equal(r.summary, 'S');
    const body = recorded[0].body;
    const parts = (body.messages as { content: unknown }[])[1].content as { type: string; text?: string; image_url?: { url: string } }[];
    assert.equal(parts.length, 2);
    assert.equal(parts[0].type, 'text');
    assert.ok(parts[0].text!.includes('Question: q'));
    assert.ok(parts[0].text!.includes('screenshot'));
    assert.equal(parts[1].type, 'image_url');
    assert.equal(parts[1].image_url!.url, img);
  });

  await t.test('server 500 rejects', async () => {
    mode = 'error';
    await assert.rejects(readerRequest(baseUrl, 'q', { url: 'u', title: 't', text: 'x' }));
    mode = 'good';
  });

  await t.test('empty key sends Bearer not-needed', async () => {
    recorded = [];
    const savedKey = env.readerKey;
    env.readerKey = '';
    try {
      await readerRequest(baseUrl, 'q', { url: 'u', title: 't', text: 'x' });
    } finally {
      env.readerKey = savedKey;
    }
    assert.equal(recorded[0].auth, 'Bearer not-needed');
  });

  await t.test('null message content rejects with empty reply', async () => {
    mode = 'null';
    await assert.rejects(readerRequest(baseUrl, 'q', { url: 'u', title: 't', text: 'x' }), /empty reply/);
    mode = 'good';
  });

  await t.test('finish_reason length with no complete JSON rejects with reply cut off', async () => {
    mode = 'cutoff';
    await assert.rejects(readerRequest(baseUrl, 'q', { url: 'u', title: 't', text: 'x' }), /reply cut off/);
    mode = 'good';
  });

  await t.test('finish_reason length with a complete JSON object still parses', async () => {
    mode = 'lengthok';
    const r = await readerRequest(baseUrl, 'q', { url: 'u', title: 't', text: 'x' });
    assert.deepEqual(r, { relevant: true, unreadable: false, summary: 'S', price: '$1', shipping: '', stock: 'in stock' });
    mode = 'good';
  });

  await t.test('neither text nor image rejects with nothing to read', async () => {
    await assert.rejects(readerRequest(baseUrl, 'q', { url: 'u', title: 't' }), /nothing to read/);
  });
});

test('readerRequest reuses one OpenAI client per base URL', async () => {
  const { server, port } = await startServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(replyBody('{"relevant":true,"unreadable":false,"summary":"S","price":"","shipping":"","stock":""}'));
    });
  });
  after(() => server.close());
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const before = readerClientCountForTests();
  await readerRequest(baseUrl, 'q', { url: 'u', title: 't', text: 'x' });
  await readerRequest(baseUrl, 'q', { url: 'u', title: 't', text: 'x' });
  assert.equal(readerClientCountForTests(), before + 1);
});

test('readerExtract', async (t) => {
  await t.test('empty readerBaseUrl rejects with reader not configured', async () => {
    const saved = env.readerBaseUrl;
    env.readerBaseUrl = '';
    try {
      await assert.rejects(readerExtract('q', { url: 'u', title: 't', text: 'x' }), /reader not configured/);
    } finally {
      env.readerBaseUrl = saved;
    }
  });

  await t.test('the test hook is used and reset', async () => {
    const hook = async () => ({ relevant: false, unreadable: true, summary: 'hook', price: '', shipping: '', stock: '' });
    setReaderForTests(hook);
    try {
      const r = await readerExtract('q', { url: 'u', title: 't', text: 'x' });
      assert.equal(r.summary, 'hook');
    } finally {
      setReaderForTests(null);
    }
  });
});
