import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { orgo } from '../src/orgo.js';
import { listRows } from '../src/store.js';
import { classifyTargets, screenLink, handOff, captchaAwaiting, clearCaptchaWait, pageCaptcha, captchaTick, setCaptchaEnqueueForTest } from '../src/agent/captcha.js';
import { TOOLS, policyFor } from '../src/agent/tools.js';
import type { ToolCtx } from '../src/agent/tools.js';

function seedUser(userId: string, botId: string, name: string) {
  const t = now();
  db.prepare('INSERT OR IGNORE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, name, t);
  db.prepare('INSERT OR IGNORE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(botId, userId, name, t, t);
}

test('classifyTargets finds page-level checks', () => {
  assert.equal(classifyTargets([{ id: '1', type: 'page', title: 'Just a moment...', url: 'https://x.com/' }])?.kind, 'Cloudflare check');
  assert.equal(classifyTargets([{ id: '1', type: 'page', title: 'Attention Required! | Cloudflare', url: 'https://a.com/' }])?.kind, 'Cloudflare check');
  assert.equal(classifyTargets([{ id: '1', type: 'page', title: '', url: 'https://a.com/cdn-cgi/challenge-platform/h/b' }])?.kind, 'Cloudflare check');
  assert.equal(classifyTargets([{ id: '1', type: 'page', title: 'unusual traffic', url: 'https://www.google.com/sorry/index?continue=x' }])?.kind, "Google's unusual-traffic check");
  assert.equal(classifyTargets([{ id: '1', type: 'page', title: 'unusual traffic', url: 'https://google.co.uk/sorry/' }])?.kind, "Google's unusual-traffic check");
  assert.equal(classifyTargets([{ id: '1', type: 'page', title: '', url: 'https://geo.captcha-delivery.com/captcha/?initialCid=1' }])?.kind, 'DataDome check');
  assert.equal(classifyTargets([]), null);
});

test('classifyTargets ignores embedded widgets, normal pages and non-active pages', () => {
  const embedded = classifyTargets([
    { id: '1', type: 'page', title: 'Shop', url: 'https://shop.example.com/checkout' },
    { id: '2', type: 'iframe', title: 'reCAPTCHA', url: 'https://www.google.com/recaptcha/api2/anchor?k=x&size=invisible' },
    { id: '3', type: 'iframe', title: 'hCaptcha', url: 'https://newassets.hcaptcha.com/captcha/v1/abc/widget.html' },
  ]);
  assert.equal(embedded, null);
  assert.equal(classifyTargets([{ id: '1', type: 'page', title: 'Google', url: 'https://www.google.com/search?q=sorry' }]), null);
  assert.equal(
    classifyTargets([
      { id: '1', type: 'page', title: 'Home', url: 'https://example.com/' },
      { id: '2', type: 'page', title: 'Just a moment...', url: 'https://example.com/x' },
    ]),
    null,
  );
});

test('screenLink uses env.appUrl with any trailing slash', () => {
  const saved = env.appUrl;
  env.appUrl = 'http://localhost:8770/';
  try {
    assert.equal(screenLink('bot_1'), 'http://localhost:8770/?screen=bot_1');
  } finally {
    env.appUrl = saved;
  }
});

test('handOff posts the link, marks the bot waiting, and clearCaptchaWait clears it', async () => {
  seedUser('u_cap1', 'bot_1', 'Scout');
  const savedAppUrl = env.appUrl;
  env.appUrl = 'http://localhost:8770/';
  try {
    const ctx: ToolCtx = { userId: 'u_cap1', botId: 'bot_1', enqueueBotMessage: () => {}, depth: 0 };
    const text = await handOff(ctx, 'an image CAPTCHA on example.com');
    assert.ok(text.includes('/?screen=bot_1'), text);
    const rows = listRows('bot_1').filter((r) => r.kind === 'message');
    const last = rows[rows.length - 1];
    assert.equal(last.body.role, 'assistant');
    assert.equal(last.body.text, text);
    assert.ok(captchaAwaiting('bot_1')?.reason.startsWith('Solve the check'));
    clearCaptchaWait('bot_1');
    assert.equal(captchaAwaiting('bot_1'), null);
  } finally {
    env.appUrl = savedAppUrl;
    clearCaptchaWait('bot_1');
  }
});

test('request_captcha_help is a built-in tool that needs no approval', () => {
  assert.ok(TOOLS.some((t) => t.name === 'request_captcha_help'));
  assert.equal(policyFor('u_cap2', 'request_captcha_help', {}).decision, 'allow');
});

test('pageCaptcha returns null when the bash call throws or prints non-JSON', async () => {
  seedUser('u_cap3', 'bot_3', 'Scout');
  const t = now();
  db.prepare('INSERT OR REPLACE INTO computers(user_id,orgo_id,status,updated_at) VALUES (?,?,?,?)').run('u_cap3', 'c_cap', 'running', t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run('bot_3', 'u_cap3', 'screen-1', t);
  const savedBash = orgo.bash;
  const savedGetComputer = orgo.getComputer;
  const savedGetScreen = orgo.getScreen;
  orgo.getComputer = async (id: string) => ({ id, name: id, status: 'running', resolution: '1280x800x24', asleep: null });
  orgo.getScreen = async () => ({ id: 'screen-1', display: ':1', width: 1280, height: 800, default: false });
  try {
    const ctx: ToolCtx = { userId: 'u_cap3', botId: 'bot_3', enqueueBotMessage: () => {}, depth: 0 };
    orgo.bash = async () => {
      throw new Error('box unreachable');
    };
    assert.equal(await pageCaptcha(ctx), null);
    orgo.bash = async () => ({ success: true, output: 'curl: (7) failed', exit_code: 0 });
    assert.equal(await pageCaptcha(ctx), null);
  } finally {
    orgo.bash = savedBash;
    orgo.getComputer = savedGetComputer;
    orgo.getScreen = savedGetScreen;
  }
});

test('overlapping watcher ticks enqueue the "gone" system message only once', async () => {
  seedUser('u_cap4', 'bot_4', 'Scout');
  const t = now();
  db.prepare('INSERT OR REPLACE INTO computers(user_id,orgo_id,status,updated_at) VALUES (?,?,?,?)').run('u_cap4', 'c_cap4', 'running', t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run('bot_4', 'u_cap4', 'screen-4', t);
  const savedBash = orgo.bash;
  const savedGetComputer = orgo.getComputer;
  const savedGetScreen = orgo.getScreen;
  orgo.getComputer = async (id: string) => ({ id, name: id, status: 'running', resolution: '1280x800x24', asleep: null });
  orgo.getScreen = async () => ({ id: 'screen-4', display: ':1', width: 1280, height: 800, default: false });
  // The bash call outlives the tick interval, so two ticks can be in flight at once.
  orgo.bash = async () => {
    await new Promise((r) => setTimeout(r, 50));
    return { success: true, output: '[]', exit_code: 0 };
  };
  const enqueued: string[] = [];
  setCaptchaEnqueueForTest((_botId, text) => enqueued.push(text));
  try {
    const ctx: ToolCtx = { userId: 'u_cap4', botId: 'bot_4', enqueueBotMessage: () => {}, depth: 0 };
    await handOff(ctx, 'a Cloudflare check');
    await Promise.all([captchaTick(ctx, 'example.com'), captchaTick(ctx, 'example.com')]);
    assert.equal(enqueued.length, 1, JSON.stringify(enqueued));
    assert.ok(enqueued[0].includes('is gone'), enqueued[0]);
    assert.equal(captchaAwaiting('bot_4'), null);
  } finally {
    setCaptchaEnqueueForTest(null);
    orgo.bash = savedBash;
    orgo.getComputer = savedGetComputer;
    orgo.getScreen = savedGetScreen;
    clearCaptchaWait('bot_4');
  }
});
