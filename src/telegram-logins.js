// Sign-in links handed out in a Telegram group, where everyone sees both the
// link and the code that comes back. The code is useless without the verifier
// PendingLogins keeps here; what this adds is whose login it is, so that only
// the seat's owner can finish it, and for which seat.

import { PendingLogins } from './pending-logins.js';

/** Links open at once: one per person, so this is a bound, not a working limit. */
const MAX_LINKS = 50;

// Claude shows `code#state`; the state is 32 bytes in base64url (oauth.js).
const CODE = /^[\w-]{20,}$/;
const STATE = /^[\w-]{43}$/;
const CODE_AND_STATE = /(?<![\w-])([\w-]{20,})#([\w-]{43})(?![\w-])/;
const CALLBACK_HOSTS = ['console.anthropic.com', 'platform.claude.com'];

/**
 * What a message holds for a login, wherever in the text it is: the code (bare
 * or in the callback link), or the sign-in link from Claude's email, which
 * people paste by mistake. Null for everything else, which is most of a group.
 * @param {string} text
 * @returns {{ kind: 'code', code: string, state: string } | { kind: 'email-link' } | null}
 */
export function readPaste(text) {
  for (const link of text.match(/https:\/\/[^\s<>"`]+/g) || []) {
    if (/^https:\/\/claude\.(ai|com)\/magic-link\b/.test(link)) return { kind: 'email-link' };
    if (!URL.canParse(link)) continue;
    const url = new URL(link);
    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    if (CALLBACK_HOSTS.includes(url.hostname) && url.pathname === '/oauth/code/callback' && CODE.test(code) && STATE.test(state)) {
      return { kind: 'code', code, state };
    }
  }
  const pasted = CODE_AND_STATE.exec(text);
  return pasted && { kind: 'code', code: pasted[1], state: pasted[2] };
}

/**
 * @typedef {'ok'|'bad-code'|'wrong-seat'|'failed'} LoginResult how a login the server tried came out
 * @typedef {LoginResult|'lapsed'|'not-yours'|'busy'} PasteResult
 * @typedef {(pending: import('./pending-logins.js').Login, code: string, seat: string) => Promise<LoginResult>} FinishLogin
 */

export class OwnerLogins {
  /**
   * @param {{ begin: () => import('./pending-logins.js').Login, finish: FinishLogin, now?: () => number }} opts
   */
  constructor({ begin, finish, now = () => Date.now() }) {
    this._begin = begin;
    this._finish = finish;
    this._pending = new PendingLogins({ now, max: MAX_LINKS });
    /** @type {Map<string, { user: string, seat: string, busy: boolean }>} by state */
    this._owners = new Map();
  }

  /**
   * A sign-in link for a user's own seat, in place of any they had.
   * @param {string} user
   * @param {string} seat
   * @returns {{ url: string, expiresAt: number }}
   */
  start(user, seat) {
    this._pending.sweep();
    for (const [state, owner] of this._owners) {
      if (owner.user === user || !this._pending.pending.has(state)) this._drop(state);
    }
    const { url, state, expiresAt } = this._pending.add(this._begin());
    this._owners.set(state, { user, seat, busy: false });
    return { url, expiresAt };
  }

  /** @param {string} state */
  _drop(state) {
    this._pending.done(state);
    this._owners.delete(state);
  }

  /**
   * Finish a login with what a user pasted. Whose it is comes before anything
   * is spent, so nobody can use up someone else's tries. A mistyped code keeps
   * the link (PendingLogins allows five); any other outcome ends it, because
   * upstream has then redeemed the code.
   * @param {string} user
   * @param {{ code: string, state: string }} paste
   * @returns {Promise<{ result: PasteResult, seat: string|null }>}
   */
  async finish(user, { code, state }) {
    const owner = this._owners.get(state);
    if (!owner) return { result: 'lapsed', seat: null };
    if (owner.user !== user) return { result: 'not-yours', seat: null };
    if (owner.busy) return { result: 'busy', seat: owner.seat };
    const pending = this._pending.use(state);
    if (!pending) {
      this._drop(state);
      return { result: 'lapsed', seat: null };
    }
    owner.busy = true;
    /** @type {LoginResult} */
    let result = 'failed';
    try {
      result = await this._finish(pending, code, owner.seat);
    } catch {
      // The server logs its own failures; the answer here is the same.
    }
    owner.busy = false;
    if (result !== 'bad-code') this._drop(state);
    return { result, seat: owner.seat };
  }
}
