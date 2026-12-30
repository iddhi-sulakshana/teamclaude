import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEXT, announceText, clock, limitsText, linkText, mention, poolLimits, statusText, usageText } from '../src/telegram-text.js';

// What the bot says. Replies go out as Telegram HTML, so anything that is not
// ours (a user name, a seat name, a link) is escaped.

const NOW = Date.UTC(2026, 0, 7, 8, 0); // a Wednesday, 13:30 in Colombo
const ZONE = 'Asia/Colombo';
const at = (h, m = 0) => Date.UTC(2026, 0, 7, h, m);

const seat = (over = {}, quota = {}) => ({
  name: 's@x', type: 'oauth', status: 'active', disabled: false, seatTier: 'team_standard', ...over,
  quota: { unified5h: 0.5, unified5hReset: at(9), unified7d: 0.5, unified7dReset: at(20), ...quota },
});

test('names and seats are escaped', () => {
  assert.equal(mention('<b>&"x', 7), '<a href="tg://user?id=7">&lt;b&gt;&amp;&quot;x</a>');
  assert.equal(mention('<b>', null), '&lt;b&gt;');
  assert.match(announceText({ tag: 'T', seat: '<i>s</i>', paused: true }), /\(&lt;i&gt;s&lt;\/i&gt;\)/);
  assert.match(linkText({ seat: '<s>', url: 'https://x/?a=1&b="2"', until: '14:20' }), /^Sign in as &lt;s&gt;: <a href="https:\/\/x\/\?a=1&amp;b=&quot;2&quot;">sign-in link<\/a> \(valid until 14:20\)\n/);
  assert.match(statusText({ seat: '<s>', works: true, key: 'on' }), /&lt;s&gt;/);
  assert.match(TEXT.wrongSeat('<s>'), /Sign in as &lt;s&gt; with this new link:/);
});

test('an announcement says the key is paused only when it is', () => {
  assert.equal(announceText({ tag: 'T', seat: 's@x', paused: true }), 'T your Claude seat (s@x) needs a re-login, so your key is paused. Send /login when you have 2 minutes.');
  assert.equal(announceText({ tag: 'T', seat: 's@x', paused: false }), 'T your Claude seat (s@x) needs a re-login. Send /login when you have 2 minutes.');
});

test('a fixed seat with another still dead says why the key stays paused', () => {
  assert.equal(TEXT.doneStillPaused('a@x', '<b>'), 'Done. a@x works again, but your key stays paused: &lt;b&gt; needs a re-login too. Send /login for it.');
});

test('a link comes with the three steps', () => {
  assert.deepEqual(linkText({ seat: 's@x', url: 'https://x/', until: '14:20' }).split('\n').slice(1), [
    '1. Open it, in a private window if you use another Claude account.',
    '2. Click Authorize. Claude shows a long code with a # in the middle.',
    '3. Paste that code here.',
  ]);
});

test('a time is a clock time today, and carries its day otherwise', () => {
  assert.equal(clock(at(8, 40), NOW, ZONE), '14:10');
  assert.equal(clock(at(20), NOW, ZONE), 'Thu 01:30', 'tomorrow there, though still today in UTC');
  assert.equal(clock(at(18, 30), NOW, ZONE), 'Thu 00:00', 'midnight is 00:00, not 24:00');
});

test('limits count only seats that can serve, weighted by plan', () => {
  const rows = poolLimits([
    seat({}, { unified5h: 0.2 }),
    seat({ seatTier: 'team_tier_1' }, { unified5h: 0.4, unified5hReset: at(8, 40) }),
    seat({ disabled: true }, { unified5h: 1 }),
    seat({ status: 'error' }, { unified5h: 1 }),
    { name: 'key', type: 'apikey', status: 'active', quota: {} },
  ], NOW);
  assert.deepEqual(rows.map(r => r.label), ['5-hour', 'Week']);
  assert.ok(Math.abs(rows[0].remaining - (1 * 0.8 + 5 * 0.6) / 6) < 1e-9, String(rows[0].remaining));
  assert.equal(rows[0].resetAt, at(8, 40));
});

test('Fable counts only seats with a Fable reading', () => {
  const fable = { unified7dFable: 0.25, unified7dFableReset: at(20) };
  const rows = poolLimits([seat(), seat({}, fable)], NOW);
  assert.deepEqual(rows[2], { label: 'Fable', remaining: 0.75, resetAt: at(20) });
  assert.equal(poolLimits([seat()], NOW).length, 2, 'no Fable reading, no Fable row');
});

test('a window whose reset has passed is full again, with no reset time in the past', () => {
  const rolled = seat({}, { unified5h: 0.9, unified5hReset: at(7) });
  assert.deepEqual(poolLimits([rolled], NOW)[0], { label: '5-hour', remaining: 1, resetAt: null });
  assert.deepEqual(poolLimits([rolled, seat()], NOW)[0], { label: '5-hour', remaining: 0.75, resetAt: at(9) });
  assert.equal(rolled.quota.unified5h, 0.9, 'the running account is only read');
});

test('limits read as in the design', () => {
  const rows = [
    { label: '5-hour', remaining: 0.62, resetAt: at(8, 40) },
    { label: 'Week', remaining: 0.414, resetAt: Date.UTC(2026, 0, 8, 4, 0) },
    { label: 'Fable', remaining: 0.999, resetAt: null },
  ];
  assert.equal(limitsText(rows, NOW, ZONE), [
    '<pre>5-hour  62% left, first reset 14:10',
    'Week    41% left, first reset Thu 09:30',
    'Fable   99% left</pre>',
  ].join('\n'));
  assert.equal(limitsText([], NOW, ZONE), 'No quota readings yet.');
});

test('usage lists three windows', () => {
  const w = (requests, inputTokens, outputTokens) => ({ requests, connections: 0, inputTokens, outputTokens, cacheTokens: 0 });
  assert.equal(usageText({ '5h': w(1, 950, 20), '24h': w(1234, 45_230_000, 310_400), month: w(5000, 1_200_000_000, 9_990_000) }), [
    'Last 5 hours: 1 request, 950 tokens in, 20 out',
    'Last 24 hours: 1,234 requests, 45.2M tokens in, 310K out',
    'This month: 5,000 requests, 1.2B tokens in, 9.99M out',
    'Tokens in include the cache.',
  ].join('\n'));
  assert.equal(usageText(undefined), 'No usage this month yet.');
});

test('status reads in two lines', () => {
  assert.equal(statusText({ seat: 's@x', works: true, key: 'on' }), 'Seat: s@x works\nKey: on');
  assert.equal(statusText({ seat: 's@x', works: false, key: 'paused' }), 'Seat: s@x needs a re-login, send /login\nKey: paused until you sign in again');
  assert.equal(statusText({ seat: null, works: false, key: 'off' }), 'Seat: none of your own\nKey: turned off by an admin');
});
