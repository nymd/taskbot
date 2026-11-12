import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validAlias,
  toAccount,
  pickAccount,
  planConnect,
  innerToolCalls,
  describeAccounts,
  toolkitForTrigger,
  MAX_ACCOUNTS_PER_TOOLKIT,
} from '../src/app-accounts.js';
import type { AppAccount } from '../src/types.js';

test('validAlias', () => {
  for (const ok of ['work', 'main-2', 'a_b']) assert.equal(validAlias(ok), true, ok);
  for (const bad of ['Work', '-x', '', 'a b', 'a'.repeat(33), 5]) assert.equal(validAlias(bad), false, String(bad));
});

test('toAccount copies only safe fields', () => {
  const item = {
    id: 'ca_1',
    toolkit: { slug: 'Gmail' },
    alias: '',
    status: 'ACTIVE',
    wordId: 'w1',
    data: { note: 'secret-ish' },
    state: { val: { access_token: 'secret', refresh_token: 'r', displayName: 'a@b.c' } },
  };
  assert.deepStrictEqual(toAccount(item), { id: 'ca_1', toolkit: 'gmail', alias: null, status: 'ACTIVE', displayName: 'a@b.c' });
  const withDate = toAccount({ ...item, createdAt: '2026-01-02T00:00:00Z' });
  assert.deepStrictEqual(withDate, { id: 'ca_1', toolkit: 'gmail', alias: null, status: 'ACTIVE', displayName: 'a@b.c', createdAt: '2026-01-02T00:00:00Z' });
  assert.ok(!JSON.stringify(withDate).includes('secret'));
});

const acct = (id: string, toolkit: string, alias: string | null, status = 'ACTIVE'): AppAccount => ({ id, toolkit, alias, status });

test('pickAccount', () => {
  const work = acct('ca_work', 'gmail', 'work');
  const personal = acct('ca_personal', 'gmail', 'personal');
  const old = acct('ca_old', 'gmail', 'old', 'EXPIRED');
  const cal = acct('ca_cal', 'googlecalendar', 'work');
  const accounts = [work, personal, old, cal];
  assert.equal(pickAccount(accounts, 'gmail', 'WORK'), 'ca_work');
  assert.equal(pickAccount(accounts, 'gmail', 'ca_personal'), 'ca_personal');
  assert.throws(
    () => pickAccount(accounts, 'gmail'),
    (e: Error) => e.message === 'Several gmail accounts are connected (work, personal); say which one with account.',
  );
  assert.throws(
    () => pickAccount(accounts, 'gmail', '   '),
    (e: Error) => e.message === 'Several gmail accounts are connected (work, personal); say which one with account.',
  );
  assert.throws(
    () => pickAccount(accounts, 'gmail', 'old'),
    (e: Error) => e.message.startsWith('No gmail account "old". Connected: work, personal'),
  );
  assert.equal(pickAccount(accounts, 'googlecalendar'), 'ca_cal');
  assert.equal(pickAccount(accounts, 'github'), undefined);
});

test('planConnect', () => {
  const gmail = (id: string, alias: string | null, status = 'ACTIVE'): AppAccount => acct(id, 'gmail', alias, status);

  // (a) no accounts, no alias
  assert.deepStrictEqual(planConnect([], 'gmail'), { relabel: [], remove: [] });

  // (b) one ACTIVE unlabeled gmail, no alias -> label required
  assert.deepStrictEqual(planConnect([gmail('ca_1', null)], 'gmail'), {
    relabel: [],
    remove: [],
    error: { status: 400, message: 'Give this account a label: gmail already has an account.' },
  });

  // (c) one ACTIVE unlabeled gmail, alias work -> relabel to main
  assert.deepStrictEqual(planConnect([gmail('ca_1', null)], 'gmail', 'work'), { relabel: [{ id: 'ca_1', alias: 'main' }], remove: [] });

  // (d) ACTIVE main + ACTIVE unlabeled, alias work -> unlabeled gets main-2
  assert.deepStrictEqual(planConnect([gmail('ca_1', 'main'), gmail('ca_2', null)], 'gmail', 'work'), {
    relabel: [{ id: 'ca_2', alias: 'main-2' }],
    remove: [],
  });

  // (e) ACTIVE unlabeled, alias main -> relabel to main-2
  assert.deepStrictEqual(planConnect([gmail('ca_1', null)], 'gmail', 'main'), { relabel: [{ id: 'ca_1', alias: 'main-2' }], remove: [] });

  // (f) EXPIRED work, alias work -> labelled conflict
  assert.deepStrictEqual(planConnect([gmail('ca_1', 'work', 'EXPIRED')], 'gmail', 'work'), {
    relabel: [],
    remove: [],
    error: { status: 409, message: 'gmail already has an account labelled "work".' },
  });

  // (g) stale work accounts removed, active personal untouched, no relabel
  assert.deepStrictEqual(
    planConnect([gmail('ca_i', 'work', 'INITIALIZING'), gmail('ca_f', 'work', 'FAILED'), gmail('ca_a', 'personal')], 'gmail', 'work'),
    { relabel: [], remove: ['ca_i', 'ca_f'] },
  );

  // (h) 5 live accounts -> cap
  const five = Array.from({ length: MAX_ACCOUNTS_PER_TOOLKIT }, (_, i) => gmail(`ca_${i}`, `l${i}`));
  assert.deepStrictEqual(planConnect(five, 'gmail', 'x'), {
    relabel: [],
    remove: [],
    error: { status: 409, message: 'gmail already has 5 accounts.' },
  });

  // (i) invalid alias
  assert.deepStrictEqual(planConnect([], 'gmail', 'Bad Label'), {
    relabel: [],
    remove: [],
    error: { status: 400, message: 'Labels use a-z, 0-9, - and _ (max 32 characters).' },
  });

  // (j) other toolkits ignored
  assert.deepStrictEqual(planConnect([acct('ca_1', 'github', null), acct('ca_2', 'github', null, 'EXPIRED')], 'gmail'), { relabel: [], remove: [] });

  // (k) two ACTIVE unlabeled -> main then main-2 in list order
  assert.deepStrictEqual(planConnect([gmail('ca_1', null), gmail('ca_2', null)], 'gmail', 'work'), {
    relabel: [{ id: 'ca_1', alias: 'main' }, { id: 'ca_2', alias: 'main-2' }],
    remove: [],
  });

  // (l) ACTIVE main, alias main -> labelled conflict
  assert.deepStrictEqual(planConnect([gmail('ca_1', 'main')], 'gmail', 'main'), {
    relabel: [],
    remove: [],
    error: { status: 409, message: 'gmail already has an account labelled "main".' },
  });
});

test('innerToolCalls', () => {
  assert.deepStrictEqual(
    innerToolCalls('COMPOSIO_MULTI_EXECUTE_TOOL', {
      tools: [
        { tool_slug: 'GMAIL_SEND_EMAIL', arguments: {}, account: ' work ' },
        { tool_slug: 'GMAIL_FETCH_EMAILS', arguments: {} },
        { tool_slug: '' },
      ],
    }),
    [{ slug: 'GMAIL_SEND_EMAIL', account: 'work' }, { slug: 'GMAIL_FETCH_EMAILS' }],
  );
  assert.deepStrictEqual(innerToolCalls('COMPOSIO_SEARCH_TOOLS', { query: 'x' }), []);
  assert.deepStrictEqual(innerToolCalls('GMAIL_SEND_EMAIL', { to: 'a@b.c' }), [{ slug: 'GMAIL_SEND_EMAIL' }]);
  assert.deepStrictEqual(innerToolCalls('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: 'x' }), []);
});

test('describeAccounts', () => {
  assert.equal(
    describeAccounts([acct('ca_w', 'gmail', 'work'), acct('ca_p', 'gmail', 'personal'), acct('ca_c', 'googlecalendar', null), acct('ca_gh', 'github', null, 'EXPIRED')]),
    'gmail (accounts: work, personal), googlecalendar',
  );
  assert.equal(describeAccounts([acct('ca_old', 'gmail', 'old', 'EXPIRED'), acct('ca_new', 'gmail', 'new')]), 'gmail');
  assert.equal(describeAccounts([]), '');
});

test('toolkitForTrigger', () => {
  assert.equal(toolkitForTrigger('GOOGLE_CALENDAR_EVENT_CREATED', ['google', 'google_calendar']), 'google_calendar');
  assert.equal(toolkitForTrigger('GOOGLECALENDAR_EVENT_CREATED', ['googlecalendar']), 'googlecalendar');
  assert.equal(toolkitForTrigger('GMAIL_NEW_GMAIL_MESSAGE', []), 'gmail');
});
