import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rotateClientKey, setClientKeyRole } from '../src/config-ops.js';
import { telegramConfig, telegramFor, userForTelegram } from '../src/telegram-config.js';

// proxy.telegram, and clientKeys[].telegramId: which Telegram account is which user.

const GOOD = { enabled: true, tokenFile: '/run/token', chatId: -100, timeZone: 'Asia/Tokyo' };

test('only a literal true switches the bot on', () => {
  assert.equal(telegramConfig(GOOD).enabled, true);
  for (const enabled of ['true', 1, undefined]) assert.equal(telegramConfig({ ...GOOD, enabled }).enabled, false);
  assert.equal(telegramConfig(undefined).enabled, false);
});

test('settings are read as given, with the public Bot API by default', () => {
  assert.deepEqual(telegramConfig(GOOD), {
    enabled: true, tokenFile: '/run/token', chatId: -100, timeZone: 'Asia/Tokyo', apiBase: 'https://api.telegram.org', problem: null,
  });
  assert.equal(telegramConfig({ ...GOOD, apiBase: 'http://127.0.0.1:1/' }).apiBase, 'http://127.0.0.1:1', 'no trailing slash');
});

test('a missing token file or chat is a problem, not a crash', () => {
  assert.equal(telegramConfig({ ...GOOD, tokenFile: ' ' }).problem, 'proxy.telegram.tokenFile is not set');
  for (const chatId of [undefined, 'team', 0, 1.5]) {
    assert.equal(telegramConfig({ ...GOOD, chatId }).problem, 'proxy.telegram.chatId is not a number');
  }
  const typed = telegramConfig({ ...GOOD, chatId: '-5' });
  assert.equal(typed.chatId, -5);
  assert.equal(typed.problem, null);
});

test('an unknown time zone falls back to UTC', () => {
  assert.equal(telegramConfig({ ...GOOD, timeZone: 'Mars/Base' }).timeZone, 'UTC');
  assert.equal(telegramConfig({ ...GOOD, timeZone: undefined }).timeZone, 'UTC');
});

test('a Telegram account finds its user, and a user their account', () => {
  const proxy = {
    clientKeys: [
      { name: 'alice', key: 'a', telegramId: 11 },
      { name: ' bob ', key: 'b', telegramId: '22' },
      { name: 'bob', key: 'b2' },
      { name: 'carol', key: 'c', telegramId: 33 },
      { name: 'dave', key: 'd', telegramId: 33 },
      { name: 'erin', key: 'e' },
    ],
  };
  assert.equal(userForTelegram(proxy, 11), 'alice');
  assert.equal(userForTelegram(proxy, 22), 'bob');
  assert.equal(userForTelegram(proxy, 99), null);
  assert.equal(userForTelegram(proxy, 33), null, 'an account listed under two users is neither');
  assert.equal(telegramFor(proxy, 'bob'), 22);
  assert.equal(telegramFor(proxy, 'erin'), null);
  assert.equal(userForTelegram(undefined, 11), null);
  assert.equal(userForTelegram({ clientKeys: [{ name: 'x', key: 'k', telegramId: null }] }, 0), null);
});

test('a role change and a key rotation keep telegramId', () => {
  const config = { proxy: { apiKey: 'shared', clientKeys: [{ name: 'bob', key: 'old', telegramId: 22 }] } };
  setClientKeyRole(config, 'bob', 'readonly');
  rotateClientKey(config, { name: 'bob', key: 'old' });
  assert.equal(config.proxy.clientKeys[0].telegramId, 22);
});
