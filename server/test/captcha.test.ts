import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { env } from '../src/env.js';
import { computers } from '../src/desktop/provider.js';
import { listRows } from '../src/store.js';
import { classifyTargets, screenLink, handOff, captchaAwaiting, clearCaptchaWait, pageCaptcha, probePage, captchaTick, setCaptchaEnqueueForTest, checkAfterAction } from '../src/agent/captcha.js';
import { interrupt } from '../src/agent/loop.js';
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
  assert.equal(classifyTargets([{ id: '1', type: 'page', title: '', url: 'https://shop.example.com/' }, { id: '2', type: 'iframe', parentId: '1', title: '', url: 'https://geo.captcha-delivery.com/captcha/?initialCid=1' }])?.kind, 'DataDome check');
  assert.equal(classifyTargets([]), null);
  const block = classifyTargets([{ id: '1', type: 'page', title: '', url: 'https://shop.example.com/' }, { id: '2', type: 'iframe', parentId: '1', title: '', url: 'https://geo.captcha-delivery.com/captcha/?initialCid=1&t=bv&hash=x' }]);
  assert.deepEqual(block, { kind: 'DataDome block', url: 'https://geo.captcha-delivery.com/captcha/?initialCid=1&t=bv&hash=x', blocked: true });
  assert.equal(classifyTargets([{ id: '1', type: 'page', title: '', url: 'https://geo.captcha-delivery.com/captcha/?initialCid=1&t=bv' }])?.blocked, true);
  const challenge = classifyTargets([{ id: '1', type: 'page', title: '', url: 'https://geo.captcha-delivery.com/captcha/?initialCid=1&t=fe' }]);
  assert.equal(challenge?.kind, 'DataDome check');
  assert.equal(challenge?.blocked, undefined);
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

test('classifyTargets ignores DataDome iframes from a hidden fetch tab, keeps the active page\'s', () => {
  const active = { id: 'page-active', type: 'page', title: 'Shop', url: 'https://shop.example.com/checkout' };
  const hiddenTab = { id: 'page-fetch', type: 'page', title: 'Search', url: 'https://search.example.com/' };
  const ignored = classifyTargets([
    active,
    hiddenTab,
    { id: 'if-1', type: 'iframe', parentId: 'page-fetch', title: '', url: 'https://geo.captcha-delivery.com/captcha/?initialCid=1' },
  ]);
  assert.equal(ignored, null);
  const reported = classifyTargets([
    active,
    hiddenTab,
    { id: 'if-2', type: 'iframe', parentId: 'page-active', title: '', url: 'https://geo.captcha-delivery.com/captcha/?initialCid=2' },
  ]);
  assert.equal(reported?.kind, 'DataDome check');
  assert.equal(reported?.url, 'https://geo.captcha-delivery.com/captcha/?initialCid=2');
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

test('handOff omits the host when the page URL has no hostname', async () => {
  seedUser('u_cap_nh', 'bot_nh', 'Scout');
  const savedAppUrl = env.appUrl;
  env.appUrl = 'http://localhost:8770/';
  try {
    const ctx: ToolCtx = { userId: 'u_cap_nh', botId: 'bot_nh', enqueueBotMessage: () => {}, depth: 0 };
    const text = await handOff(ctx, 'a Cloudflare check', { kind: 'Cloudflare check', url: 'data:text/html,x' });
    assert.ok(!text.includes('on  '), text);
    assert.ok(text.includes("I've hit a Cloudflare check and won't"), text);
  } finally {
    env.appUrl = savedAppUrl;
    clearCaptchaWait('bot_nh');
  }
});

test('request_captcha_help is a built-in tool that needs no approval', () => {
  assert.ok(TOOLS.some((t) => t.name === 'request_captcha_help'));
  assert.equal(policyFor('u_cap2', 'request_captcha_help', {}).decision, 'allow');
});

test('open_browser passes --lang=en-US and opens the URL in a warm-started Chrome', async () => {
  seedUser('u_lang', 'bot_lang', 'Scout');
  seedScreen('u_lang', 'bot_lang', 'screen-lang');
  const savedBash = computers.bash;
  const savedScreenshot = computers.screenshot;
  const savedGetComputer = computers.getComputer;
  const savedGetScreen = computers.getScreen;
  computers.getComputer = async (id: string) => ({ id, name: id, status: 'running', resolution: '1280x800x24', asleep: null });
  computers.getScreen = async () => ({ id: 'screen-lang', display: ':1', width: 1280, height: 800, default: false });
  computers.screenshot = async () => ({ image: 'aGVsbG8=', mime_type: 'image/jpeg', width: 100, height: 100 });
  try {
    const cmds: string[] = [];
    computers.bash = async (_c: string, _s: string, command: string) => {
      cmds.push(command);
      return { success: true, output: 'NOFILE', exit_code: 0 };
    };
    const tool = TOOLS.find((t) => t.name === 'open_browser');
    assert.ok(tool, 'open_browser tool exists');
    const ctx: ToolCtx = { userId: 'u_lang', botId: 'bot_lang', enqueueBotMessage: () => {}, depth: 0 };
    await tool.impl({ url: "https://example.com/it's" }, ctx);
    const chrome = cmds.filter((c) => c.includes('google-chrome'));
    assert.equal(chrome.length, 1, 'one bash command launches Chrome and opens the URL');
    const cmd = chrome[0];
    assert.equal(cmd.split('google-chrome').length - 1, 2, 'two chrome launches');
    assert.ok(cmd.includes('--lang=en-US'), 'flags carry --lang=en-US');
    assert.ok(cmd.includes('about:blank'), 'first launch opens a blank page');
    assert.ok(cmd.includes('[ -f /root/taskbot/profiles/bot_lang/DevToolsActivePort ]'), 'waits for the debug port before opening the URL');
    assert.ok(cmd.includes("'https://example.com/it%27s'"), 'a quote in the URL is escaped as %27');
    const blank = cmd.indexOf('about:blank');
    const wait = cmd.indexOf('DevToolsActivePort ]');
    const quoted = cmd.indexOf("'https://example.com/it%27s'");
    assert.ok(blank < wait && wait < quoted, 'blank launch, wait, then the URL launch in that order');
  } finally {
    computers.bash = savedBash;
    computers.screenshot = savedScreenshot;
    computers.getComputer = savedGetComputer;
    computers.getScreen = savedGetScreen;
  }
});

test('pageCaptcha returns null when the bash call throws or prints non-JSON', async () => {
  seedUser('u_cap3', 'bot_3', 'Scout');
  const t = now();
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run('u_cap3', 'c_cap', 'running', t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run('bot_3', 'u_cap3', 'screen-1', t);
  const savedBash = computers.bash;
  const savedGetComputer = computers.getComputer;
  const savedGetScreen = computers.getScreen;
  computers.getComputer = async (id: string) => ({ id, name: id, status: 'running', resolution: '1280x800x24', asleep: null });
  computers.getScreen = async () => ({ id: 'screen-1', display: ':1', width: 1280, height: 800, default: false });
  try {
    const ctx: ToolCtx = { userId: 'u_cap3', botId: 'bot_3', enqueueBotMessage: () => {}, depth: 0 };
    computers.bash = async () => {
      throw new Error('box unreachable');
    };
    assert.equal(await pageCaptcha(ctx), null);
    computers.bash = async () => ({ success: true, output: 'curl: (7) failed', exit_code: 0 });
    assert.equal(await pageCaptcha(ctx), null);
  } finally {
    computers.bash = savedBash;
    computers.getComputer = savedGetComputer;
    computers.getScreen = savedGetScreen;
  }
});

function seedScreen(userId: string, botId: string, screenId: string, status = 'running') {
  const t = now();
  db.prepare('INSERT OR REPLACE INTO computers(user_id,computer_id,status,updated_at) VALUES (?,?,?,?)').run(userId, `c_${userId}`, status, t);
  db.prepare('INSERT OR REPLACE INTO screens(bot_id,user_id,screen_id,last_used_at) VALUES (?,?,?,?)').run(botId, userId, screenId, t);
}

const CLEAR_PAGE = JSON.stringify([{ id: '1', type: 'page', title: 'Home', url: 'https://example.com/' }]);

test('probePage distinguishes clear, captcha and unknown', async () => {
  seedUser('u_probe', 'bot_p', 'Scout');
  seedScreen('u_probe', 'bot_p', 'screen-p');
  const savedBash = computers.bash;
  try {
    const ctx: ToolCtx = { userId: 'u_probe', botId: 'bot_p', enqueueBotMessage: () => {}, depth: 0 };
    computers.bash = async () => ({ success: true, output: 'NOFILE', exit_code: 0 });
    assert.equal((await probePage(ctx)).state, 'unknown');
    computers.bash = async () => ({ success: true, output: '[]', exit_code: 0 });
    assert.equal((await probePage(ctx)).state, 'unknown');
    computers.bash = async () => {
      throw new Error('box unreachable');
    };
    assert.equal((await probePage(ctx)).state, 'unknown');
    computers.bash = async () => ({ success: true, output: CLEAR_PAGE, exit_code: 0 });
    assert.equal((await probePage(ctx)).state, 'clear');
    computers.bash = async () => ({ success: true, output: JSON.stringify([{ id: '1', type: 'page', title: 'Just a moment...', url: 'https://x.com/' }]), exit_code: 0 });
    assert.equal((await probePage(ctx)).state, 'captcha');
  } finally {
    computers.bash = savedBash;
  }
});

test('the watcher resumes only after two consecutive clear probes', async () => {
  seedUser('u_w1', 'bot_w1', 'Scout');
  seedScreen('u_w1', 'bot_w1', 'screen-w1');
  const savedBash = computers.bash;
  const enqueued: string[] = [];
  setCaptchaEnqueueForTest((b, text) => enqueued.push(text));
  try {
    const ctx: ToolCtx = { userId: 'u_w1', botId: 'bot_w1', enqueueBotMessage: () => {}, depth: 0 };
    computers.bash = async () => ({ success: true, output: CLEAR_PAGE, exit_code: 0 });
    await handOff(ctx, 'a Cloudflare check');
    await captchaTick(ctx, 'example.com');
    assert.equal(enqueued.length, 0, 'one clear must not resume');
    await captchaTick(ctx, 'example.com');
    assert.equal(enqueued.length, 1, JSON.stringify(enqueued));
    assert.ok(enqueued[0].includes('is gone'), enqueued[0]);
    assert.equal(captchaAwaiting('bot_w1'), null);
  } finally {
    setCaptchaEnqueueForTest(null);
    computers.bash = savedBash;
    clearCaptchaWait('bot_w1');
  }
});

test('an unknown probe resets the consecutive-clear count', async () => {
  seedUser('u_w2', 'bot_w2', 'Scout');
  seedScreen('u_w2', 'bot_w2', 'screen-w2');
  const savedBash = computers.bash;
  const enqueued: string[] = [];
  setCaptchaEnqueueForTest((b, text) => enqueued.push(text));
  try {
    const ctx: ToolCtx = { userId: 'u_w2', botId: 'bot_w2', enqueueBotMessage: () => {}, depth: 0 };
    await handOff(ctx, 'a Cloudflare check');
    computers.bash = async () => ({ success: true, output: CLEAR_PAGE, exit_code: 0 });
    await captchaTick(ctx, 'example.com'); // clear -> 1
    computers.bash = async () => ({ success: true, output: '[]', exit_code: 0 });
    await captchaTick(ctx, 'example.com'); // unknown -> reset
    computers.bash = async () => ({ success: true, output: CLEAR_PAGE, exit_code: 0 });
    await captchaTick(ctx, 'example.com'); // clear -> 1, still waiting
    assert.equal(enqueued.length, 0, JSON.stringify(enqueued));
    await captchaTick(ctx, 'example.com'); // clear -> 2, resume
    assert.equal(enqueued.length, 1, JSON.stringify(enqueued));
  } finally {
    setCaptchaEnqueueForTest(null);
    computers.bash = savedBash;
    clearCaptchaWait('bot_w2');
  }
});

test('the watcher stops for a deleted bot or a non-running computer, with no enqueue', async () => {
  const enqueued: string[] = [];
  setCaptchaEnqueueForTest((b, text) => enqueued.push(text));
  try {
    seedUser('u_w3', 'bot_w3', 'Scout');
    seedScreen('u_w3', 'bot_w3', 'screen-w3');
    const ctx: ToolCtx = { userId: 'u_w3', botId: 'bot_w3', enqueueBotMessage: () => {}, depth: 0 };
    await handOff(ctx, 'an image CAPTCHA');
    db.prepare('DELETE FROM bots WHERE id=?').run('bot_w3');
    assert.equal(await captchaTick(ctx, 'example.com'), false);
    assert.equal(enqueued.length, 0);
    assert.equal(captchaAwaiting('bot_w3'), null);

    seedUser('u_w4', 'bot_w4', 'Scout');
    seedScreen('u_w4', 'bot_w4', 'screen-w4', 'suspended');
    const ctx4: ToolCtx = { userId: 'u_w4', botId: 'bot_w4', enqueueBotMessage: () => {}, depth: 0 };
    await handOff(ctx4, 'an image CAPTCHA');
    assert.equal(await captchaTick(ctx4, 'example.com'), false);
    assert.equal(enqueued.length, 0);
    assert.equal(captchaAwaiting('bot_w4'), null);
  } finally {
    setCaptchaEnqueueForTest(null);
    clearCaptchaWait('bot_w3');
    clearCaptchaWait('bot_w4');
  }
});

test('interrupt clears an existing captcha wait', async () => {
  seedUser('u_int', 'bot_int', 'Scout');
  const ctx: ToolCtx = { userId: 'u_int', botId: 'bot_int', enqueueBotMessage: () => {}, depth: 0 };
  await handOff(ctx, 'an image CAPTCHA');
  assert.ok(captchaAwaiting('bot_int'));
  interrupt('bot_int');
  assert.equal(captchaAwaiting('bot_int'), null);
});

test('checkAfterAction skips a DataDome block page instead of handing it to the user', async () => {
  seedUser('u_block', 'bot_block', 'Blocky');
  seedScreen('u_block', 'bot_block', 'screen-b');
  const ctx: ToolCtx = { userId: 'u_block', botId: 'bot_block', depth: 0, enqueueBotMessage: () => {} };
  const savedBash = computers.bash;
  const blockPage = JSON.stringify([
    { id: '1', type: 'page', title: 'shop', url: 'https://shop.example.com/' },
    { id: '2', type: 'iframe', parentId: '1', title: '', url: 'https://geo.captcha-delivery.com/captcha/?initialCid=1&t=bv' },
  ]);
  try {
    computers.bash = async () => ({ success: true, output: blockPage, exit_code: 0 });
    const before = listRows('bot_block').length;
    let retakes = 0;
    const res = await checkAfterAction(ctx, { output: 'clicked' }, async () => { retakes++; return { output: 'fresh screenshot' }; });
    assert.equal(retakes, 1);
    assert.ok(!res.endTurn, 'the turn goes on');
    assert.match(JSON.stringify(res.output), /skip this site/);
    assert.equal(captchaAwaiting('bot_block'), null, 'no wait on the user');
    assert.equal(listRows('bot_block').length, before, 'no handoff message posted');
  } finally {
    computers.bash = savedBash;
    clearCaptchaWait('bot_block');
  }
});
