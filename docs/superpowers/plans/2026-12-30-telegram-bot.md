# Telegram bot for seat re-logins: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Telegram bot inside the teamclaude server that tags a seat's owner when the seat needs a re-login, gives them a sign-in link, and finishes the login from the code they paste.

**Architecture:** The server starts a `TelegramBot` once it is listening. The bot long-polls Telegram, answers four commands in one group, and checks for dead seats every 30 seconds. Logins reuse `beginPastedCodeLogin`, `completePastedCodeLogin` and `upsertOAuthAccount`, plus a new check that refuses any account but the expected seat before the config is written. Settings, the Telegram client, message texts, logins and the bot loop each get their own file, and the bot gets everything else through injected functions.

**Tech Stack:** Node ESM, global `fetch`, `node:test` + `node:assert/strict`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-30-telegram-bot-design.md`

## Global Constraints

- Off unless `proxy.telegram.enabled === true`. The `telegram` block is read at start; `clientKeys[].telegramId` applies on reload.
- The bot answers only in `chatId`. Private chats and other groups are ignored.
- Links and pastes are for the seat's owner only, admins included.
- Messages that are not a command, a login code, a callback link or a Claude email sign-in link are dropped: never stored, logged or answered.
- The token appears in no log line, error or status reply. A `telegramId` appears in no status reply.
- No bot error may reach a proxy request or end the process.
- `/limits` shows pool totals only: no seat names, nothing about seats held for admins.
- The repo is public: no real names, emails, Telegram IDs, chat IDs or server addresses in code, tests or docs.
- New files in `src/` must have zero strict type errors (`bun run typecheck:strict` fails on any), so type them with JSDoc.
- Tests run on `hetzner-iddhi`, never on the laptop: `rsync -az --delete --exclude .git --exclude node_modules --exclude .scratch ./ hetzner-iddhi:/root/work/teamclaude/`, then `ssh hetzner-iddhi 'cd /root/work/teamclaude && bun install --frozen-lockfile >/dev/null && PATH=/root/.local/share/fnm/node-versions/v26.13.1/installation/bin:$PATH node --test --test-timeout=120000 <files>'`. Lint and type checks may run on the laptop.
- Work on branch `feat/telegram-bot`. Commit after each task, with no AI co-author or attribution lines. Push, merge and deploy only in Task 8, after the user says so.

## Review Focus

1. The bot comes back after an outage and Telegram delivers hours of queued commands: anything older than 5 minutes is dropped (Task 6).
2. A code pasted with text around it, or a command with extra text or `@botname` after it, still works; a command for another bot is ignored (Tasks 5 and 6).
3. The same code pasted twice while the first is being finished: one login, one confirmation, no "code not accepted" (Task 5).
4. A quota window whose reset time has passed: `/limits` shows no reset time in the past (Task 4).
5. The bot is switched on before it is in the group: failed announcements are retried, not counted as sent (Task 6).

---

### Task 1: Only the expected seat

**Files:**
- Modify: `src/identity.js` (after `findUpsertTarget`)
- Modify: `src/index.js`: `upsertOAuthAccount` (~2763) and `hooks.finishLogin` (~785)
- Test: `test/expected-seat.test.js`

**Interfaces:**
- Produces: `class WrongSeatError extends Error` and `refuseOtherSeat(accounts: any[], idx: number, expect: string|null): void` in `src/identity.js`. It throws `WrongSeatError` when `expect` is set and `accounts[idx]?.name !== expect`.
- Produces: `upsertOAuthAccount(..., { fatal, notify, expect = null })`.
- Produces, inside `serverCommand` in `src/index.js`: `finishSeatLogin(pending, code: string, seat: string): Promise<'ok'|'bad-code'|'wrong-seat'|'failed'>`, which exchanges the code, saves with `expect: seat` and `source: 'telegram'`, then reloads. Task 7 hands it to the bot.

- [ ] **Step 1: Write the failing tests**
  - `the expected seat passes; another seat or a new account is refused`: with accounts `a@x`, `b@x`: `(accounts, 0, 'a@x')` returns; `(accounts, 1, 'a@x')` and `(accounts, -1, 'a@x')` throw `WrongSeatError`; `(accounts, -1, null)` returns.
  - `a refused login leaves the config file as it was`: write a config to a temp path, call `atomicConfigUpdate(c => { refuseOtherSeat(c.accounts, -1, 'a@x'); c.accounts.push({ name: 'new' }); })`; it rejects with `WrongSeatError` and the file's bytes are unchanged.
- [ ] **Step 2: Run them.** Expected: FAIL, no such export.
- [ ] **Step 3: Implement.** In `upsertOAuthAccount`, call `refuseOtherSeat` right after `idx` is found and before any row changes. `finishSeatLogin` maps a failed exchange to `bad-code`, `WrongSeatError` to `wrong-seat`, and anything else to `failed`, logging the last with `safeLine`. The dashboard's `finishLogin` keeps its behaviour.
- [ ] **Step 4: Run** `test/expected-seat.test.js test/add-account.test.js test/cli-login-api-atomic.test.js`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(login): refuse a login that is not the expected seat`

### Task 2: Settings, people and the 403 message

**Files:**
- Create: `src/telegram-config.js`
- Modify: `src/server.js`: `seatPausedMessage` (~513) and its two callers (~703, ~1842)
- Test: `test/telegram-config.test.js`, `test/seat-relogin-pause.test.js`, `test/server-user-controls.test.js`

**Interfaces:**
- Produces: `telegramConfig(raw: any): { enabled: boolean, tokenFile: string, chatId: number, timeZone: string, apiBase: string, problem: string|null }`. `apiBase` defaults to `https://api.telegram.org`; it exists for a self-hosted Bot API server and for tests.
- Produces: `userForTelegram(proxyConfig: any, id: number): string|null` and `telegramFor(proxyConfig: any, name: string): number|null`.
- Produces: `seatPausedMessage(seat: string, viaTelegram = false): string`.

- [ ] **Step 1: Write the failing tests**
  - `only a literal true switches the bot on`: `enabled: 'true'` gives `false`.
  - `a missing token file or chat is a problem, not a crash`: `problem` is `'proxy.telegram.tokenFile is not set'` or `'proxy.telegram.chatId is not a number'`; `chatId: '-5'` is read as `-5`.
  - `an unknown time zone falls back to UTC`.
  - `a Telegram account finds its user`: number and numeric-string `telegramId` both match; an unknown ID gives `null`; an ID listed under two different names gives `null`.
  - `a role change and a key rotation keep telegramId`: through `setClientKeyRole` and `rotateClientKey`.
  - In `server-user-controls.test.js`, `status never carries a telegramId`: the operator's status body does not contain the ID.
  - In `seat-relogin-pause.test.js`, `with the bot on, a paused user is sent to Telegram`, through both the base gate and a MITM tunnel. The message is exactly: `Your Claude seat (bob@x) needs a re-login, so your key is paused. Send /login to the bot in the Telegram group; your key turns back on by itself once you've signed in.` With the bot off, the message is unchanged.
- [ ] **Step 2: Run them.** Expected: the new tests FAIL, except the role/rotation and status ones, which stay as pins.
- [ ] **Step 3: Implement.** Both callers pass `config.proxy?.telegram?.enabled === true`.
- [ ] **Step 4: Run the three files.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(telegram): settings, and who is who`

### Task 3: Telegram client

**Files:**
- Create: `src/telegram-api.js`
- Create: `test-helpers/fake-telegram.js`
- Test: `test/telegram-api.test.js`

**Interfaces:**
- Produces: `class TelegramApi { constructor({ token, apiBase, fetchFn = fetch }); call(method: string, params?: object, opts?: { timeoutMs?: number, signal?: AbortSignal }): Promise<any> }`. It returns Telegram's `result`.
- Produces: `class TelegramError extends Error { code: number|null; retryAfterMs: number|null; migrateTo: number|null }`.
- Produces: `startFakeTelegram(): Promise<{ apiBase, token, sent: { method, params }[], push(message), failNext(status, body), stop() }>`. `push` queues an update for `getUpdates`; `getMe` answers username `test_bot`.

- [ ] **Step 1: Write the failing tests**
  - `a call returns the result`.
  - `a refusal carries Telegram's code, wait and new chat ID`: `429` with `retry_after: 7` gives `retryAfterMs === 7000`; `parameters.migrate_to_chat_id` gives `migrateTo`.
  - `no error ever contains the token`: for an HTTP error whose description echoes the URL, a non-JSON body, a refused connection, an invalid `apiBase` and a timeout, neither `message`, `stack` nor `String(err.cause)` contains the token.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** POST JSON to `${apiBase}/bot${token}/${method}`; default timeout 15 seconds. Build a new `TelegramError` with the token replaced by `[token]`, and never attach the original as `cause`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(telegram): Bot API client`

### Task 4: What the bot says

**Files:**
- Create: `src/telegram-text.js`
- Test: `test/telegram-text.test.js`

**Interfaces (all pure; replies are Telegram HTML, with every value escaped):**
- `mention(name: string, id: number|null): string` gives `<a href="tg://user?id=ID">name</a>`, or the escaped name when `id` is null.
- `clock(ms: number, now: number, timeZone: string): string` gives `14:10` today, otherwise `Thu 09:30`.
- `poolLimits(accounts: any[], now: number): { label: '5-hour'|'Week'|'Fable', remaining: number, resetAt: number|null }[]`
- `limitsText(rows, now, timeZone)`, `usageText(windows: any)`, `statusText({ seat, works, key: 'on'|'paused'|'off' })`, `announceText({ tag, seat, paused })`, `linkText({ seat, url, until })`, and `TEXT`, the fixed replies below.

Exact copy:

| Key | Text |
|---|---|
| `announceText`, paused | `{tag} your Claude seat ({seat}) needs a re-login, so your key is paused. Send /login when you have 2 minutes.` |
| `announceText`, not paused | `{tag} your Claude seat ({seat}) needs a re-login. Send /login when you have 2 minutes.` |
| `linkText` | `Sign in as {seat}: <a href="{url}">sign-in link</a> (valid until {until})` then the spec's three numbered steps |
| `TEXT.done` | `Done. Your seat works again and your key is back on.` |
| `TEXT.doneKeyOff` | `Done. Your seat works again. Your key is still off: an admin turned it off.` |
| `TEXT.badCode` | `Claude didn't accept that code. Copy it again and paste the whole thing.` |
| `TEXT.wrongSeat(seat)` | `You signed in with a different Claude account, so nothing was saved. Sign in as {seat} with this new link:` followed by `linkText` |
| `TEXT.lapsed` | `That link has run out. Send /login for a new one.` |
| `TEXT.notYours` | `That code is for someone else's seat, so I left it alone.` |
| `TEXT.emailLink` | `That's the sign-in link from Claude's email, not the code. It can open your account, so please delete that message. Open the email link yourself, then open my link again and click Authorize. Claude then shows a long code with a # in the middle: paste that here.` |
| `TEXT.unknown` | `I don't know which TeamClaude user you are. Ask an admin to link your Telegram account.` |
| `TEXT.noSeat` | `You have no Claude seat of your own, so there's nothing to sign in to.` |
| `TEXT.failed` | `Something went wrong on the server and nothing was confirmed. Send /login to try again, or tell an admin.` |

- [ ] **Step 1: Write the failing tests**
  - `names and seats are escaped`: a user named `<b>&"x` cannot add markup.
  - `limits count only seats that can serve`: a disabled seat and one in `error` are left out; the totals are weighted by plan, as `buildQuotaSummary` does.
  - `Fable counts only seats with a Fable reading`: seats whose `unified7dFable` is null are left out, and with none left there is no Fable row.
  - `a reset time in the past is not shown`: `5-hour  62% left`, with nothing after it.
  - `limits read as in the spec`: `5-hour  62% left, first reset 14:10`.
  - `usage lists three windows`: `Last 5 hours`, `Last 24 hours`, `This month`, each with requests, tokens in (cache included) and tokens out; no `windows` gives `No usage this month yet.`
  - `status reads in two lines`: `Seat: {seat} works` or `needs a re-login, send /login`; `Key: on`, `paused until you sign in again`, or `turned off by an admin`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** `poolLimits` filters the accounts and calls `buildQuotaSummary`, once for the first two rows and once for Fable.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(telegram): replies`

### Task 5: Owner logins

**Files:**
- Create: `src/telegram-logins.js`
- Test: `test/telegram-logins.test.js`

**Interfaces:**
- Consumes: `PendingLogins` (`src/pending-logins.js`), `finishSeatLogin` (Task 1) as the injected `finish`.
- Produces: `readPaste(text: string): { kind: 'code', code: string, state: string } | { kind: 'email-link' } | null`
- Produces: `class OwnerLogins { constructor({ begin, finish, now }); start(user: string, seat: string): { url: string, expiresAt: number }; finish(user: string, paste: { code: string, state: string }): Promise<{ result: 'ok'|'bad-code'|'wrong-seat'|'failed'|'lapsed'|'not-yours'|'busy', seat: string|null }> }`

- [ ] **Step 1: Write the failing tests**
  - `a code is read bare, inside other text, and from a callback link`: `CODE#STATE`, `here: CODE#STATE thanks`, and `https://console.anthropic.com/oauth/code/callback?code=CODE&state=STATE` (also on `platform.claude.com`) all give the same code and state. `CODE` is 20 or more and `STATE` exactly 43 characters of `[A-Za-z0-9_-]`.
  - `ordinary chat is nothing`: `fix #1234`, `see https://github.com/x/y#readme` and an empty string give `null`.
  - `an email sign-in link is recognised`: `https://claude.ai/magic-link#abc:def` gives `email-link`.
  - `a new link replaces the same person's earlier one`: the first state then gives `lapsed`; another person's link still works.
  - `someone else's paste is refused and costs no attempt`: five pastes by carol give `not-yours`, then bob's gives `ok`.
  - `a second paste while the first is finishing is busy`: `finish` runs once.
  - `a bad code keeps the link; a lapsed link gives lapsed`: with an injected clock at 15 minutes.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** `OwnerLogins` has its own `PendingLogins({ max: 50 })` and a map from state to `{ user, seat, busy }`. Check the owner and `busy` before spending an attempt.
- [ ] **Step 4: Run** `test/telegram-logins.test.js test/add-account.test.js`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(telegram): one sign-in link per seat owner`

### Task 6: The bot

**Files:**
- Create: `src/telegram-bot.js`
- Test: `test/telegram-bot.test.js`

**Interfaces:**
- Consumes: everything from Tasks 2 to 5; `seatPauseFor` and `userDisabled` from `src/server.js`.
- Produces: `class TelegramBot { constructor({ api, chatId, timeZone, logins, getAccounts, getProxyConfig, getUsage, now, log, saved }); start(): void; stop(): void; tick(): Promise<void>; handle(message: any): Promise<void>; exportState(): { announced: Record<string, number> } }`. `getUsage(name)` returns that user's `windows` or `undefined`. `saved` is an earlier `exportState()`.

- [ ] **Step 1: Write the failing tests** (fake Telegram, injected clock)
  - Commands: `each command answers its sender, as a reply`; `/login@test_bot and "/login please" work, /login@other_bot does not`; `/login` works while the seat is fine; `an unknown sender gets TEXT.unknown for a command and nothing for ordinary chat`; `a user with no seat gets TEXT.noSeat`.
  - Scope: `private chats, other groups, bots and messages older than 5 minutes are ignored`.
  - Login: `a good paste confirms only once the seat works`: `ok` with the seat still in `error` gives `TEXT.failed`; with it active, `TEXT.done`, or `TEXT.doneKeyOff` for a user turned off by hand. `wrong-seat` sends a new link. `busy` sends nothing. An email link gets `TEXT.emailLink`.
  - Links: every message is sent with `link_preview_options: { is_disabled: true }`, so Telegram never fetches a sign-in link.
  - Dead seats: `announced once, then again after 24 hours`; `an admin's or hand-banned user's message does not say the key is paused`; `an owner without a telegramId is named without a tag`; `a failed send is retried on the next tick`; `not repeated after a restart, even though the seat looks fine for the first minutes`.
  - Trouble: `polling survives errors, garbage and 429, waiting 1 second and doubling up to 60, or as long as Telegram asks`; `the same error is logged once, not on every retry`; `a moved group is followed and its new ID logged`; `stop ends the long poll at once`; `no log line contains the token or the text of an ordinary message`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `getUpdates` with `timeout: 50` and `allowed_updates: ['message']`. The loop starts `handle` without waiting for it, because a token exchange has no timeout of its own.
  - `start` calls `getMe` for the username and `setMyCommands` for the four commands. If either fails, log it and carry on.
  - `tick` runs every 30 seconds on an unref'd timer. An announcement is forgotten only after the seat has worked for 10 minutes in a row: after a restart, a dead seat reads as active until its first token refresh fails.
  - For someone with several seats, `/login` picks the first in `error`, otherwise the first.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(telegram): the bot`

### Task 7: Wire it in and document it

**Files:**
- Modify: `src/index.js`: state restore (~345), `persistQuotaState` (~370), start after `server.listen`, stop in `shutdown` (~993)
- Modify: `docs/configuration.md` (`proxy.telegram`, `telegramId` under `proxy.clientKeys`, and the 403 wording under `accounts[].owner`), `docs/usage.md` (new "Telegram bot" section after the ask endpoint), `README.md` (feature list), `config.example.json` (`"telegram": { "enabled": false, "tokenFile": "/etc/teamclaude/telegram-token", "chatId": 0 }`)
- Test: `test/telegram-e2e.test.js`

**Interfaces:**
- Consumes: `TelegramBot`, `OwnerLogins`, `TelegramApi`, `telegramConfig`, `finishSeatLogin`.
- Produces: a `telegram` section in the state file, holding `exportState()`.

- [ ] **Step 1: Write the failing tests** with `spawnServer` and the fake Telegram as `apiBase`
  - `a running server answers /status and /limits in the group`.
  - `a telegramId added on disk works after a reload`.
  - `with Telegram down, the server starts and answers requests as usual`: `apiBase` points at a `closedPort()`; `/teamclaude/status` answers 200 and the process stays up.
  - `a missing token file is one log line, not a failed start`.
  - `off by default`: with no `telegram` block, the fake receives no calls.
  - `the server stops within 3 seconds with a long poll open`.
  - In every test, the server's output does not contain the token.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement the wiring, then the docs.** The docs cover setup (BotFather, group privacy off before the bot joins, the token file at mode 0600, finding the IDs), the four commands, and who can use what.
- [ ] **Step 4: Run the full suite** on hetzner-iddhi, and `bun run lint`, `bun run typecheck` and `bun run typecheck:strict` on the laptop. Expected: all pass.
- [ ] **Step 5: Commit** `feat(telegram): run the bot with the server`

### Task 8: Go live

Needs the user's go-ahead first: it restarts the shared proxy twice and posts in the team group.

- [ ] **Step 1: Group privacy off.** In BotFather: `/setprivacy`, the bot, Disable. Use the Telegram app, not the `tg` tool, whose footer breaks BotFather's replies. Mask tokens in every read. Expected: `getMe` on the server shows `can_read_all_group_messages: true`.
- [ ] **Step 2: Deploy with the bot off**, following `DEPLOY.md` (merge to `master`, push, pull, restart). Expected: the service is active on the new commit, its log has no errors, and a real `claude -p` through the proxy answers.
- [ ] **Step 3: Set the config on the server.** Back it up first. Through `atomicConfigUpdate`, add `proxy.telegram` (the existing token file, the group's ID, `Asia/Colombo`) and each seat owner's `telegramId`, looked up by Telegram handle. Print names only, never IDs or keys. Expected: 12 users linked.
- [ ] **Step 4: Restart with the bot on, then add it to the group.** Expected: no Telegram errors in the log once it has joined.
- [ ] **Step 5: Check it live.** `/status` and `/limits` in the group match the dashboard. One seat owner does a real `/login`, and their seat is active afterwards with its `owner` still set.
- [ ] **Step 6: If anything is wrong,** set `enabled` to `false` and restart. The proxy carries on without the bot.
