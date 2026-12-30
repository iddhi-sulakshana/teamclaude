import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beginPastedCodeLogin } from '../src/oauth.js';
import { OwnerLogins, readPaste } from '../src/telegram-logins.js';

// Sign-in links handed out in a group: each is for one person and one seat,
// and only that person's paste finishes it.

const CODE = 'K1SzTVpXIAiVME9Sq3G2q0vVKpzXEPDZEvwMx5CqhcE0zDdj';
const STATE = 'ZmH6wuJ6q1QVqv_4mv7vAukh7wiK0O-EWydkKrtLLLU';

const OWNS = () => true;

function setup(answers = []) {
  const calls = [];
  const clock = { now: 1_000_000 };
  const logins = new OwnerLogins({
    begin: beginPastedCodeLogin,
    finish: async (pending, code, seat) => { calls.push({ state: pending.state, verifier: pending.codeVerifier, code, seat }); return answers.shift() ?? 'ok'; },
    now: () => clock.now,
  });
  const open = (user, seat) => new URL(logins.start(user, seat).url).searchParams.get('state');
  return { logins, calls, clock, open };
}

test('a code is read bare, inside other text, and from a callback link', () => {
  const expected = { kind: 'code', code: CODE, state: STATE };
  assert.deepEqual(readPaste(`${CODE}#${STATE}`), expected);
  assert.deepEqual(readPaste(`here: ${CODE}#${STATE} thanks`), expected);
  assert.deepEqual(readPaste(`\`${CODE}#${STATE}\`\n`), expected);
  for (const host of ['console.anthropic.com', 'platform.claude.com']) {
    assert.deepEqual(readPaste(`https://${host}/oauth/code/callback?code=${CODE}&state=${STATE}`), expected);
    assert.deepEqual(readPaste(`this? https://${host}/oauth/code/callback?state=${STATE}&code=${CODE}`), expected);
    for (const [before, after] of [['', '.'], ['', ','], ['(', ')'], ['[', ']'], ["'", "'"], ['*', '*'], ['', '…']]) {
      const link = `https://${host}/oauth/code/callback`;
      assert.deepEqual(readPaste(`${before}${link}?code=${CODE}&state=${STATE}${after}`), expected, after);
      assert.deepEqual(readPaste(`${before}${link}?state=${STATE}&code=${CODE}${after}`), expected, after);
    }
  }
});

test('ordinary chat is nothing', () => {
  for (const text of [
    '', 'fix #1234', 'see https://github.com/x/y#readme', `${CODE}#short`, `short#${STATE}`, CODE,
    `https://example.com/oauth/code/callback?code=${CODE}&state=${STATE}`,
    `https://console.anthropic.com/oauth/code/callback?code=${CODE}&state=${STATE}x`,
    'https://console.anthropic.com/oauth/code/callback', 'https://claude.ai/oauth/authorize?code=true&state=' + STATE,
  ]) assert.equal(readPaste(text), null, text);
});

test('an email sign-in link is recognised, and nothing of it is kept', () => {
  assert.deepEqual(readPaste('https://claude.ai/magic-link#ce4c188545cd5750d8b4b7baf51d0f77:cmF2aW5kdUA='), { kind: 'email-link' });
  assert.deepEqual(readPaste('is it this https://claude.ai/magic-link#abc:def ?'), { kind: 'email-link' });
});

test("a paste finishes its owner's login, with the verifier that never left the server", async () => {
  const { logins, calls, open } = setup();
  const state = open('bob', 'bob@x');
  assert.deepEqual(await logins.finish('bob', { code: CODE, state }, OWNS), { result: 'ok', seat: 'bob@x' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].seat, 'bob@x');
  assert.equal(calls[0].code, CODE);
  assert.ok(calls[0].verifier);
});

test('a code pasted again after it worked is a repeat for its owner, and runs nothing', async () => {
  const { logins, calls, clock, open } = setup();
  const state = open('bob', 'bob@x');
  await logins.finish('bob', { code: CODE, state }, OWNS);
  open('carol', 'carol@x');
  assert.deepEqual(await logins.finish('bob', { code: CODE, state }, OWNS), { result: 'repeat', seat: 'bob@x' });
  assert.equal((await logins.finish('carol', { code: CODE, state }, OWNS)).result, 'not-yours');
  assert.equal(calls.length, 1);
  clock.now += 15 * 60 * 1000;
  assert.equal((await logins.finish('bob', { code: CODE, state }, OWNS)).result, 'lapsed');
});

test('a link is no good once its seat has another owner', async () => {
  const { logins, calls, open } = setup();
  const state = open('bob', 'bob@x');
  const asked = [];
  assert.deepEqual(await logins.finish('bob', { code: CODE, state }, seat => { asked.push(seat); return false; }), { result: 'not-yours', seat: null });
  assert.deepEqual(asked, ['bob@x']);
  assert.equal(calls.length, 0);
  assert.equal((await logins.finish('bob', { code: CODE, state }, OWNS)).result, 'lapsed', 'and stays dead');
});

test("a new link replaces the same person's earlier one, and nobody else's", async () => {
  const { logins, open } = setup();
  const first = open('bob', 'bob@x');
  const carol = open('carol', 'carol@x');
  const second = open('bob', 'bob@x');
  assert.deepEqual(await logins.finish('bob', { code: CODE, state: first }, OWNS), { result: 'lapsed', seat: null });
  assert.equal((await logins.finish('carol', { code: CODE, state: carol }, OWNS)).result, 'ok');
  assert.equal((await logins.finish('bob', { code: CODE, state: second }, OWNS)).result, 'ok');
});

test("someone else's paste is refused and costs no attempt", async () => {
  const { logins, calls, open } = setup();
  const state = open('bob', 'bob@x');
  for (let i = 0; i < 6; i++) {
    assert.deepEqual(await logins.finish('carol', { code: CODE, state }, OWNS), { result: 'not-yours', seat: null });
  }
  assert.equal(calls.length, 0);
  assert.equal((await logins.finish('bob', { code: CODE, state }, OWNS)).result, 'ok');
});

test('a second paste while the first is finishing is busy, and the login runs once', async () => {
  const { logins, calls, open } = setup();
  const state = open('bob', 'bob@x');
  const [first, second] = await Promise.all([
    logins.finish('bob', { code: CODE, state }, OWNS),
    logins.finish('bob', { code: CODE, state }, OWNS),
  ]);
  assert.equal(first.result, 'ok');
  assert.equal(second.result, 'busy');
  assert.equal(calls.length, 1);
});

test('a bad code keeps the link, up to five tries', async () => {
  const { logins, open } = setup(['bad-code', 'bad-code', 'bad-code', 'bad-code', 'bad-code']);
  const state = open('bob', 'bob@x');
  for (let i = 0; i < 5; i++) assert.deepEqual(await logins.finish('bob', { code: CODE, state }, OWNS), { result: 'bad-code', seat: 'bob@x' });
  assert.equal((await logins.finish('bob', { code: CODE, state }, OWNS)).result, 'lapsed');
});

test('after a wrong account or a failure the link is spent', async () => {
  for (const result of ['wrong-seat', 'failed']) {
    const { logins, open } = setup([result]);
    const state = open('bob', 'bob@x');
    assert.deepEqual(await logins.finish('bob', { code: CODE, state }, OWNS), { result, seat: 'bob@x' });
    assert.equal((await logins.finish('bob', { code: CODE, state }, OWNS)).result, 'lapsed');
  }
});

test('a link lapses after 15 minutes', async () => {
  const { logins, clock } = setup();
  const link = logins.start('bob', 'bob@x');
  assert.equal(link.expiresAt - clock.now, 15 * 60 * 1000);
  clock.now += 15 * 60 * 1000;
  const state = new URL(link.url).searchParams.get('state');
  assert.equal((await logins.finish('bob', { code: CODE, state }, OWNS)).result, 'lapsed');
});

test('a finish that throws frees the link and is a failure', async () => {
  const logins = new OwnerLogins({ begin: beginPastedCodeLogin, finish: async () => { throw new Error('boom'); } });
  const state = new URL(logins.start('bob', 'bob@x').url).searchParams.get('state');
  assert.deepEqual(await logins.finish('bob', { code: CODE, state }, OWNS), { result: 'failed', seat: 'bob@x' });
});
