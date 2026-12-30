import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramApi, TelegramError } from '../src/telegram-api.js';
import { startFakeTelegram } from '../test-helpers/fake-telegram.js';
import { closedPort } from '../test-helpers/spawn-server.js';

// The Bot API puts the token in the URL of every call, so an error that quotes
// the URL quotes the token. None may.

async function withFake(fn) {
  const fake = await startFakeTelegram();
  try {
    await fn(fake, new TelegramApi({ token: fake.token, apiBase: fake.apiBase }));
  } finally {
    await fake.stop();
  }
}

test('a call returns the result', async () => {
  await withFake(async (fake, api) => {
    assert.equal((await api.call('getMe')).username, 'test_bot');
    const message = await api.call('sendMessage', { chat_id: -5, text: 'hi' });
    assert.equal(message.chat.id, -5);
    assert.deepEqual(fake.messages(), [{ chat_id: -5, text: 'hi' }]);
  });
});

test("a refusal carries Telegram's code, wait and new chat ID", async () => {
  await withFake(async (fake, api) => {
    fake.failNext(429, { ok: false, error_code: 429, description: 'Too Many Requests: retry after 7', parameters: { retry_after: 7 } });
    const slow = await api.call('sendMessage', {}).then(() => null, e => e);
    assert.ok(slow instanceof TelegramError);
    assert.equal(slow.code, 429);
    assert.equal(slow.retryAfterMs, 7000);
    assert.equal(slow.migrateTo, null);
    assert.match(slow.message, /sendMessage.*Too Many Requests/);

    fake.failNext(400, { ok: false, error_code: 400, description: 'group chat was upgraded', parameters: { migrate_to_chat_id: -100123 } });
    const moved = await api.call('sendMessage', {}).then(() => null, e => e);
    assert.equal(moved.migrateTo, -100123);
    assert.equal(moved.retryAfterMs, null);
  });
});

test('no error ever contains the token', async () => {
  await withFake(async (fake, api) => {
    const secret = fake.token.split(':')[1];
    const fails = async (/** @type {Promise<any>} */ call) => {
      const err = await call.then(() => assert.fail('the call should fail'), e => e);
      assert.ok(err instanceof TelegramError, String(err));
      for (const text of [err.message, String(err.stack), String(err.cause), JSON.stringify(err)]) {
        assert.ok(!text.includes(secret), `quotes the token: ${text}`);
      }
      return err;
    };
    fake.failNext(400, { ok: false, description: `bad request: ${fake.apiBase}/bot${fake.token}/getMe` });
    assert.match((await fails(api.call('getMe'))).message, /\[token\]/);
    fake.failNext(502, `<html>bad gateway /bot${fake.token}/</html>`);
    assert.equal((await fails(api.call('getMe'))).code, 502);
    fake.failNext(200, 'null');
    await fails(api.call('getMe'));
    await fails(new TelegramApi({ token: fake.token, apiBase: `http://127.0.0.1:${await closedPort()}` }).call('getMe'));
    await fails(new TelegramApi({ token: fake.token, apiBase: 'not a url' }).call('getMe'));
    assert.match((await fails(api.call('getUpdates', { timeout: 30 }, { timeoutMs: 50 }))).message, /timed out/);
  });
});

test('a caller can end a call early', async () => {
  await withFake(async (fake, api) => {
    const stop = new AbortController();
    const call = api.call('getUpdates', { timeout: 30 }, { timeoutMs: 40_000, signal: stop.signal });
    await fake.until(() => fake.polls() === 1);
    stop.abort();
    await assert.rejects(call, TelegramError);
  });
});
