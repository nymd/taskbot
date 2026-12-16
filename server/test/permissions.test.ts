import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { db, now } from '../src/db.js';
import { parseAddress, recipientsForAllow, recipientsMentioned, ruleDecision, permissionsApi } from '../src/permissions.js';
import { policyFor } from '../src/agent/tools.js';
import { initSubagents } from '../src/agent/subagents.js';

initSubagents();

// Each user id is unique to this file so rows seeded by other test files in the shared
// in-memory database can never leak a policy or a rule into these expectations.
function freshUser(tag: string): { userId: string; botId: string; hiddenBotId: string } {
  const userId = `upr_${tag}`;
  const botId = `bpr_${tag}`;
  const hiddenBotId = `bpr_${tag}_h`;
  const t = now();
  db.prepare('INSERT OR REPLACE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, `${userId}@example.test`, 'U', t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)').run(botId, userId, 'B', t, t);
  db.prepare('INSERT OR REPLACE INTO bots(id,user_id,name,created_at,updated_at,hidden) VALUES (?,?,?,?,?,?)').run(hiddenBotId, userId, 'BH', t, t, 1);
  db.prepare('DELETE FROM permission_rules WHERE user_id=?').run(userId);
  db.prepare('DELETE FROM policies WHERE user_id=?').run(userId);
  return { userId, botId, hiddenBotId };
}

function addRule(userId: string, slug: string, account: string, recipient: string, mode: string, unattended = false) {
  const id = `pr_${userId}_${slug}_${account}_${recipient}_${mode}_${unattended}_${Math.random().toString(36).slice(2)}`;
  db.prepare('INSERT INTO permission_rules(id,user_id,slug,account,recipient,mode,unattended,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, userId, slug, account, recipient, mode, unattended ? 1 : 0, now());
  return id;
}

after(() => {
  db.prepare("DELETE FROM permission_rules WHERE user_id LIKE 'upr_%'").run();
  db.prepare("DELETE FROM policies WHERE user_id LIKE 'upr_%'").run();
});

// ---------- parseAddress ----------

test('parseAddress accepts one bare address or display <addr>', () => {
  assert.equal(parseAddress('alice@x.test'), 'alice@x.test');
  assert.equal(parseAddress('Alice <alice@x.test>'), 'alice@x.test');
  assert.equal(parseAddress('  BOB@X.Test  '), 'bob@x.test');
});

test('parseAddress rejects anything with more than one address or stray punctuation', () => {
  assert.equal(parseAddress('<alice@x.test> evil@x.test'), null);
  assert.equal(parseAddress('"Alice <alice@x.test>" <evil@x.test>'), null);
  assert.equal(parseAddress('<alice@x.test><evil@x.test>'), null);
  assert.equal(parseAddress('alice@x.test\nevil@x.test'), null);
});

// ---------- recipientsForAllow ----------

test('recipientsForAllow: only destination keys, fully parsed; user_id must be me', () => {
  assert.deepEqual(recipientsForAllow({ recipient_email: 'alice@x.test' }), ['alice@x.test']);
  assert.deepEqual(recipientsForAllow({ to: 'alice@x.test, Bob <bob@x.test>', subject: 'hi', body: 'b', is_html: true }), ['alice@x.test', 'bob@x.test']);
  assert.deepEqual(recipientsForAllow({ to: ['alice@x.test'], user_id: 'me' }), ['alice@x.test']);
  assert.equal(recipientsForAllow({ to: 'alice@x.test', user_id: 'someone' }), null);
  assert.equal(recipientsForAllow({ message: { to: 'alice@x.test' } }), null, 'nested object');
  assert.equal(recipientsForAllow({ evil: 'alice@x.test' }), null, 'unknown key');
  assert.equal(recipientsForAllow({ to: 'nope' }), null);
  assert.equal(recipientsForAllow({ subject: 'hi' }), null, 'no recipient');
  assert.equal(recipientsForAllow(null), null);
  assert.equal(recipientsForAllow('alice@x.test'), null);
});

// ---------- recipientsMentioned ----------

test('recipientsMentioned walks the whole value', () => {
  assert.deepEqual(recipientsMentioned({ message: { bcc: 'Evil@X.test' } }), ['evil@x.test']);
  assert.deepEqual(recipientsMentioned({ a: ['x@y.test', { b: 'z@y.test' }] }), ['x@y.test', 'z@y.test']);
});

// ---------- ruleDecision: allow rules ----------

const sendCall = () => ({ tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { recipient_email: 'alice@x.test', subject: 'hi' } }] });

test('an always_allow rule allows a well-formed batch to exactly its recipient', () => {
  const u = freshUser('allow');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', 'alice@x.test', 'always_allow');
  const r = ruleDecision(u.userId, 'user', 'COMPOSIO_MULTI_EXECUTE_TOOL', sendCall());
  assert.equal(r?.decision, 'allow');
  const viaPolicy = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', sendCall(), { origin: 'user', botId: u.botId });
  assert.equal(viaPolicy.decision, 'allow');
});

test('any extra recipient, unknown key, nested object or unrelated topic is not allowed', () => {
  const u = freshUser('narrow');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', 'alice@x.test', 'always_allow');
  for (const args of [
    { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { recipient_email: 'alice@x.test', bcc: 'evil@x.test' } }] },
    { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { recipient_email: 'alice@x.test', email_address: 'evil@x.test' } }] },
    { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { message: { bcc: 'evil@x.test' } } }] },
    { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { topic: 'alice@x.test' } }] },
  ]) {
    const r = ruleDecision(u.userId, 'user', 'COMPOSIO_MULTI_EXECUTE_TOOL', args);
    assert.notEqual(r?.decision, 'allow', JSON.stringify(args));
  }
});

test('a malformed batch never allows: { tools: [] } and a direct call', () => {
  const u = freshUser('malformed');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', 'alice@x.test', 'always_allow');
  assert.equal(ruleDecision(u.userId, 'user', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [] }), null);
  assert.equal(policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [] }, { origin: 'user', botId: u.botId }).decision, 'allow');
  const direct = policyFor(u.userId, 'GMAIL_SEND_EMAIL', { recipient_email: 'alice@x.test' }, { origin: 'user', botId: u.botId });
  assert.equal(direct.decision, 'ask', 'a direct call is never well-formed for allow');
});

// ---------- ruleDecision: block and ask rules ----------

test('a blocked rule blocks even with a slugless item, an extra list key, or a lowercase slug', () => {
  const u = freshUser('blk');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', '*', 'blocked');
  for (const args of [
    { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }, {}] },
    { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }], actions: [] },
    { tools: [{ tool_slug: 'gmail_send_email' }] },
  ]) {
    assert.equal(ruleDecision(u.userId, 'user', 'COMPOSIO_MULTI_EXECUTE_TOOL', args)?.decision, 'block', JSON.stringify(args));
    assert.equal(policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', args, { origin: 'user', botId: u.botId }).decision, 'block', JSON.stringify(args));
  }
});

test('a blocked rule for a mixed-case recipient blocks a call to that address', () => {
  const u = freshUser('mixcase');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', 'Evil@X.test', 'blocked');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { to: 'evil@x.test' } }] }, { origin: 'user', botId: u.botId });
  assert.equal(r.decision, 'block');
  assert.deepEqual(recipientsMentioned({ to: 'evil@x.test' }), ['evil@x.test']);
});

test('a needs_approval rule in a batch asks and the title names the item', () => {
  const u = freshUser('ask');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', '*', 'needs_approval');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }, { tool_slug: 'GMAIL_SEND_EMAIL' }] }, { origin: 'user', botId: u.botId });
  assert.equal(r.decision, 'ask');
  assert.ok(r.title.toLowerCase().includes('send'), r.title);
  assert.ok(r.keys.includes('GMAIL_SEND_EMAIL'), r.keys.join(','));
});

test('a rule ask names every item of the call', () => {
  const u = freshUser('union');
  addRule(u.userId, 'X_FETCH_THING', '*', '*', 'needs_approval');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'X_FETCH_THING' }, { tool_slug: 'GMAIL_DELETE_MESSAGE' }] }, { origin: 'user', botId: u.botId });
  assert.equal(r.decision, 'ask');
  assert.ok(r.title.toLowerCase().includes('delete'), r.title);
  assert.ok(r.title.toLowerCase().includes('fetch'), r.title);
  assert.ok(!r.title.includes(': '), 'the joined title must not contain ": ": the card would render only part of it');
  const rendered = r.title.split(': ')[1] ?? r.title;
  assert.ok(rendered.toLowerCase().includes('delete'), rendered);
  assert.ok(rendered.toLowerCase().includes('fetch'), rendered);
});

test('a block rule with account * blocks an item with an explicit account; a recipient rule matches parenthesized forms', () => {
  const u = freshUser('acct');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', '*', 'blocked');
  assert.equal(policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', account: 'work' }] }, { origin: 'user', botId: u.botId }).decision, 'block');
  db.prepare('DELETE FROM permission_rules WHERE user_id=?').run(u.userId);
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', 'evil@x.test', 'blocked');
  const r = ruleDecision(u.userId, 'user', 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { to: '(evil@x.test)' } }] });
  assert.equal(r?.decision, 'block');
});

// ---------- self origin ----------

test('self: an allow rule needs unattended; unattended on a hidden bot stays block', () => {
  const u = freshUser('self');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', 'alice@x.test', 'always_allow', false);
  const asks = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', sendCall(), { origin: 'self', botId: u.botId });
  assert.equal(asks.decision, 'ask');
  db.prepare('DELETE FROM permission_rules WHERE user_id=?').run(u.userId);
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', 'alice@x.test', 'always_allow', true);
  const allows = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', sendCall(), { origin: 'self', botId: u.botId });
  assert.equal(allows.decision, 'allow');
  const hidden = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', sendCall(), { origin: 'self', botId: u.hiddenBotId });
  assert.equal(hidden.decision, 'block');
});

// ---------- legacy blocked policies beat rules ----------

test('a legacy blocked policy row beats an allow rule, including lowercase slug and account rows', () => {
  const u = freshUser('legacy');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', 'alice@x.test', 'always_allow');
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(u.userId, 'GMAIL_SEND_EMAIL', 'blocked');
  const viaRow = policyFor(u.userId, 'GMAIL_SEND_EMAIL', { recipient_email: 'alice@x.test' }, { origin: 'user', botId: u.botId });
  assert.equal(viaRow.decision, 'block');
  const viaCall = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'gmail_send_email', arguments: { recipient_email: 'alice@x.test' } }] }, { origin: 'user', botId: u.botId });
  assert.equal(viaCall.decision, 'block', 'the row is looked up again over the lowercased call slug');
  db.prepare('DELETE FROM policies WHERE user_id=?').run(u.userId);
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(u.userId, 'GMAIL_SEND_EMAIL@work', 'blocked');
  const omitted = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', arguments: { recipient_email: 'alice@x.test' } }] }, { origin: 'user', botId: u.botId });
  assert.equal(omitted.decision, 'block', 'an account-scoped row blocks when the account is omitted');
  const idAccount = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', account: 'ca_123', arguments: { recipient_email: 'alice@x.test' } }] }, { origin: 'user', botId: u.botId });
  assert.equal(idAccount.decision, 'block');
});

// ---------- review round 1: card titles, keys, wider blocked rows, hidden bots ----------

test('the approval card renders the full joined title in both batch orders (finding 1)', () => {
  const u = freshUser('cardtitle');
  addRule(u.userId, 'X_FETCH_THING', '*', '*', 'needs_approval');
  for (const tools of [
    [{ tool_slug: 'X_FETCH_THING' }, { tool_slug: 'GMAIL_DELETE_MESSAGE' }],
    [{ tool_slug: 'GMAIL_DELETE_MESSAGE' }, { tool_slug: 'X_FETCH_THING' }],
  ]) {
    const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools }, { origin: 'user', botId: u.botId });
    assert.equal(r.decision, 'ask');
    // The exact expression loop.ts uses to render the non-self card title.
    const rendered = r.title.split(': ')[1] ?? r.title;
    assert.ok(rendered.toLowerCase().includes('delete'), rendered);
    assert.ok(rendered.toLowerCase().includes('fetch'), rendered);
  }
});

test('self rule ask: the union names every failing item, keys stay empty (finding 2)', () => {
  const u = freshUser('selfunion');
  addRule(u.userId, 'X_FETCH_THING', '*', '*', 'needs_approval');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'X_FETCH_THING' }, { tool_slug: 'GMAIL_DELETE_MESSAGE' }] }, { origin: 'self', botId: u.botId });
  assert.equal(r.decision, 'ask');
  assert.deepEqual(r.keys, [], 'the self base ask has no keys and the rule may not add any');
  assert.ok(r.title.toLowerCase().includes('delete'), r.title);
  assert.ok(r.title.toLowerCase().includes('fetch'), r.title);
  const rendered = r.title.split(': ')[1] ?? r.title;
  assert.ok(rendered.toLowerCase().includes('delete'), rendered);
  assert.ok(rendered.toLowerCase().includes('fetch'), rendered);
});

test('a rule ask adds no keys, so "always allow" never writes over-broad rows (finding 3)', () => {
  const u = freshUser('rulekeys');
  // Every write item keeps its own base key (with its original casing); a rule never adds keys of its own,
  // so "always allow" on the card can only ever write the rows today's policy logic would have produced.
  addRule(u.userId, 'GMAIL_DELETE_MESSAGE', '*', '*', 'needs_approval');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'gmail_fetch_emails' }, { tool_slug: 'GMAIL_DELETE_MESSAGE' }] }, { origin: 'user', botId: u.botId });
  assert.equal(r.decision, 'ask');
  assert.deepEqual(r.keys, ['GMAIL_DELETE_MESSAGE'], 'only the base policy keys, in original casing, with no rule-added keys');
  // A blocked row on any list-key item the rule ask might hide over it is still a block.
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(u.userId, 'GMAIL_DELETE_MESSAGE', 'blocked');
  const blocked = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'gmail_fetch_emails' }, { tool_slug: 'GMAIL_DELETE_MESSAGE' }] }, { origin: 'user', botId: u.botId });
  assert.equal(blocked.decision, 'block', 'a blocked row hidden by the rule ask is still a block');
});

// ---------- review round 2 ----------

test('rule ask: the base needs_approval item does not hide other batch items (finding 1)', () => {
  const u = freshUser('cardboth');
  addRule(u.userId, 'X_FETCH_THING', '*', '*', 'needs_approval');
  const both = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'X_FETCH_OTHER' }, { tool_slug: 'X_FETCH_THING' }] }, { origin: 'user', botId: u.botId });
  assert.equal(both.decision, 'ask');
  assert.ok(!both.title.includes(': '), both.title);
  const rendered = both.title.split(': ')[1] ?? both.title;
  assert.ok(rendered.toLowerCase().includes('fetch other'), rendered);
  assert.ok(rendered.toLowerCase().includes('fetch thing'), rendered);
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(u.userId, 'GMAIL_DELETE_MESSAGE', 'always_allow');
  const withAllow = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_DELETE_MESSAGE' }, { tool_slug: 'X_FETCH_THING' }] }, { origin: 'user', botId: u.botId });
  assert.equal(withAllow.decision, 'ask');
  assert.ok(!withAllow.title.includes(': '), withAllow.title);
  const rendered2 = withAllow.title.split(': ')[1] ?? withAllow.title;
  assert.ok(rendered2.toLowerCase().includes('delete message'), rendered2);
  assert.ok(rendered2.toLowerCase().includes('fetch thing'), rendered2);
  const solo = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'X_FETCH_THING' }] }, { origin: 'self', botId: u.botId });
  assert.equal(solo.decision, 'ask');
  const rendered3 = solo.title.split(': ')[1] ?? solo.title;
  assert.ok(rendered3.toLowerCase().includes('fetch thing'), rendered3);
  assert.ok(!rendered3.toLowerCase().includes('composio'), rendered3);
});

// ---------- review round 3 ----------

test('a model-supplied slug containing ": " cannot break the card title (finding 1)', () => {
  const u = freshUser('colon');
  addRule(u.userId, 'X_FETCH_THING', '*', '*', 'needs_approval');
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(u.userId, 'GMAIL_DELETE_MESSAGE', 'always_allow');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_DELETE_MESSAGE' }, { tool_slug: 'X_FETCH_THING' }, { tool_slug: 'X_A: read a page' }] }, { origin: 'user', botId: u.botId });
  assert.equal(r.decision, 'ask');
  assert.ok(!r.title.includes(': '), r.title);
  // The exact expression loop.ts uses to render the non-self card title: split on the first ": ".
  const rendered = r.title.split(': ')[1] ?? r.title;
  assert.ok(rendered.toLowerCase().includes('delete message'), rendered);
  assert.ok(rendered.toLowerCase().includes('fetch thing'), rendered);
});

test('a blocked key behind the base ask is still a block, and ruleDecision still runs (finding 2)', () => {
  const u = freshUser('hiddenblocked');
  addRule(u.userId, 'B_SEND_THING', '*', '*', 'blocked');
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(u.userId, 'A_SEND', 'blocked');
  db.prepare('INSERT OR REPLACE INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(u.userId, 'A_SEND@work', 'needs_approval');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'A_SEND', account: 'work' }, { tool_slug: 'B_SEND_THING' }] }, { origin: 'user', botId: u.botId });
  assert.equal(r.decision, 'block');
});

test('discovery tools are never rule-scoped on the real path (finding 3)', () => {
  const u = freshUser('disc');
  addRule(u.userId, 'COMPOSIO_*', '*', '*', 'blocked');
  assert.equal(policyFor(u.userId, 'COMPOSIO_SEARCH_TOOLS', { search: 'gmail' }, { origin: 'user', botId: u.botId }).decision, 'allow');
});

test('block recipient matching uses the original item, not a rebuilt subset (finding 4)', () => {
  const u = freshUser('origitem');
  addRule(u.userId, 'DRIVE_*', '*', 'evil@x.test', 'blocked');
  const args = { tools: [{ tool_slug: 'DRIVE_SHARE', args: { to: 'evil@x.test' } }] };
  assert.equal(ruleDecision(u.userId, 'user', 'COMPOSIO_MULTI_EXECUTE_TOOL', args)?.decision, 'block');
  assert.equal(policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', args, { origin: 'user', botId: u.botId }).decision, 'block');
});

test('ruleDecision scopes direct Composio slugs and never allows them (finding 4)', () => {
  const u = freshUser('direct');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', 'alice@x.test', 'blocked');
  assert.equal(ruleDecision(u.userId, 'user', 'GMAIL_SEND_EMAIL', { recipient_email: 'alice@x.test' })?.decision, 'block');
  db.prepare('DELETE FROM permission_rules WHERE user_id=?').run(u.userId);
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', 'alice@x.test', 'needs_approval');
  const asked = policyFor(u.userId, 'GMAIL_SEND_EMAIL', { recipient_email: 'alice@x.test' }, { origin: 'user', botId: u.botId });
  assert.equal(asked.decision, 'ask');
  db.prepare('DELETE FROM permission_rules WHERE user_id=?').run(u.userId);
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', 'alice@x.test', 'always_allow');
  const direct = policyFor(u.userId, 'GMAIL_SEND_EMAIL', { recipient_email: 'alice@x.test' }, { origin: 'user', botId: u.botId });
  assert.notEqual(direct.decision, 'allow', 'a direct call is never well-formed for allow');
});

test('a recipient-scoped block survives unrelated emails and key mentions (finding 5)', () => {
  const u = freshUser('substr');
  addRule(u.userId, 'SLACK_SEND_MESSAGE_TO_USER', '*', '#general', 'blocked');
  const chan = policyFor(u.userId, 'SLACK_SEND_MESSAGE_TO_USER', { channel: '#general', text: 'ping bob@y.test' }, { origin: 'user', botId: u.botId });
  assert.equal(chan.decision, 'block');
  db.prepare('DELETE FROM permission_rules WHERE user_id=?').run(u.userId);
  addRule(u.userId, 'GRANT_ACCESS', '*', 'evil@x.test', 'blocked');
  const grants = policyFor(u.userId, 'GRANT_ACCESS', { grants: { 'evil@x.test': 'writer' }, note: 'from bob@y.test' }, { origin: 'user', botId: u.botId });
  assert.equal(grants.decision, 'block');
});

test('a non-string tool_slug still matches blocked rules via String() (finding 6)', () => {
  const u = freshUser('nonstring');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', '*', 'blocked');
  const args = { tools: [{ tool_slug: ['GMAIL_SEND_EMAIL'] }] };
  assert.equal(ruleDecision(u.userId, 'user', 'COMPOSIO_MULTI_EXECUTE_TOOL', args)?.decision, 'block');
  assert.equal(policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', args, { origin: 'user', botId: u.botId }).decision, 'block');
});

test('an allow rule on a ca_ item with no blocked rows stays allow (finding 7)', () => {
  const u = freshUser('caonly');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', 'alice@x.test', 'always_allow');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL', account: 'ca_123', arguments: { recipient_email: 'alice@x.test' } }] }, { origin: 'user', botId: u.botId });
  assert.equal(r.decision, 'allow', 'an item addressed by id must not hard-block when no SLUG@account row is blocked');
});

test('self + hidden bot: a rule ask stays block (finding 8)', () => {
  const u = freshUser('hiddenrule');
  addRule(u.userId, 'GMAIL_SEND_EMAIL', '*', '*', 'needs_approval');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }] }, { origin: 'self', botId: u.hiddenBotId });
  assert.equal(r.decision, 'block');
});

test('POST trims account and recipient, and rejects a lowercase COMPOSIO prefix (findings 9-11)', async () => {
  const u = freshUser('trim');
  const tok = `tok_${u.userId}`;
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(tok, u.userId, now(), now() + 86400_000);
  const post = async (body: unknown) => {
    const res = await permissionsApi.request('/', { method: 'POST', headers: { cookie: `grokbot_session=${tok}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const ok = await post({ slug: 'GMAIL_SEND_EMAIL', account: ' Work ', recipient: ' Alice@X.test ', mode: 'always_allow', unattended: false });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.rule.account, 'work');
  assert.equal(ok.body.rule.recipient, 'alice@x.test');
  const bad = await post({ slug: 'composio_x', account: '*', recipient: 'alice@x.test', mode: 'always_allow', unattended: true });
  assert.equal(bad.status, 400, 'the COMPOSIO check ignores case');
  const blank = await post({ slug: 'GMAIL_SEND_EMAIL', account: '   ', recipient: 'alice@x.test', mode: 'blocked', unattended: false });
  assert.equal(blank.status, 400, 'a whitespace-only account is empty after trim');
});

test('recipientsForAllow rejects non-string subject/body, non-boolean is_html and CR/LF subjects (finding 9)', () => {
  assert.equal(recipientsForAllow({ recipient_email: 'alice@x.test', subject: 5 }), null);
  assert.equal(recipientsForAllow({ recipient_email: 'alice@x.test', body: { text: 'hi' } }), null);
  assert.equal(recipientsForAllow({ recipient_email: 'alice@x.test', is_html: 'yes' }), null);
  assert.equal(recipientsForAllow({ recipient_email: 'alice@x.test', subject: 'a\nb' }), null);
  assert.equal(recipientsForAllow({ recipient_email: 'alice@x.test', subject: 'a\rb' }), null);
  assert.deepEqual(recipientsForAllow({ recipient_email: 'alice@x.test', subject: 're: hi', body: 'b', is_html: true }), ['alice@x.test']);
});

test('parseAddress rejects whitespace inside <...> and any non-ASCII (finding 10)', () => {
  assert.equal(parseAddress('Alice <ali ce@x.test>'), null);
  assert.equal(parseAddress('Alice <alice@x. test>'), null);
  assert.equal(parseAddress('alice@x.\u0442est'), null);
  assert.equal(parseAddress('Alice <al\u0439ce@x.test>'), null);
  assert.equal(parseAddress('Alice <alice@x.test>'), 'alice@x.test');
});

test('with no rules, policyFor matches the plain read/write behaviour', () => {
  const u = freshUser('empty');
  assert.equal(policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_FETCH_EMAILS' }] }, { origin: 'user', botId: u.botId }).decision, 'allow');
  assert.equal(policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }] }, { origin: 'user', botId: u.botId }).decision, 'ask');
  assert.equal(policyFor(u.userId, 'GMAIL_SEND_EMAIL', { recipient_email: 'alice@x.test' }, { origin: 'user', botId: u.botId }).decision, 'ask');
});

// ---------- routes ----------

test('GET lists only the session user rules; POST stores normalized values', async () => {
  const u = freshUser('api');
  const tok = `tok_${u.userId}`;
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(tok, u.userId, now(), now() + 86400_000);
  const call = (method: string, path: string, body?: unknown) =>
    permissionsApi.request(path, {
      method,
      headers: { cookie: `grokbot_session=${tok}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const created = await (await call('POST', '/', { slug: 'GMAIL_SEND_EMAIL', account: 'Work', recipient: 'Alice@X.test', mode: 'always_allow', unattended: false })).json() as any;
  assert.equal(created.rule.slug, 'GMAIL_SEND_EMAIL');
  assert.equal(created.rule.account, 'work');
  assert.equal(created.rule.recipient, 'alice@x.test');
  const list = await (await call('GET', '/')).json() as any;
  assert.ok(list.rules.some((r: any) => r.id === created.rule.id));
  assert.ok(list.rules.every((r: any) => r.slug === 'GMAIL_SEND_EMAIL'), 'only the session user rules are listed');
  const del = await call('DELETE', `/${created.rule.id}`);
  assert.deepEqual(await del.json(), { ok: true });
  assert.equal((await call('DELETE', `/${created.rule.id}`)).status, 404);
});

test('POST rejects bad input and dangerous always_allow rules', async () => {
  const u = freshUser('post');
  const tok = `tok_${u.userId}`;
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(tok, u.userId, now(), now() + 86400_000);
  for (const body of [
    { slug: 'gmail_send_email', account: '*', recipient: 'alice@x.test', mode: 'always_allow', unattended: true },
    { slug: 'COMPOSIO_X', account: '*', recipient: 'alice@x.test', mode: 'always_allow', unattended: true },
    { slug: 'GMAIL_*', account: '*', recipient: 'alice@x.test', mode: 'always_allow', unattended: true },
    { slug: 'GMAIL_SEND_EMAIL', account: '*', recipient: '*', mode: 'always_allow', unattended: true },
    { slug: 'GMAIL_SEND EMAIL', account: '*', recipient: 'alice@x.test', mode: 'blocked', unattended: true },
    { slug: '*_SEND', account: '*', recipient: 'alice@x.test', mode: 'blocked', unattended: true },
    { slug: 'GMAIL_SEND_EMAIL', account: '', recipient: 'alice@x.test', mode: 'blocked', unattended: true },
    { slug: 'GMAIL_SEND_EMAIL', account: '*', recipient: '', mode: 'blocked', unattended: true },
    { slug: 'GMAIL_SEND_EMAIL', account: '*', recipient: 'alice@x.test', mode: 'maybe', unattended: true },
    { slug: 'GMAIL_SEND_EMAIL', account: '*', recipient: 'alice@x.test', mode: 'blocked', unattended: 'yes' },
  ]) {
    const res = await permissionsApi.request('/', { method: 'POST', headers: { cookie: `grokbot_session=${tok}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status, 400, JSON.stringify(body) + ' -> ' + res.status);
  }
  const ok = await permissionsApi.request('/', { method: 'POST', headers: { cookie: `grokbot_session=${tok}`, 'content-type': 'application/json' }, body: JSON.stringify({ slug: 'GMAIL_*', account: '*', recipient: 'alice@x.test', mode: 'blocked', unattended: false }) });
  assert.equal(ok.status, 200, 'a wildcard slug is fine for blocked');
});

test('another user rule has no effect and cannot be deleted', async () => {
  const u = freshUser('iso');
  const other = freshUser('iso2');
  const tok = `tok_${u.userId}`;
  db.prepare('INSERT OR REPLACE INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(tok, u.userId, now(), now() + 86400_000);
  addRule(other.userId, 'GMAIL_SEND_EMAIL', '*', '*', 'blocked');
  const r = policyFor(u.userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }] }, { origin: 'user', botId: u.botId });
  assert.equal(r.decision, 'ask', 'another user block does not apply');
  const otherRuleId = (db.prepare('SELECT id FROM permission_rules WHERE user_id=?').get(other.userId) as any).id;
  const res = await permissionsApi.request(`/${otherRuleId}`, { method: 'DELETE', headers: { cookie: `grokbot_session=${tok}` } });
  assert.equal(res.status, 404);
  assert.ok(db.prepare('SELECT 1 FROM permission_rules WHERE id=?').get(otherRuleId), 'the other rule survives');
});
