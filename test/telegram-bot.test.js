import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { beginPastedCodeLogin } from '../src/oauth.js';
import { TelegramApi } from '../src/telegram-api.js';
import { TelegramBot } from '../src/telegram-bot.js';
import { OwnerLogins } from '../src/telegram-logins.js';
import { TEXT } from '../src/telegram-text.js';
import { startFakeTelegram } from '../test-helpers/fake-telegram.js';

// The bot against a Bot API of our own: who it answers, whose login a paste
// finishes, when it speaks up by itself, and what it does when Telegram fails.

const CHAT = -100500;
const HOUR = 3600_000;
const START = Date.UTC(2026, 0, 7, 8, 0);
const CODE = 'K1SzTVpXIAiVME9Sq3G2q0vVKpzXEPDZEvwMx5CqhcE0zDdj';
const IDS = { alice: 11, bob: 22, carol: 33, guest: 44, banned: 55 };

const seat = (name, owner) => ({ id: `id-${name}`, name, owner, type: 'oauth', accessToken: 'T', refreshToken: 'r', expiresAt: START + 1000 * HOUR, seatTier: 'team_standard' });

// Bob's Codex login has the same name as his Claude seat, and comes first.
const codexNamesake = { id: 'id-codex', name: 'bob@x', owner: 'bob', type: 'oauth', provider: 'codex', accessToken: 'T', refreshToken: 'r', expiresAt: START + 1000 * HOUR };

const freshProxy = () => ({
  apiKey: 'shared',
  clientKeys: [
    { name: 'alice', key: 'a', role: 'admin', telegramId: IDS.alice },
    { name: 'bob', key: 'b', role: 'readonly', telegramId: IDS.bob },
    { name: 'carol', key: 'c', telegramId: IDS.carol },
    { name: 'guest', key: 'g', telegramId: IDS.guest },
    { name: 'banned', key: 'x', telegramId: IDS.banned, disabled: true },
    { name: 'dave', key: 'd' },
  ],
});

/** Run `fn` with a bot that is not polling yet: handle() and tick() are driven by hand. */
async function withBot(fn, { finish = async () => 'ok', saved, api, sleep } = {}) {
  const fake = await startFakeTelegram();
  const accounts = new AccountManager(
    [codexNamesake, seat('alice@x', 'alice'), seat('bob@x', 'bob'), seat('carol@x', 'carol'), seat('banned@x', 'banned'), seat('dave@x', 'dave')], 0.98,
  ).accounts;
  const byName = name => accounts.find(a => a.name === name && a !== accounts[0]);
  const byId = id => accounts.find(a => a.id === id);
  const clock = { now: START };
  const lines = [];
  const proxy = freshProxy();
  let nextId = 1;
  const make = (over = {}) => new TelegramBot({
    api: api?.(fake) ?? new TelegramApi({ token: fake.token, apiBase: fake.apiBase }),
    chatId: CHAT,
    timeZone: 'UTC',
    logins: new OwnerLogins({ begin: beginPastedCodeLogin, finish: (...args) => finish({ byId }, ...args), now: () => clock.now }),
    getAccounts: () => accounts,
    getProxyConfig: () => proxy,
    getUsage: name => (name === 'bob' ? { '5h': w(1), '24h': w(2), month: w(3) } : undefined),
    now: () => clock.now,
    log: line => lines.push(line),
    saved,
    ...(sleep ? { sleep } : {}),
    ...over,
  });
  const bot = make();
  const message = (from, text, over = {}) => ({
    message_id: nextId++, date: Math.floor(clock.now / 1000), chat: { id: CHAT }, from: { id: IDS[from] ?? from, is_bot: false }, text, ...over,
  });
  /** Say something and answer the texts it got back. */
  const say = async (from, text, over) => {
    const before = fake.messages().length;
    await bot.handle(message(from, text, over));
    return fake.messages().slice(before).map(m => m.text);
  };
  try {
    await fn({ bot, make, fake, byName, byId, clock, lines, proxy, message, say });
    const secret = fake.token.split(':')[1];
    assert.ok(!lines.join('\n').includes(secret), 'no log line carries the token');
  } finally {
    bot.stop();
    await fake.stop();
  }
}
const works = async ({ byId }, _pending, _code, id) => { byId(id).status = 'active'; return 'ok'; };
const w = requests => ({ requests, connections: 0, inputTokens: 10, outputTokens: 5, cacheTokens: 0 });
const stateIn = text => /state=([\w-]{43})/.exec(text)[1];
const login = async (say, who) => stateIn((await say(who, '/login'))[0]);

// ── commands ─────────────────────────────────────────────────

test('each command answers its sender, as a reply, with no link preview', async () => {
  await withBot(async ({ bot, fake, message, byName }) => {
    byName('bob@x').status = 'error';
    const asked = message('bob', '/status');
    await bot.handle(asked);
    const [reply] = fake.messages();
    assert.equal(reply.chat_id, CHAT);
    assert.equal(reply.text, 'Seat: bob@x needs a re-login, send /login\nKey: paused until you sign in again');
    assert.equal(reply.parse_mode, 'HTML');
    assert.deepEqual(reply.link_preview_options, { is_disabled: true });
    assert.equal(reply.reply_parameters.message_id, asked.message_id);
  });
  await withBot(async ({ say, byName }) => {
    Object.assign(byName('bob@x').quota, { unified5h: 0.38, unified5hReset: START + HOUR, unified7d: 0.59, unified7dReset: START + 25 * HOUR });
    assert.deepEqual(await say('bob', '/limits'), ['<pre>5-hour  62% left, first reset 09:00\nWeek    41% left, first reset Thu 09:00</pre>']);
    assert.match((await say('bob', '/usage'))[0], /^Last 5 hours: 1 request, 10 tokens in, 5 out\nLast 24 hours: 2 requests/);
    assert.deepEqual(await say('carol', '/usage'), ['No usage this month yet.']);
    assert.deepEqual(await say('banned', '/status'), ['Seat: banned@x works\nKey: turned off by an admin']);
    assert.deepEqual(await say('guest', '/status'), ['Seat: none of your own\nKey: on']);
  });
});

test('/login gives a link for your own seat, also while it still works', async () => {
  await withBot(async ({ say, fake }) => {
    const [text] = await say('bob', '/login');
    assert.match(text, /^Sign in as bob@x: <a href="https:\/\/claude\.ai\/oauth\/authorize\?[^"]+">sign-in link<\/a> \(valid until 08:15\)\n1\. /);
    assert.deepEqual(fake.messages()[0].link_preview_options, { is_disabled: true }, 'Telegram must not fetch the link');
    assert.match((await say('alice', '/login'))[0], /^Sign in as alice@x/, 'an admin gets their own seat, like anyone');
    assert.deepEqual(await say('guest', '/login'), [TEXT.noSeat]);
  });
});

test('only Claude seats count: a dead Codex login is neither announced nor offered a link', async () => {
  await withBot(async ({ bot, fake, byId, say }) => {
    byId('id-codex').status = 'error';
    await bot.tick();
    assert.deepEqual(fake.messages(), []);
    assert.match((await say('bob', '/status'))[0], /^Seat: bob@x works\n/);
    assert.match((await say('bob', '/login'))[0], /^Sign in as bob@x/);
    byId('id-codex').owner = 'guest';
    assert.deepEqual(await say('guest', '/login'), [TEXT.noSeat]);
  });
});

test('/login picks the broken one of several seats', async () => {
  await withBot(async ({ say, byName }) => {
    byName('carol@x').owner = 'bob';
    byName('carol@x').status = 'error';
    assert.match((await say('bob', '/login'))[0], /^Sign in as carol@x/);
  });
});

test('a command may be addressed to the bot or have words after it, but not be for another bot', async () => {
  await withBot(async ({ bot, fake, say }) => {
    bot.start();
    await fake.until(() => fake.sent.some(c => c.method === 'setMyCommands'));
    for (const text of ['/status@test_bot', '/status@Test_Bot please', '/status please', '/status\n\nsent by my assistant', '/STATUS']) {
      assert.equal((await say('bob', text)).length, 1, text);
    }
    for (const text of ['/status@other_bot', '/statusx', 'try /status', '/start', '/help me']) {
      assert.deepEqual(await say('bob', text), [], text);
    }
    assert.deepEqual(fake.sent.find(c => c.method === 'setMyCommands').params.commands.map(c => c.command), ['login', 'status', 'usage', 'limits']);
  });
});

// ── who is answered ──────────────────────────────────────────

test('an unknown sender is told so for a command or a code, and ordinary chat gets nothing', async () => {
  await withBot(async ({ say, lines }) => {
    assert.deepEqual(await say(999, '/status'), [TEXT.unknown]);
    assert.deepEqual(await say(999, `${CODE}#${'s'.repeat(43)}`), [TEXT.unknown]);
    for (const who of [999, 'bob']) assert.deepEqual(await say(who, 'a private thought about lunch'), []);
    assert.deepEqual(await say('bob', undefined, { sticker: {} }), []);
    assert.ok(!lines.join('\n').includes('lunch'));
  });
});

test('private chats, other groups, bots and messages older than 5 minutes are ignored', async () => {
  await withBot(async ({ say, clock }) => {
    assert.deepEqual(await say('bob', '/status', { chat: { id: IDS.bob } }), []);
    assert.deepEqual(await say('bob', '/status', { chat: { id: CHAT - 1 } }), []);
    assert.deepEqual(await say('bob', '/status', { from: { id: IDS.bob, is_bot: true } }), []);
    assert.deepEqual(await say('bob', '/status', { from: undefined }), []);
    assert.deepEqual(await say('bob', '/status', { date: clock.now / 1000 - 301 }), []);
    assert.equal((await say('bob', '/status', { date: clock.now / 1000 - 299 })).length, 1);
  });
});

test('a telegramId added while running counts at once', async () => {
  await withBot(async ({ say, proxy }) => {
    assert.deepEqual(await say(66, '/status'), [TEXT.unknown]);
    proxy.clientKeys = [...proxy.clientKeys.slice(0, -1), { name: 'dave', key: 'd', telegramId: 66 }];
    assert.deepEqual(await say(66, '/status'), ['Seat: dave@x works\nKey: on']);
  });
});

// ── logins ───────────────────────────────────────────────────

test('a good paste confirms only once the seat works', async () => {
  await withBot(async ({ say, byName, lines }) => {
    byName('bob@x').status = 'error';
    byName('banned@x').status = 'error';
    assert.deepEqual(await say('bob', `${CODE}#${await login(say, 'bob')}`), [TEXT.done]);
    assert.deepEqual(await say('banned', `${CODE}#${await login(say, 'banned')}`), [TEXT.doneKeyOff]);
    assert.ok(lines.some(l => /Telegram: "bob@x" signed in again, by bob$/.test(l)), lines.join('\n'));
  }, { finish: works });
  await withBot(async ({ say, byName }) => {
    byName('bob@x').status = 'error';
    assert.deepEqual(await say('bob', `${CODE}#${await login(say, 'bob')}`), [TEXT.failed], 'the login call said ok, the seat did not');
  });
});

test("only the owner's paste finishes a login", async () => {
  let finished = 0;
  await withBot(async ({ say }) => {
    const state = await login(say, 'bob');
    assert.deepEqual(await say('alice', `${CODE}#${state}`), [TEXT.notYours], 'not even an admin');
    assert.equal(finished, 0);
    assert.deepEqual(await say('bob', `${CODE}#${state}`), [TEXT.done]);
  }, { finish: async () => { finished++; return 'ok'; } });
});

test('a login is judged by its own seat, not by a namesake', async () => {
  await withBot(async ({ say, byId }) => {
    byId('id-bob@x').status = 'error';
    byId('id-codex').status = 'active';
    assert.deepEqual(await say('bob', `${CODE}#${await login(say, 'bob')}`), [TEXT.failed], 'still dead');
  });
  await withBot(async ({ say, byId }) => {
    byId('id-bob@x').status = 'error';
    byId('id-codex').status = 'error';
    byId('id-codex').owner = null;
    assert.deepEqual(await say('bob', `${CODE}#${await login(say, 'bob')}`), [TEXT.done]);
  }, { finish: works });
});

test('a seat with no entry id gets no link, since a login could not be held to it', async () => {
  await withBot(async ({ say, byName }) => {
    byName('bob@x').id = null;
    assert.deepEqual(await say('bob', '/login'), [TEXT.failed]);
  });
});

test('with another seat still dead, the key is not said to be back', async () => {
  await withBot(async ({ say, byName }) => {
    byName('carol@x').owner = 'bob';
    byName('bob@x').status = 'error';
    byName('carol@x').status = 'error';
    assert.deepEqual(await say('bob', `${CODE}#${await login(say, 'bob')}`), [TEXT.doneStillPaused('bob@x', 'carol@x')]);
    assert.deepEqual(await say('bob', `${CODE}#${await login(say, 'bob')}`), [TEXT.done]);
  }, { finish: works });
});

test('a code pasted again after it worked gets the same answer again', async () => {
  let finished = 0;
  await withBot(async ({ say, lines }) => {
    const state = await login(say, 'bob');
    assert.deepEqual(await say('bob', `${CODE}#${state}`), [TEXT.done]);
    assert.deepEqual(await say('bob', `${CODE}#${state}`), [TEXT.done]);
    assert.equal(finished, 1);
    assert.equal(lines.length, 1, 'and is logged once');
  }, { finish: async () => { finished++; return 'ok'; } });
});

test('a seat given to someone else is out of reach of its old owner, before a paste and after one', async () => {
  let finished = 0;
  await withBot(async ({ say, byName }) => {
    const state = await login(say, 'bob');
    byName('bob@x').owner = 'carol';
    assert.deepEqual(await say('bob', `${CODE}#${state}`), [TEXT.notYours]);
    assert.equal(finished, 0);
  }, { finish: async () => { finished++; return 'ok'; } });
  await withBot(async ({ say }) => {
    assert.deepEqual(await say('bob', `${CODE}#${await login(say, 'bob')}`), [TEXT.notYours], 'no new link either');
  }, { finish: async ({ byId }, _pending, _code, id) => { byId(id).owner = 'carol'; return 'wrong-seat'; } });
});

test('the wrong account gets a new link; a bad code keeps the old one', async () => {
  const answers = ['bad-code', 'wrong-seat', 'ok'];
  await withBot(async ({ say }) => {
    const state = await login(say, 'bob');
    assert.deepEqual(await say('bob', `${CODE}#${state}`), [TEXT.badCode]);
    const [again] = await say('bob', `${CODE}#${state}`);
    assert.ok(again.startsWith(TEXT.wrongSeat('bob@x')), again);
    assert.notEqual(stateIn(again), state);
    assert.deepEqual(await say('bob', `${CODE}#${state}`), [TEXT.lapsed]);
    assert.deepEqual(await say('bob', `${CODE}#${stateIn(again)}`), [TEXT.done]);
  }, { finish: async () => answers.shift() });
});

test('a code pasted twice while it is being finished gets one answer', async () => {
  let release;
  await withBot(async ({ bot, fake, say, message }) => {
    const state = await login(say, 'bob');
    const first = bot.handle(message('bob', `${CODE}#${state}`));
    await bot.handle(message('bob', `${CODE}#${state}`));
    release('ok');
    await first;
    assert.deepEqual(fake.messages().slice(1).map(m => m.text), [TEXT.done]);
  }, { finish: () => new Promise(resolve => { release = resolve; }) });
});

test('an email sign-in link is answered with a warning and is not logged', async () => {
  await withBot(async ({ say, lines }) => {
    assert.deepEqual(await say('bob', 'https://claude.ai/magic-link#s3cret:abc'), [TEXT.emailLink]);
    assert.deepEqual(await say(999, 'https://claude.ai/magic-link#s3cret:abc'), [TEXT.emailLink], 'whoever posted it');
    assert.ok(!lines.join('\n').includes('s3cret'));
  });
});

// ── dead seats ───────────────────────────────────────────────

const announced = (fake) => fake.messages().map(m => m.text);

test('a dead seat is announced once, then again after 24 hours', async () => {
  await withBot(async ({ bot, fake, byName, clock }) => {
    await bot.tick();
    assert.deepEqual(announced(fake), []);
    byName('bob@x').status = 'error';
    await bot.tick();
    clock.now += 23 * HOUR;
    await bot.tick();
    assert.deepEqual(announced(fake), [
      '<a href="tg://user?id=22">bob</a> your Claude seat (bob@x) needs a re-login, so your key is paused. Send /login when you have 2 minutes.',
    ]);
    clock.now += HOUR;
    await bot.tick();
    assert.equal(announced(fake).length, 2);
  });
});

test("an admin's or a banned user's message does not say the key is paused, and an owner with no account is only named", async () => {
  await withBot(async ({ bot, fake, byName }) => {
    for (const name of ['alice@x', 'banned@x', 'dave@x']) byName(name).status = 'error';
    await bot.tick();
    assert.deepEqual(announced(fake), [
      '<a href="tg://user?id=11">alice</a> your Claude seat (alice@x) needs a re-login. Send /login when you have 2 minutes.',
      '<a href="tg://user?id=55">banned</a> your Claude seat (banned@x) needs a re-login. Send /login when you have 2 minutes.',
      'dave your Claude seat (dave@x) needs a re-login, so your key is paused. Send /login when you have 2 minutes.',
    ]);
  });
});

test('a failed announcement is retried on the next tick, and its error logged once', async () => {
  await withBot(async ({ bot, fake, byName, lines }) => {
    byName('bob@x').status = 'error';
    const notThere = { ok: false, error_code: 400, description: 'Bad Request: chat not found' };
    for (let i = 0; i < 3; i++) { fake.failNext(400, notThere, 'sendMessage'); await bot.tick(); }
    assert.deepEqual(bot.exportState(), { announced: {} }, 'not counted as sent');
    assert.equal(lines.filter(l => l.includes('chat not found')).length, 1);
    await bot.tick();
    assert.deepEqual(bot.exportState(), { announced: { 'bob@x': START } });
    await bot.tick();
    assert.equal(announced(fake).length, 4, 'three refused, one delivered, none after');
  });
});

test('one seat that cannot be announced does not hold up the next', async () => {
  await withBot(async ({ bot, fake, byName }) => {
    byName('bob@x').status = 'error';
    byName('carol@x').status = 'error';
    fake.failNext(500, 'oops', 'sendMessage');
    await bot.tick();
    assert.deepEqual(Object.keys(bot.exportState().announced), ['carol@x']);
  });
});

test('a restart does not repeat an announcement, even though the seat looks fine at first', async () => {
  await withBot(async ({ make, fake, byName, clock }) => {
    const bot = make({ saved: { announced: { 'bob@x': START - HOUR, 'gone@x': START, junk: 'x' } } });
    await bot.tick();
    clock.now += 5 * 60_000;
    byName('bob@x').status = 'error';
    await bot.tick();
    assert.deepEqual(announced(fake), []);
  });
});

test('a seat that has worked for 10 minutes and dies again is announced again', async () => {
  await withBot(async ({ bot, fake, byName, clock }) => {
    byName('bob@x').status = 'error';
    await bot.tick();
    byName('bob@x').status = 'active';
    await bot.tick();
    clock.now += 10 * 60_000;
    await bot.tick();
    assert.deepEqual(bot.exportState(), { announced: {} });
    byName('bob@x').status = 'error';
    await bot.tick();
    assert.equal(announced(fake).length, 2);
  });
});

test('a seat that dies again soon after a login through the bot is announced again', async () => {
  await withBot(async ({ bot, fake, byName, say, clock }) => {
    byName('bob@x').status = 'error';
    await bot.tick();
    assert.deepEqual(await say('bob', `${CODE}#${await login(say, 'bob')}`), [TEXT.done]);
    assert.deepEqual(bot.exportState(), { announced: {} });
    clock.now += 60_000;
    byName('bob@x').status = 'error';
    const before = fake.messages().length;
    await bot.tick();
    assert.equal(fake.messages().length, before + 1);
  }, { finish: works });
});

// ── trouble ──────────────────────────────────────────────────

test('the running bot answers what the group sends', async () => {
  await withBot(async ({ bot, fake, message }) => {
    bot.start();
    fake.push(message('bob', '/status'));
    await fake.until(() => fake.messages().length === 1);
    fake.push(message('carol', '/status'));
    await fake.until(() => fake.messages().length === 2);
    assert.deepEqual(fake.messages().map(m => m.text), ['Seat: bob@x works\nKey: on', 'Seat: carol@x works\nKey: on'], 'each update once');
  });
});

test('polling survives errors, garbage and 429, waiting longer each time', async () => {
  const waits = [];
  await withBot(async ({ bot, fake, message, lines }) => {
    const down = { ok: false, error_code: 502, description: 'Bad Gateway' };
    for (let i = 0; i < 8; i++) fake.failNext(502, down, 'getUpdates');
    fake.failNext(200, 'not json', 'getUpdates');
    fake.failNext(200, { ok: true, result: { nonsense: true } }, 'getUpdates');
    fake.failNext(429, { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 90 } }, 'getUpdates');
    bot.start();
    await fake.until(() => waits.length === 11);
    assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000, 90000]);
    assert.equal(lines.filter(l => l.includes('Bad Gateway')).length, 1, lines.join('\n'));
    fake.push(message('bob', '/status'));
    await fake.until(() => fake.messages().length === 1);

    fake.failNext(502, down, 'getUpdates');
    fake.push(message('bob', 'nothing for the bot'));
    await fake.until(() => waits.length === 12);
    assert.equal(waits[11], 1000, 'a good poll starts the waits over');
  }, { sleep: async ms => { waits.push(ms); } });
});

test('a message the bot chokes on does not stop it', async () => {
  await withBot(async ({ bot, fake, message }) => {
    bot.start();
    fake.push(null);
    fake.push({ message_id: 1, chat: null, from: 7, text: 5 });
    fake.failNext(400, 'oops', 'sendMessage');
    fake.push(message('bob', '/status'));
    await fake.until(() => fake.messages().length === 1);
    fake.push(message('bob', '/status'));
    await fake.until(() => fake.messages().length === 2);
  });
});

test('a reply that hits the rate limit is sent again after the wait', async () => {
  const waits = [];
  await withBot(async ({ fake, say }) => {
    fake.failNext(429, { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 3 } }, 'sendMessage');
    assert.equal((await say('bob', '/status')).length, 2);
    assert.deepEqual(waits, [3000]);
  }, { sleep: async ms => { waits.push(ms); } });
});

test('a reply Telegram drops is sent again, waiting longer each time, and given up after four tries', async () => {
  const waits = [];
  await withBot(async ({ fake, say, lines }) => {
    const down = { ok: false, error_code: 502, description: 'Bad Gateway' };
    for (let i = 0; i < 3; i++) fake.failNext(502, down, 'sendMessage');
    assert.equal((await say('bob', '/status')).length, 4);
    assert.deepEqual(waits, [1000, 2000, 4000]);
    assert.deepEqual(lines, [], 'it got through');
    for (let i = 0; i < 4; i++) fake.failNext(502, down, 'sendMessage');
    assert.equal((await say('bob', '/status')).length, 4);
    assert.equal(lines.length, 1);
  }, { sleep: async ms => { waits.push(ms); } });
});

test('a moved group is followed, whether it says so or a send does, and its new ID logged', async () => {
  await withBot(async ({ bot, fake, say, lines }) => {
    await bot.handle({ message_id: 1, date: START / 1000, chat: { id: CHAT }, from: { id: IDS.bob }, migrate_to_chat_id: -100777 });
    assert.deepEqual(await say('bob', '/status'), [], 'the old group is gone');
    assert.equal((await say('bob', '/status', { chat: { id: -100777 } })).length, 1);
    assert.equal(fake.messages()[0].chat_id, -100777);
    assert.ok(lines.some(l => l.includes('-100777') && l.includes('chatId')), lines.join('\n'));
  });
  await withBot(async ({ bot, fake, byName }) => {
    byName('bob@x').status = 'error';
    fake.failNext(400, { ok: false, error_code: 400, description: 'group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: -100888 } }, 'sendMessage');
    await bot.tick();
    assert.deepEqual(fake.messages().map(m => m.chat_id), [CHAT, -100888]);
    assert.deepEqual(Object.keys(bot.exportState().announced), ['bob@x']);
  });
});

test('stop ends the long poll at once, and nothing is said about it', async () => {
  await withBot(async ({ bot, fake, lines }) => {
    bot.start();
    await fake.until(() => fake.polls() === 1);
    bot.stop();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(fake.polls(), 1);
    assert.deepEqual(lines, []);
  });
});

test('a name lookup that fails at first is made up later', async () => {
  await withBot(async ({ bot, fake, message }) => {
    fake.failNext(500, 'oops', 'getMe');
    bot.start();
    fake.push(message('bob', 'hello'));
    await fake.until(() => fake.sent.some(c => c.method === 'setMyCommands'));
    fake.push(message('bob', '/status@test_bot'));
    await fake.until(() => fake.messages().length === 1);
  });
});

test('an error that comes back after a good reply is logged again', async () => {
  await withBot(async ({ fake, say, lines }) => {
    for (const fails of [true, true, false, true]) {
      if (fails) fake.failNext(400, { ok: false, description: 'Bad Request: no rights' }, 'sendMessage');
      await say('bob', '/status');
    }
    assert.equal(lines.filter(l => l.includes('no rights')).length, 2, lines.join('\n'));
  });
});

test('a command menu Telegram will not take does not keep the bot from its own name', async () => {
  await withBot(async ({ bot, fake, message }) => {
    fake.failNext(400, { ok: false, description: 'Bad Request: BOT_COMMAND_INVALID' }, 'setMyCommands');
    bot.start();
    await fake.until(() => fake.polls() === 1);
    fake.push(message('bob', '/status@test_bot'));
    await fake.until(() => fake.messages().length === 1);
    await fake.until(() => fake.sent.filter(c => c.method === 'setMyCommands').length === 2);
  });
});
