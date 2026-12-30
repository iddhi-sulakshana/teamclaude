// The re-login bot: it sits in the team's Telegram group, tags the owner of a
// seat that needs a re-login, hands them a sign-in link, and finishes the login
// with the code they paste. Four commands, one group, no Claude involved.
//
// It runs inside the server because that is where a dead seat is seen and a
// login is finished, so its first duty is to be no trouble there: it holds
// nothing a request waits for, and every failure of its own or of Telegram's
// ends in a log line. It reads the whole group, since people paste a code
// without replying to anything, and drops whatever is not for it unread by
// anyone: never stored, never logged.

import { safeLine } from './safe-text.js';
import { seatPauseFor, userDisabled } from './server.js';
import { TelegramError } from './telegram-api.js';
import { telegramFor, userForTelegram } from './telegram-config.js';
import { readPaste } from './telegram-logins.js';
import { TEXT, announceText, clock, limitsText, linkText, mention, poolLimits, statusText, usageText } from './telegram-text.js';

const TICK_MS = 30_000;
const REMIND_MS = 24 * 3600_000;
/** How long a seat must work before its announcement is forgotten. After a
 * restart a dead seat reads as active until its first token refresh fails, and
 * forgetting it then would announce it a second time. */
const RECOVERED_MS = 10 * 60_000;
/** Telegram hands over up to a day of messages after an outage. */
const STALE_MS = 5 * 60_000;
const POLL_SECONDS = 50;
const FIRST_WAIT_MS = 1000;
const MAX_WAIT_MS = 60_000;

const COMMANDS = {
  login: 'Get a sign-in link for your own Claude seat',
  status: 'See if your seat works and your key is on',
  usage: 'See your own usage',
  limits: "See what's left in the pool",
};

/**
 * @param {number} ms
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
function pause(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener('abort', done);
  });
}

export class TelegramBot {
  /**
   * @param {{
   *   api: import('./telegram-api.js').TelegramApi,
   *   chatId: number,
   *   timeZone: string,
   *   logins: import('./telegram-logins.js').OwnerLogins,
   *   getAccounts: () => any[],
   *   getProxyConfig: () => any,
   *   getUsage: (name: string) => any,
   *   now?: () => number,
   *   log?: (line: string) => void,
   *   saved?: any,
   *   sleep?: (ms: number, signal: AbortSignal) => Promise<void>,
   * }} opts `saved` is an earlier exportState()
   */
  constructor({ api, chatId, timeZone, logins, getAccounts, getProxyConfig, getUsage, now = () => Date.now(), log = line => console.log(line), saved = null, sleep = pause }) {
    this._api = api;
    this._chatId = chatId;
    this._timeZone = timeZone;
    this._logins = logins;
    this._getAccounts = getAccounts;
    this._getProxyConfig = getProxyConfig;
    this._getUsage = getUsage;
    this._now = now;
    this._log = log;
    this._sleep = sleep;
    /** @type {string|null} the bot's own username, once Telegram has said it */
    this._username = null;
    this._introduced = false;
    this._stop = new AbortController();
    /** @type {ReturnType<typeof setInterval>|null} */
    this._timer = null;
    this._ticking = false;
    /** @type {Map<string, string>} the last failure logged, by what was being done */
    this._failing = new Map();
    /** @type {Map<string, number>} when each dead seat was last announced */
    this._announced = new Map();
    for (const [seat, at] of Object.entries(saved?.announced || {})) {
      if (typeof at === 'number' && Number.isFinite(at)) this._announced.set(seat, at);
    }
    /** @type {Map<string, number>} since when an announced seat has worked again */
    this._workingSince = new Map();
  }

  start() {
    if (this._timer || this._stop.signal.aborted) return;
    this._timer = setInterval(() => { void this.tick(); }, TICK_MS);
    this._timer.unref?.();
    void this._poll();
  }

  stop() {
    this._stop.abort();
    if (this._timer) clearInterval(this._timer);
  }

  /** What the state file keeps, so a restart does not announce a seat again. */
  exportState() {
    return { announced: Object.fromEntries(this._announced) };
  }

  /** @param {string} line */
  _say(line) {
    this._log(`[TeamClaude] Telegram: ${line}`);
  }

  /**
   * Log a failure, once for as long as it stays the same one.
   * @param {string} doing
   * @param {unknown} err
   */
  _failed(doing, err) {
    const why = safeLine(/** @type {any} */ (err)?.message || err, 200);
    if (this._failing.get(doing) === why) return;
    this._failing.set(doing, why);
    this._say(`${doing} failed: ${why}`);
  }

  // ── listening ──────────────────────────────────────────────

  async _poll() {
    const { signal } = this._stop;
    let wait = 0;
    /** @type {number|undefined} */
    let offset;
    while (!signal.aborted) {
      try {
        if (!this._introduced) await this._introduce();
        const updates = await this._api.call('getUpdates', { offset, timeout: POLL_SECONDS, allowed_updates: ['message'] }, {
          timeoutMs: (POLL_SECONDS + 10) * 1000, signal,
        });
        if (!Array.isArray(updates)) throw new TelegramError('getUpdates: the answer is not a list');
        wait = 0;
        this._failing.delete('listening');
        for (const update of updates) {
          if (Number.isSafeInteger(update?.update_id)) offset = update.update_id + 1;
          // Not awaited: finishing a login can take as long as Claude does, and
          // the rest of the group should not wait for it.
          if (update?.message) void this.handle(update.message);
        }
      } catch (err) {
        if (signal.aborted) return;
        this._failed('listening', err);
        wait = Math.min(MAX_WAIT_MS, wait ? wait * 2 : FIRST_WAIT_MS);
        await this._sleep((err instanceof TelegramError && err.retryAfterMs) || wait, signal);
      }
    }
  }

  /** Learn the bot's username and list its commands. Neither is needed to
   * answer a plain command, so a failure waits for the next poll. */
  async _introduce() {
    const { signal } = this._stop;
    try {
      this._username = String((await this._api.call('getMe', {}, { signal })).username);
      await this._api.call('setMyCommands', {
        commands: Object.entries(COMMANDS).map(([command, description]) => ({ command, description })),
      }, { signal });
      this._introduced = true;
      this._failing.delete('starting');
    } catch (err) {
      if (!signal.aborted) this._failed('starting', err);
    }
  }

  /**
   * One message from Telegram. Never throws: there is nobody to catch it.
   * @param {any} message
   * @returns {Promise<void>}
   */
  async handle(message) {
    try {
      await this._answer(message);
    } catch (err) {
      this._failed('answering', err);
    }
  }

  /** @param {any} message */
  async _answer(message) {
    if (message?.chat?.id !== this._chatId) return;
    if (Number.isSafeInteger(message.migrate_to_chat_id)) { this._moveTo(message.migrate_to_chat_id); return; }
    const text = message.text;
    if (typeof text !== 'string' || !message.from || message.from.is_bot) return;
    if (!(this._now() - message.date * 1000 <= STALE_MS)) return;

    const command = this._commandIn(text);
    const paste = command ? null : readPaste(text);
    if (!command && !paste) return;
    const reply = (/** @type {string} */ html) => this._send(html, message.message_id);
    if (paste?.kind === 'email-link') { await reply(TEXT.emailLink); return; }

    const user = userForTelegram(this._getProxyConfig(), message.from.id);
    if (!user) await reply(TEXT.unknown);
    else if (paste) await this._finishLogin(user, paste, reply);
    else if (command === 'login') await reply(this._link(user, this._seatOf(user)));
    else if (command === 'status') await reply(this._status(user));
    else if (command === 'usage') await reply(usageText(this._getUsage(user)));
    else if (command === 'limits') await reply(limitsText(poolLimits(this._getAccounts(), this._now()), this._now(), this._timeZone));
  }

  /**
   * The command a message starts with, unless it is addressed to another bot.
   * @param {string} text
   * @returns {string|null}
   */
  _commandIn(text) {
    const found = /^\/([a-z]+)(?:@(\w+))?(?=\s|$)/i.exec(text);
    if (!found) return null;
    const [, name, bot] = found;
    if (bot && bot.toLowerCase() !== this._username?.toLowerCase()) return null;
    return Object.hasOwn(COMMANDS, name.toLowerCase()) ? name.toLowerCase() : null;
  }

  // ── answers ────────────────────────────────────────────────

  /**
   * A user's own seat: the one that needs a re-login, if they have several.
   * @param {string} user
   * @returns {any|null}
   */
  _seatOf(user) {
    const seats = this._getAccounts().filter(a => a.owner === user);
    return seats.find(a => a.status === 'error') || seats[0] || null;
  }

  /**
   * @param {string} user
   * @returns {'on'|'paused'|'off'}
   */
  _keyOf(user) {
    const proxy = this._getProxyConfig();
    if (userDisabled(proxy, user)) return 'off';
    return seatPauseFor(this._getAccounts(), proxy, user) ? 'paused' : 'on';
  }

  /** @param {string} user */
  _status(user) {
    const seat = this._seatOf(user);
    return statusText({ seat: seat?.name ?? null, works: seat?.status !== 'error', key: this._keyOf(user) });
  }

  /**
   * @param {string} user
   * @param {any|null} seat
   */
  _link(user, seat) {
    if (!seat) return TEXT.noSeat;
    const { url, expiresAt } = this._logins.start(user, seat.name);
    return linkText({ seat: seat.name, url, until: clock(expiresAt, this._now(), this._timeZone) });
  }

  /**
   * @param {string} user
   * @param {{ code: string, state: string }} paste
   * @param {(html: string) => Promise<void>} reply
   */
  async _finishLogin(user, paste, reply) {
    const { result, seat: name } = await this._logins.finish(user, paste);
    if (result === 'busy') return;
    if (result === 'lapsed') { await reply(TEXT.lapsed); return; }
    if (result === 'not-yours') { await reply(TEXT.notYours); return; }
    if (result === 'bad-code') { await reply(TEXT.badCode); return; }
    const seat = this._getAccounts().find(a => a.name === name);
    if (result === 'wrong-seat' && seat) {
      await reply(`${TEXT.wrongSeat(seat.name)}\n${this._link(user, seat)}`);
      return;
    }
    // The seat's own word, not the login call's: this is what the key gates read.
    if (result !== 'ok' || !seat || seat.status === 'error') { await reply(TEXT.failed); return; }
    this._say(`"${safeLine(seat.name, 64)}" signed in again, by ${safeLine(user, 64)}`);
    this._announced.delete(seat.name);
    await reply(this._keyOf(user) === 'off' ? TEXT.doneKeyOff : TEXT.done);
  }

  // ── dead seats ─────────────────────────────────────────────

  /** Announce the owned seats that need a re-login, each once a day. */
  async tick() {
    if (this._ticking) return;
    this._ticking = true;
    try {
      for (const seat of this._getAccounts().filter(a => a.owner)) {
        if (seat.status === 'error') await this._announce(seat);
        else this._recovering(seat.name);
      }
    } catch (err) {
      this._failed('checking seats', err);
    } finally {
      this._ticking = false;
    }
  }

  /** @param {any} seat */
  async _announce(seat) {
    this._workingSince.delete(seat.name);
    const last = this._announced.get(seat.name);
    if (last !== undefined && this._now() - last < REMIND_MS) return;
    const proxy = this._getProxyConfig();
    try {
      await this._send(announceText({
        tag: mention(seat.owner, telegramFor(proxy, seat.owner)),
        seat: seat.name,
        paused: this._keyOf(seat.owner) === 'paused',
      }));
    } catch (err) {
      this._failed('announcing a seat', err);
      return;
    }
    this._announced.set(seat.name, this._now());
  }

  /** @param {string} name */
  _recovering(name) {
    if (!this._announced.has(name)) return;
    const since = this._workingSince.get(name);
    if (since === undefined) {
      this._workingSince.set(name, this._now());
    } else if (this._now() - since >= RECOVERED_MS) {
      this._announced.delete(name);
      this._workingSince.delete(name);
    }
  }

  // ── sending ────────────────────────────────────────────────

  /**
   * Post in the group, as a reply when `replyTo` is given. One more try when
   * Telegram says how to go on: after the wait it asks for, or at the group's
   * new id.
   * @param {string} html
   * @param {number} [replyTo]
   */
  async _send(html, replyTo) {
    const post = () => this._api.call('sendMessage', {
      chat_id: this._chatId,
      text: html,
      parse_mode: 'HTML',
      // Telegram would otherwise open the sign-in link to draw a preview of it.
      link_preview_options: { is_disabled: true },
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    });
    try {
      await post();
    } catch (err) {
      if (!(err instanceof TelegramError)) throw err;
      if (err.migrateTo) this._moveTo(err.migrateTo);
      else if (err.retryAfterMs && err.retryAfterMs <= MAX_WAIT_MS) await this._sleep(err.retryAfterMs, this._stop.signal);
      else throw err;
      await post();
    }
    this._failing.delete(replyTo ? 'answering' : 'announcing a seat');
  }

  /** @param {number} chatId */
  _moveTo(chatId) {
    if (chatId === this._chatId) return;
    this._chatId = chatId;
    this._say(`the group has a new ID; set proxy.telegram.chatId to ${chatId}`);
  }
}
