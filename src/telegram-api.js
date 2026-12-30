// The Telegram Bot API, as much of it as telegram-bot.js needs: one POST per
// call. The token is part of every URL, so whatever goes wrong comes out as a
// new error with the token taken out, and never with the original attached.

const DEFAULT_TIMEOUT_MS = 15_000;

export class TelegramError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: number|null, retryAfterMs?: number|null, migrateTo?: number|null }} [details]
   */
  constructor(message, { code = null, retryAfterMs = null, migrateTo = null } = {}) {
    super(message);
    this.name = 'TelegramError';
    /** The HTTP status, or null when there was no answer. */
    this.code = code;
    /** How long Telegram asked us to wait. */
    this.retryAfterMs = retryAfterMs;
    /** The group's new id, when it was upgraded to a supergroup. */
    this.migrateTo = migrateTo;
  }
}

export class TelegramApi {
  /** @param {{ token: string, apiBase: string, fetchFn?: typeof fetch }} opts */
  constructor({ token, apiBase, fetchFn = fetch }) {
    this._token = token;
    this._apiBase = apiBase;
    this._fetch = fetchFn;
  }

  /**
   * @param {string} text
   * @returns {string}
   */
  _redact(text) {
    // The half after the colon is the secret one, and may be quoted alone.
    const secret = this._token.slice(this._token.indexOf(':') + 1);
    let safe = text;
    for (const part of [this._token, encodeURIComponent(this._token), secret]) {
      if (part) safe = safe.replaceAll(part, '[token]');
    }
    return safe;
  }

  /**
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<any>} Telegram's `result`
   */
  async call(method, params = {}, { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
    const ended = new AbortController();
    const end = () => ended.abort();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; end(); }, timeoutMs);
    signal?.addEventListener('abort', end, { once: true });
    if (signal?.aborted) end();
    try {
      const res = await this._fetch(`${this._apiBase}/bot${this._token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: ended.signal,
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.ok === true) return body.result;
      const wait = Number(body?.parameters?.retry_after);
      const moved = Number(body?.parameters?.migrate_to_chat_id);
      throw new TelegramError(this._redact(`${method}: HTTP ${res.status} ${body?.description || 'with no usable answer'}`), {
        code: res.status,
        retryAfterMs: wait > 0 ? wait * 1000 : null,
        migrateTo: Number.isSafeInteger(moved) && moved ? moved : null,
      });
    } catch (err) {
      if (err instanceof TelegramError) throw err;
      const e = /** @type {any} */ (err);
      const why = timedOut ? `timed out after ${timeoutMs} ms` : `${e?.message || e}${e?.cause?.code ? ` (${e.cause.code})` : ''}`;
      throw new TelegramError(this._redact(`${method}: ${why}`));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', end);
    }
  }
}
