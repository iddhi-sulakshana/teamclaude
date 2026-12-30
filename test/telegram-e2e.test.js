import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import tls from 'node:tls';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEXT } from '../src/telegram-text.js';
import { generateCertChain } from '../src/x509.js';
import { startFakeTelegram } from '../test-helpers/fake-telegram.js';
import { closedPort, spawnServer } from '../test-helpers/spawn-server.js';

// The real server with the bot on, against a Bot API of our own. For the login
// itself Anthropic is ours too: the server reaches it through its configured
// upstream proxy, which answers for the token and profile endpoints.

const CHAT = -100500;
const BOB = 22;

const bobSeat = { name: 'bob@x', type: 'oauth', owner: 'bob', accountUuid: 'u-bob', orgUuid: 'org', accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: Date.now() + 8 * 3600_000 };

/**
 * Run `fn` with a server whose proxy.telegram is `telegram(defaults)`. Its
 * output must never carry the token, whatever the test did.
 */
async function withServer(fn, { telegram = t => t, config = {}, env = {}, state } = {}) {
  const fake = await startFakeTelegram();
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-telegram-e2e-'));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, `${fake.token}\n`, { mode: 0o600 });
  if (state) await writeFile(join(dir, 'config.state.json'), JSON.stringify(state));
  const deadPort = await closedPort();
  let server;
  try {
    server = await spawnServer({
      dir,
      env,
      config: () => ({
        proxy: {
          apiKey: 'tc-test',
          clientKeys: [{ name: 'bob', key: 'tc-bob', role: 'readonly', telegramId: BOB }, { name: 'carol', key: 'tc-carol' }],
          telegram: telegram({ enabled: true, tokenFile, chatId: CHAT, timeZone: 'UTC', apiBase: fake.apiBase }, fake),
        },
        upstream: `http://127.0.0.1:${deadPort}`,
        upstreamProxy: false,
        accounts: [bobSeat],
        ...config,
      }),
    });
    let nextId = 1;
    const say = async (id, text) => {
      const before = fake.messages().length;
      fake.push({ message_id: nextId++, date: Math.floor(Date.now() / 1000), chat: { id: CHAT }, from: { id, is_bot: false }, text });
      await fake.until(() => fake.messages().length > before, 10_000);
      return fake.messages()[before].text;
    };
    await fn({ server, fake, say, dir });
  } finally {
    await server?.stop();
    await fake.stop();
    await rm(dir, { recursive: true, force: true });
  }
  assert.ok(!server.output().includes(fake.token.split(':')[1]), 'the token is in no output');
}

const status = async (server) => (await fetch(`http://127.0.0.1:${server.port}/teamclaude/status`)).status;
const onDisk = async (server) => JSON.parse(await readFile(server.configPath, 'utf8'));

// ── a whole login ────────────────────────────────────────────

/** An HTTP proxy that is itself the token and profile endpoints. A code names
 * the account that signs in: `<account>` padded to a code's length. */
async function fakeAnthropic(dir) {
  const chain = generateCertChain(['platform.claude.com', 'api.anthropic.com']);
  const ca = join(dir, 'ca.pem');
  await writeFile(ca, chain.caCertPem);
  const exchanged = [];
  const site = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const answer = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.url === '/v1/oauth/token') {
        const body = JSON.parse(raw);
        exchanged.push(body);
        const who = body.code?.split('_')[0];
        if (body.grant_type === 'refresh_token') answer(400, { error: 'invalid_grant' });
        else if (who === 'mistyped') answer(400, { error: { message: "Invalid 'code'" } });
        else answer(200, { access_token: `access-${who}`, refresh_token: `refresh-${who}`, expires_in: 28800 });
      } else if (req.url === '/api/oauth/profile') {
        const who = /access-(\w+)/.exec(req.headers.authorization || '')?.[1];
        answer(200, { account: { uuid: `u-${who}`, email: `${who}@x`, has_claude_max: true }, organization: { uuid: 'org', name: 'Org' } });
      } else if (req.url?.startsWith('/v1/messages')) {
        answer(200, { id: 'm', type: 'message', role: 'assistant', model: 'claude-x', content: [], usage: { input_tokens: 1, output_tokens: 1 } });
      } else answer(404, {});
    });
  });
  const proxy = http.createServer((_req, res) => { res.writeHead(502); res.end(); });
  const sockets = new Set();
  proxy.on('connect', (_req, socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.write('HTTP/1.1 200 OK\r\n\r\n');
    const secure = new tls.TLSSocket(socket, { isServer: true, key: chain.leafKeyPem, cert: chain.leafCertPem });
    secure.on('error', () => {});
    site.emit('connection', secure);
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${proxy.address().port}`, ca, exchanged, stop: () => { for (const s of sockets) s.destroy(); proxy.close(); } };
}

const code = who => `${who}_`.padEnd(48, 'x');
const stateIn = text => /state=([\w-]{43})/.exec(text)[1];

// Side by side: each has a server, a Bot API and a directory of its own.
describe('the server with the bot', { concurrency: true }, () => {
  test('a running server answers /status and /limits in the group', async () => {
    await withServer(async ({ say }) => {
      assert.equal(await say(BOB, '/status'), 'Seat: bob@x works\nKey: on');
      assert.equal(await say(BOB, '/limits'), 'No quota readings yet.');
      assert.equal(await say(BOB, '/usage'), 'No usage this month yet.');
    });
  });

  test('a telegramId added on disk works after a reload', async () => {
    await withServer(async ({ server, say }) => {
      assert.equal(await say(33, '/status'), TEXT.unknown);
      const config = await onDisk(server);
      config.proxy.clientKeys[1].telegramId = 33;
      await writeFile(server.configPath, JSON.stringify(config));
      assert.equal((await fetch(`http://127.0.0.1:${server.port}/teamclaude/reload`, { method: 'POST' })).status, 200);
      assert.equal(await say(33, '/status'), 'Seat: none of your own\nKey: on');
    });
  });

  test('with Telegram down, the server starts and answers requests as usual', async () => {
    const dead = await closedPort();
    await withServer(async ({ server, fake }) => {
      await fake.until(() => /Telegram: listening failed/.test(server.output()));
      assert.equal(await status(server), 200);
      assert.equal(server.child.exitCode, null);
    }, { telegram: t => ({ ...t, apiBase: `http://127.0.0.1:${dead}` }) });
  });

  test('settings that cannot work are one log line, not a failed start', async () => {
    for (const [over, why] of [[{ tokenFile: '/nowhere/token' }, /Telegram bot is off: .*ENOENT/], [{ chatId: 'team' }, /Telegram bot is off: proxy\.telegram\.chatId is not a number/]]) {
      await withServer(async ({ server, fake }) => {
        await fake.until(() => why.test(server.output()));
        assert.equal(await status(server), 200);
        assert.equal(server.output().match(/Telegram/g).length, 1);
        assert.equal(fake.polls() + fake.sent.length, 0);
      }, { telegram: t => ({ ...t, ...over }) });
    }
  });

  test('the token itself in place of the file name is not logged', async () => {
    await withServer(async ({ server, fake }) => {
      await fake.until(() => /Telegram bot is off: .*tokenFile.*ENOENT/.test(server.output()));
    }, { telegram: (t, fake) => ({ ...t, tokenFile: fake.token }) }); // withServer checks the output
  });

  test('off by default, and off unless enabled is true', async () => {
    for (const telegram of [() => undefined, t => ({ ...t, enabled: 'yes' })]) {
      await withServer(async ({ server, fake }) => {
        assert.equal(await status(server), 200);
        await new Promise(resolve => setTimeout(resolve, 300));
        assert.equal(fake.polls() + fake.sent.length, 0);
      }, { telegram });
    }
  });

  test('the server stops within 3 seconds with a long poll open, and keeps what it announced', async () => {
    const at = Date.now() - 3600_000;
    await withServer(async ({ server, fake, dir }) => {
      await fake.until(() => fake.polls() > 0);
      const began = Date.now();
      await server.stop();
      assert.ok(Date.now() - began < 3000, `${Date.now() - began} ms`);
      const saved = JSON.parse(await readFile(join(dir, 'config.state.json'), 'utf8'));
      assert.deepEqual(saved.telegram, { announced: { 'bob@x': at } });
    }, { state: { telegram: { announced: { 'bob@x': at } } } });
  });

  test('switching the bot off keeps what it announced', async () => {
    const telegram = { announced: { 'bob@x': 1_700_000_000_000 } };
    await withServer(async ({ server, dir }) => {
      await server.stop();
      assert.deepEqual(JSON.parse(await readFile(join(dir, 'config.state.json'), 'utf8')).telegram, telegram);
    }, { telegram: () => undefined, state: { telegram } });
  });

  test("a login saves the owner's seat and nothing else: a mistyped code, the wrong account, then the right one", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'teamclaude-telegram-anthropic-'));
    const anthropic = await fakeAnthropic(dir);
    try {
      await withServer(async ({ server, fake, say }) => {
        const first = stateIn(await say(BOB, '/login'));
        assert.equal(await say(BOB, `${code('mistyped')}#${first}`), TEXT.badCode);

        const again = await say(BOB, `${code('eve')}#${first}`);
        assert.ok(again.startsWith(TEXT.wrongSeat('bob@x')), again);
        let { accounts } = await onDisk(server);
        assert.equal(accounts.length, 1, 'no seat was added');
        assert.equal(accounts[0].refreshToken, 'old-refresh', 'and none changed');

        assert.equal(await say(BOB, `https://console.anthropic.com/oauth/code/callback?code=${code('bob')}&state=${stateIn(again)}`), TEXT.done);
        ({ accounts } = await onDisk(server));
        assert.equal(accounts.length, 1);
        assert.equal(accounts[0].refreshToken, 'refresh-bob');
        assert.equal(accounts[0].source, 'telegram');
        assert.equal(accounts[0].owner, 'bob', 'the seat is still theirs');
        assert.equal(anthropic.exchanged.length, 3);
        assert.ok(anthropic.exchanged.every(x => x.code_verifier));
        assert.match(server.output(), /Telegram: "bob@x" signed in again, by bob/);
        assert.match(server.output(), /Telegram login for "bob@x": another account signed in, so nothing was saved/);
        assert.ok(!JSON.stringify(fake.sent).includes('eve@x'), 'the group is not told which account it was');
      }, { config: { upstreamProxy: anthropic.url }, env: { NODE_EXTRA_CA_CERTS: anthropic.ca } });
    } finally {
      anthropic.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a dead seat locks its owner out, and one login through the bot lets them back in', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'teamclaude-telegram-anthropic-'));
    const anthropic = await fakeAnthropic(dir);
    try {
      await withServer(async ({ server, say }) => {
        const ask = () => fetch(`http://127.0.0.1:${server.port}/v1/messages`, {
          method: 'POST', headers: { 'x-api-key': 'tc-bob', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-x', max_tokens: 1, messages: [] }),
        });
        await (await ask()).text(); // finds the refresh token dead
        const refused = await ask();
        assert.equal(refused.status, 403);
        assert.match((await refused.json()).error.message, /Send \/login to the bot in the Telegram group/);
        assert.equal(await say(BOB, '/status'), 'Seat: bob@x needs a re-login, send /login\nKey: paused until you sign in again');
        assert.equal(await say(BOB, `${code('bob')}#${stateIn(await say(BOB, '/login'))}`), TEXT.done);
        assert.equal(await say(BOB, '/status'), 'Seat: bob@x works\nKey: on');
        assert.equal((await ask()).status, 200);
      }, { config: { upstream: 'https://api.anthropic.com', upstreamProxy: anthropic.url, accounts: [{ ...bobSeat, expiresAt: Date.now() - 1000 }] }, env: { NODE_EXTRA_CA_CERTS: anthropic.ca } });
    } finally {
      anthropic.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a login goes through the seat's own proxy, not the fleet's", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'teamclaude-telegram-anthropic-'));
    const anthropic = await fakeAnthropic(dir);
    try {
      await withServer(async ({ server, say }) => {
        assert.equal(await say(BOB, `${code('bob')}#${stateIn(await say(BOB, '/login'))}`), TEXT.done);
        const [seat] = (await onDisk(server)).accounts;
        assert.equal(seat.refreshToken, 'refresh-bob');
        assert.equal(seat.routing, anthropic.url, 'and keeps it');
      }, {
        config: { upstreamProxy: `http://127.0.0.1:${await closedPort()}`, accounts: [{ ...bobSeat, routing: anthropic.url }] },
        env: { NODE_EXTRA_CA_CERTS: anthropic.ca },
      });
    } finally {
      anthropic.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
