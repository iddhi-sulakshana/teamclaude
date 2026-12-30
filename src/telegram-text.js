// What the Telegram bot (telegram-bot.js) says. Every reply is Telegram HTML,
// so whatever is not written here (a user, a seat, a link) goes through
// escapeHtml on its way in.

import { buildQuotaSummary } from './quota-summary.js';

/** @typedef {{ label: '5-hour'|'Week'|'Fable', remaining: number, resetAt: number|null }} LimitRow */

/**
 * @param {string} text
 * @returns {string}
 */
export function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * A user's name, as a tag that notifies them when their account is known.
 * @param {string} name
 * @param {number|null} id
 * @returns {string}
 */
export function mention(name, id) {
  return id ? `<a href="tg://user?id=${id}">${escapeHtml(name)}</a>` : escapeHtml(name);
}

/**
 * @param {number} ms
 * @param {string} timeZone
 * @returns {{ day: string, weekday: string, time: string }}
 */
function dateParts(ms, timeZone) {
  /** @type {Record<string, string>} */
  const p = {};
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit',
  });
  for (const { type, value } of format.formatToParts(ms)) p[type] = value;
  return { day: `${p.year}-${p.month}-${p.day}`, weekday: p.weekday, time: `${p.hour}:${p.minute}` };
}

/**
 * A moment as people there would say it: `14:10` today, else `Thu 09:30`.
 * @param {number} ms
 * @param {number} now
 * @param {string} timeZone
 * @returns {string}
 */
export function clock(ms, now, timeZone) {
  const at = dateParts(ms, timeZone);
  return at.day === dateParts(now, timeZone).day ? at.time : `${at.weekday} ${at.time}`;
}

/** The quota windows /limits reads, each with the field its reset is under. */
const WINDOWS = [['unified5h', 'unified5hReset'], ['unified7d', 'unified7dReset'], ['unified7dFable', 'unified7dFableReset']];

/**
 * An account as buildQuotaSummary reads it, with every window that has reset
 * since it was last measured counted as full again. A copy: the running
 * account forgets such a window itself, the next time it is considered.
 * @param {any} account
 * @param {number} now
 * @returns {any}
 */
function withRolledWindows(account, now) {
  const quota = { ...account.quota };
  for (const [used, reset] of WINDOWS) {
    if (quota[used] != null && quota[reset] != null && quota[reset] <= now) {
      quota[used] = 0;
      quota[reset] = null;
    }
  }
  return { ...account, quota };
}

/**
 * What is left in the pool: totals only, so nobody learns from them which
 * seats are held for admins. Seats that cannot serve are left out, and Fable
 * counts only the seats that report a Fable window of their own.
 * @param {any[]} accounts the running accounts
 * @param {number} now
 * @returns {LimitRow[]}
 */
export function poolLimits(accounts, now) {
  const serving = accounts.filter(a => !a.disabled && a.status !== 'error').map(a => withRolledWindows(a, now));
  const all = buildQuotaSummary(serving).aggregate;
  const fable = buildQuotaSummary(serving.filter(a => a.quota.unified7dFable != null)).aggregate;
  /** @type {[LimitRow['label'], any][]} */
  const rows = [['5-hour', all.fiveHour], ['Week', all.weeklyShared], ['Fable', fable.weeklyFable]];
  return rows.filter(([, total]) => total)
    .map(([label, total]) => ({ label, remaining: total.remaining, resetAt: total.nextResetAt }));
}

/**
 * @param {LimitRow[]} rows
 * @param {number} now
 * @param {string} timeZone
 * @returns {string}
 */
export function limitsText(rows, now, timeZone) {
  if (!rows.length) return 'No quota readings yet.';
  // Rounded down, so nothing reads as untouched, or as left, when it is not.
  const lines = rows.map(({ label, remaining, resetAt }) => `${label.padEnd(6)}  ${Math.floor(remaining * 100 + 1e-9)}% left`
    + (resetAt == null ? '' : `, first reset ${clock(resetAt, now, timeZone)}`));
  return `<pre>${lines.join('\n')}</pre>`;
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 3 });
const whole = new Intl.NumberFormat('en');

/**
 * @param {any} windows one client's `windows` (client-usage.js), absent when all are empty
 * @returns {string}
 */
export function usageText(windows) {
  if (!windows) return 'No usage this month yet.';
  const line = (/** @type {string} */ label, /** @type {any} */ w) =>
    `${label}: ${whole.format(w.requests)} ${w.requests === 1 ? 'request' : 'requests'}, ${compact.format(w.inputTokens)} tokens in, ${compact.format(w.outputTokens)} out`;
  return [
    line('Last 5 hours', windows['5h']),
    line('Last 24 hours', windows['24h']),
    line('This month', windows.month),
    'Tokens in include the cache.',
  ].join('\n');
}

const KEY_STATES = { on: 'on', paused: 'paused until you sign in again', off: 'turned off by an admin' };

/**
 * @param {{ seat: string|null, works: boolean, key: 'on'|'paused'|'off' }} state
 * @returns {string}
 */
export function statusText({ seat, works, key }) {
  const about = seat ? `${escapeHtml(seat)} ${works ? 'works' : 'needs a re-login, send /login'}` : 'none of your own';
  return `Seat: ${about}\nKey: ${KEY_STATES[key]}`;
}

/**
 * @param {{ tag: string, seat: string, paused: boolean }} about `tag` from mention(), already HTML
 * @returns {string}
 */
export function announceText({ tag, seat, paused }) {
  return `${tag} your Claude seat (${escapeHtml(seat)}) needs a re-login${paused ? ', so your key is paused' : ''}. Send /login when you have 2 minutes.`;
}

/**
 * @param {{ seat: string, url: string, until: string }} link
 * @returns {string}
 */
export function linkText({ seat, url, until }) {
  return [
    `Sign in as ${escapeHtml(seat)}: <a href="${escapeHtml(url)}">sign-in link</a> (valid until ${until})`,
    '1. Open it, in a private window if you use another Claude account.',
    '2. Click Authorize. Claude shows a long code with a # in the middle.',
    '3. Paste that code here.',
  ].join('\n');
}

export const TEXT = {
  done: 'Done. Your seat works again and your key is back on.',
  doneKeyOff: 'Done. Your seat works again. Your key is still off: an admin turned it off.',
  /** @param {string} seat @param {string} other the seat that still pauses the key */
  doneStillPaused: (seat, other) => `Done. ${escapeHtml(seat)} works again, but your key stays paused: ${escapeHtml(other)} needs a re-login too. Send /login for it.`,
  badCode: "Claude didn't accept that code. Copy it again and paste the whole thing.",
  /** @param {string} seat */
  wrongSeat: seat => `You signed in with a different Claude account, so nothing was saved. Sign in as ${escapeHtml(seat)} with this new link:`,
  lapsed: 'That link has run out. Send /login for a new one.',
  notYours: "That code is for someone else's seat, so I left it alone.",
  emailLink: "That's the sign-in link from Claude's email, not the code. It can open your account, so please delete that message. Open the email link yourself, then open my link again and click Authorize. Claude then shows a long code with a # in the middle: paste that here.",
  unknown: "I don't know which TeamClaude user you are. Ask an admin to link your Telegram account.",
  noSeat: "You have no Claude seat of your own, so there's nothing to sign in to.",
  failed: 'Something went wrong on the server and nothing was confirmed. Send /login to try again, or tell an admin.',
};
