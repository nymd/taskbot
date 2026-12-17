import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pushSubject } from '../src/push.js';

const saved = process.env.PUSH_SUBJECT;

test.afterEach(() => {
  if (saved === undefined) delete process.env.PUSH_SUBJECT;
  else process.env.PUSH_SUBJECT = saved;
});

function setSubject(v: string | undefined): void {
  if (v === undefined) delete process.env.PUSH_SUBJECT;
  else process.env.PUSH_SUBJECT = v;
}

test('PUSH_SUBJECT set wins', () => {
  setSubject('https://ops.example.test/contact');
  assert.equal(pushSubject('https://srv.example.test'), 'https://ops.example.test/contact');
  setSubject('  mailto:ops@example.test  ');
  assert.equal(pushSubject('https://srv.example.test'), 'mailto:ops@example.test');
});

test('unset with an https serverUrl uses it', () => {
  setSubject(undefined);
  assert.equal(pushSubject('https://taskbot.example.test'), 'https://taskbot.example.test');
});

test('unset with a non-https serverUrl uses the local mailto', () => {
  setSubject(undefined);
  assert.equal(pushSubject('http://localhost:8770'), 'mailto:taskbot@localhost');
});

test('whitespace-only PUSH_SUBJECT counts as unset', () => {
  setSubject('   ');
  assert.equal(pushSubject('https://taskbot.example.test'), 'https://taskbot.example.test');
  assert.equal(pushSubject('http://localhost:8770'), 'mailto:taskbot@localhost');
});
