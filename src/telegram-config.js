// proxy.telegram, the settings of the re-login bot (telegram-bot.js), and
// clientKeys[].telegramId, which says whose Telegram account is whose. People
// are matched by account id because a username can change hands, and the id is
// never shown: status answers names and roles only.

const DEFAULT_API_BASE = 'https://api.telegram.org';

/**
 * @typedef {{ enabled: boolean, tokenFile: string, chatId: number, timeZone: string, apiBase: string, problem: string|null }} TelegramConfig
 */

/**
 * A Telegram id as a number, or 0 for anything that is not one. Ids are whole
 * numbers (negative for a group) and may have been written as a string.
 * @param {unknown} value
 * @returns {number}
 */
function telegramId(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return 0;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : 0;
}

/**
 * @param {unknown} name
 * @returns {string}
 */
function timeZoneOr(name) {
  if (typeof name !== 'string' || !name.trim()) return 'UTC';
  try {
    return new Intl.DateTimeFormat('en', { timeZone: name.trim() }).resolvedOptions().timeZone;
  } catch {
    return 'UTC';
  }
}

/**
 * `proxy.telegram` with every value usable. Only a literal `true` switches the
 * bot on; `problem` says why one that is on cannot run.
 * @param {any} raw
 * @returns {TelegramConfig}
 */
export function telegramConfig(raw) {
  const text = (/** @type {unknown} */ v) => (typeof v === 'string' ? v.trim() : '');
  const tokenFile = text(raw?.tokenFile);
  const chatId = telegramId(raw?.chatId);
  return {
    enabled: raw?.enabled === true,
    tokenFile,
    chatId,
    timeZone: timeZoneOr(raw?.timeZone),
    apiBase: (text(raw?.apiBase) || DEFAULT_API_BASE).replace(/\/+$/, ''),
    problem: !tokenFile ? 'proxy.telegram.tokenFile is not set'
      : !chatId ? 'proxy.telegram.chatId is not a number'
        : null,
  };
}

/**
 * The users who have a Telegram account, one row per clientKeys entry.
 * @param {any} proxyConfig
 * @returns {{ name: string, id: number }[]}
 */
function linkedUsers(proxyConfig) {
  const keys = Array.isArray(proxyConfig?.clientKeys) ? proxyConfig.clientKeys : [];
  return keys
    .filter((/** @type {any} */ e) => typeof e?.name === 'string' && telegramId(e.telegramId))
    .map((/** @type {any} */ e) => ({ name: e.name.trim(), id: telegramId(e.telegramId) }));
}

/**
 * The user a Telegram account belongs to. An account listed under two
 * different users is neither: a guess could hand one the other's sign-in link.
 * @param {any} proxyConfig
 * @param {number} id
 * @returns {string|null}
 */
export function userForTelegram(proxyConfig, id) {
  const names = new Set(linkedUsers(proxyConfig).filter(u => u.id === id).map(u => u.name));
  return names.size === 1 ? [...names][0] : null;
}

/**
 * @param {any} proxyConfig
 * @param {string} name
 * @returns {number|null}
 */
export function telegramFor(proxyConfig, name) {
  return linkedUsers(proxyConfig).find(u => u.name === name)?.id ?? null;
}
