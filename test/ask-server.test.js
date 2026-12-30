import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { AskError } from '../src/ask.js';

// trustLoopback off: the test client is on loopback, and the exemption would
// otherwise let a key-less request through and prove nothing about the gate.
const proxyConfig = ask => ({
  apiKey: 'shared-key',
  trustLoopback: false,
  clientKeys: [
    { name: 'phone', key: 'phone-key', role: 'readonly' },
    { name: 'laptop', key: 'laptop-key' },
    { name: 'ops', key: 'ops-key', role: 'admin' },
    { name: 'gone', key: 'gone-key', disabled: true },
  ],
  ...(ask === undefined ? {} : { ask }),
});
const ON = { enabled: true, clients: ['phone', 'laptop', 'gone'] };
const ANSWER = { text: 'Red.', model: 'claude-served-1', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } };

async function withProxy(askSettings, hooks, fn) {
  const am = new AccountManager([{ name: 'acct', type: 'api_key', apiKey: 'sk-a' }], 0.98);
  const proxy = createProxyServer(am, { proxy: proxyConfig(askSettings) }, hooks);
  const port = await new Promise(resolve => proxy.listen(0, '127.0.0.1', () => resolve(proxy.address().port)));
  try {
    await fn((key, body = { prompt: 'colours' }, init = {}) => fetch(`http://127.0.0.1:${port}/teamclaude/ask`, {
      method: 'POST',
      headers: key ? { 'x-api-key': key } : {},
      body: typeof body === 'string' ? body : JSON.stringify(body),
      ...init,
    }));
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
}

test('ask answers 404 while it is switched off, and runs nothing', async () => {
  for (const settings of [undefined, { enabled: false, clients: ['phone'] }]) {
    let runs = 0;
    await withProxy(settings, { ask: async () => { runs++; return ANSWER; } }, async post => {
      const res = await post('phone-key');
      assert.equal(res.status, 404);
      assert.deepEqual(await res.json(), { ok: false, error: 'ask is turned off' });
    });
    assert.equal(runs, 0);
  }
});

test('only a listed key may ask, whatever its role', async () => {
  const calls = [];
  await withProxy(ON, { ask: async ({ key, request }) => { calls.push([key, request.prompt]); return ANSWER; } }, async post => {
    assert.equal((await post(null)).status, 401);
    assert.equal((await post('wrong-key')).status, 401);
    assert.equal((await post('gone-key')).status, 403, 'disabled, though listed');
    assert.equal((await post('ops-key')).status, 403, 'an admin that is not listed');
    assert.equal((await post('shared-key')).status, 403, 'the shared key names nobody');
    assert.deepEqual(calls, []);
    for (const key of ['phone-key', 'laptop-key']) {
      const res = await post(key);
      assert.equal(res.status, 200, key);
      assert.deepEqual(await res.json(), { ok: true, ...ANSWER });
    }
  });
  assert.deepEqual(calls, [['phone-key', 'colours'], ['laptop-key', 'colours']], 'each on its own key');
});

test('a bad request is refused before anything runs', async () => {
  let runs = 0;
  await withProxy(ON, { ask: async () => { runs++; return ANSWER; } }, async post => {
    assert.equal((await post('phone-key', '{nope')).status, 400);
    assert.equal((await post('phone-key', {})).status, 400);
    assert.equal((await post('phone-key', { prompt: 'x'.repeat(300 * 1024) })).status, 413);
    assert.equal((await post('phone-key', { prompt: 'x'.repeat(100 * 1024) })).status, 200, 'a long chat fits');
  });
  assert.equal(runs, 1);
});

test('a failure keeps its status and message; anything else is a bare 500', async () => {
  let failure = new AskError(504, 'Claude did not answer within 90 seconds');
  await withProxy(ON, { ask: async () => { throw failure; } }, async post => {
    let res = await post('phone-key');
    assert.equal(res.status, 504);
    assert.deepEqual(await res.json(), { ok: false, error: 'Claude did not answer within 90 seconds' });
    failure = new Error('EACCES /root/secret');
    res = await post('phone-key', { prompt: 'x', stream: true });
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { ok: false, error: 'ask failed' });
  });
  await withProxy(ON, {}, async post => assert.equal((await post('phone-key')).status, 501));
});

const events = body => body.trim().split('\n\n').map(block => {
  const [event, data] = block.split('\n');
  return [event.replace('event: ', ''), JSON.parse(data.replace('data: ', ''))];
});

test('a streamed answer arrives as text events and ends with the full answer', async () => {
  await withProxy(ON, { ask: async ({ onText }) => { onText('Re'); onText('d.\n'); return ANSWER; } }, async post => {
    const res = await post('phone-key', { prompt: 'colours', stream: true });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    assert.deepEqual(events(await res.text()), [['text', { text: 'Re' }], ['text', { text: 'd.\n' }], ['done', { ok: true, ...ANSWER }]]);
  });
});

test('a failure after the first text ends the stream with an error event', async () => {
  await withProxy(ON, { ask: async ({ onText }) => { onText('Re'); throw new AskError(502, 'cut off'); } }, async post => {
    const res = await post('phone-key', { prompt: 'colours', stream: true });
    assert.deepEqual(events(await res.text()), [['text', { text: 'Re' }], ['error', { ok: false, error: 'cut off' }]]);
  });
});

test('a caller that hangs up cancels its run', async () => {
  let cancelled;
  const done = new Promise(resolve => { cancelled = resolve; });
  let started;
  const running = new Promise(resolve => { started = resolve; });
  const hooks = { ask: ({ signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { cancelled(true); reject(new AskError(499, 'cancelled')); });
    started();
  }) };
  await withProxy(ON, hooks, async post => {
    const hangUp = new AbortController();
    const res = post('phone-key', { prompt: 'colours' }, { signal: hangUp.signal });
    await running;
    hangUp.abort();
    await assert.rejects(res);
    assert.equal(await done, true);
  });
});

test('the log names the caller and the outcome, never the text', async t => {
  const lines = [];
  t.mock.method(console, 'log', (...a) => lines.push(a.join(' ')));
  t.mock.method(console, 'error', (...a) => lines.push(a.join(' ')));
  let fail = false;
  await withProxy(ON, { ask: async () => { if (fail) throw new AskError(502, 'said SECRET-PROMPT'); return { ...ANSWER, text: 'SECRET-ANSWER' }; } }, async post => {
    await post('phone-key', { prompt: 'SECRET-PROMPT', system: 'SECRET-SYSTEM' });
    fail = true;
    await post('phone-key', { prompt: 'SECRET-PROMPT' });
  });
  const said = lines.filter(l => l.includes('Ask'));
  assert.equal(said.length, 2);
  assert.match(said[0], /"phone".*claude-served-1/);
  assert.match(said[1], /"phone".*502/);
  assert.ok(!lines.join('\n').includes('SECRET'), lines.join('\n'));
});
