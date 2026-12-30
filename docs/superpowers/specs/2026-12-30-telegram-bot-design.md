# Telegram bot for seat re-logins: design

Date: 2026-12-30
Status: approach approved in conversation; this doc awaits approval

## Why

When a seat needs a re-login, its owner is locked out until an admin makes a
sign-in link, passes it over in the team's Telegram group, collects the code
and finishes the login. The bot does all of that, so a re-login needs only the
seat's owner.

## What people see

When a seat stops working, the bot tags its owner in the group:

> **@owner** your Claude seat (owner@example.com) needs a re-login, so your key
> is paused. Send /login when you have 2 minutes.

| Command | Answer |
|---|---|
| `/login` | A sign-in link for your own seat, good for 15 minutes, with the steps |
| `/status` | Whether your seat works and whether your key is on |
| `/usage` | Your own requests and tokens: last 5 hours, last 24 hours, this month |
| `/limits` | What is left in the pool, and when it resets |

    You    /login
    Bot    Sign in as owner@example.com: <link>  (valid until 14:20)
           1. Open it, in a private window if you use another Claude account.
           2. Click Authorize. Claude shows a long code with a # in the middle.
           3. Paste that code here.
    You    K1SzTV...#ZmH6wu...
    Bot    Done. Your seat works again and your key is back on.

    You    /limits
    Bot    5-hour  62% left, first reset 14:10
           Week    41% left, first reset Thu 09:30
           Fable   18% left, first reset Thu 09:30

## Rules

- **Only the owner.** A link is made only for a seat the sender owns, and only
  its owner's paste finishes it. There is no exception for admins, who still
  have the dashboard.
- **Only that seat.** If the account that signed in is not the seat the link
  was for, nothing is saved. The bot names the right account and sends a new
  link.
- **Only one group.** The bot answers in the configured group and ignores
  private chats and every other group.
- **Reads everything, acts on little.** It acts on its commands, on a login
  code or callback link, and on a Claude email sign-in link (below). All other
  messages are dropped, never stored or logged.
- **Email sign-in links.** People sometimes paste the link from Claude's email
  instead of the code. That link can open their account, so the bot asks them
  to delete it and repeats the right step.
- **A lapsed or unknown code** gets "that link has run out, send /login".
- **Reminders.** One message when the seat stops working, then one a day until
  it is fixed.
- **Someone the bot doesn't know** is told to ask an admin to link them.
- **Hand-set bans stay.** Someone an admin turned off can still fix their seat,
  but the bot says their key is still off.

## Non-goals

- Admin commands (pausing users, turning seats off, switching seats).
- Logins in a private chat with the bot.
- Any use of Claude to read or write messages.
- A screen or command for linking Telegram accounts to users.

## Anti-goals (a failure even if it works)

- A Telegram error or outage slows, breaks or restarts the proxy.
- The bot's token shows up in a log, an error or a status reply.
- A login through the bot adds a seat or changes someone else's.
- `/limits` tells non-admins which seats are held for admins.

## Approaches

- **A, inside the server (picked).** It sees a dead seat right away, reuses the
  login code, and adds nothing to deploy. It shares a process with the proxy,
  so its errors must be contained, and updating it restarts the proxy.
- **B, a separate service.** It restarts on its own, but needs the main admin
  key, polls for dead seats, and is a second thing to run. The server would
  still need the "only that seat" check.
- **C, a bot run by Claude.** Rejected: it spends pool usage on every message,
  and anyone in the group could try to talk it into things.

## Design

**Module.** `src/telegram-bot.js`, started by the server after it is listening
and stopped on shutdown. It fetches messages by long polling, so nginx and the
server's ports don't change. No new dependencies.

**Config.** Off unless switched on:

```json
"proxy": {
  "telegram": {
    "enabled": true,
    "tokenFile": "/path/to/token",
    "chatId": -100123,
    "timeZone": "Asia/Colombo"
  },
  "clientKeys": [{ "name": "alice", "key": "...", "telegramId": 123456 }]
}
```

The token stays in its own root-only file. People are matched by Telegram
account ID, because usernames can change hands. `telegramId` survives a role
change and a key rotation, and never appears in a status reply. A reload
applies changes to `telegramId`; the `telegram` block is read at start.

**Login.** The bot keeps its own `PendingLogins`, so requests in the group can't
push out a dashboard login. A new `/login` replaces that person's earlier link.
Finishing goes through the existing `upsertOAuthAccount`, with a new option
naming the expected seat. The check runs inside the config update, before
anything changes. Then the server reloads, and the bot confirms from the seat's
live status, not from the login call alone. The log line says who signed in.

**Noticing a dead seat.** Every 30 seconds the bot looks at the running
accounts for owned seats in `error`. When it last announced each seat goes in
the state file, so a restart doesn't repeat the message.

**Containing failures.** Every bot error is caught and logged with the token
removed. Failed Telegram calls are retried with growing waits, up to a minute.
If the group's ID changes, which Telegram does when a group is upgraded, the
bot follows it and logs the new ID for the config.

**Refusal message.** With the bot on, the 403 a paused user gets says to send
/login in the Telegram group instead of asking an admin.

## Testing

Tests run against a fake Telegram server:

- each command, and a sender the bot doesn't know
- a code from the wrong person, a wrong account, a lapsed code, a full callback
  link, an email sign-in link
- a dead seat announced once, reminded daily, and not repeated after a restart
- Telegram down or answering garbage while proxy requests carry on
- the token absent from every log line and error

## Rollout

1. In BotFather, let the bot read all group messages. This has to come before
   it joins the group.
2. Deploy with the bot off, then set the config on the server: the group, and
   each user's Telegram ID.
3. Restart with the bot on, then add it to the group.
4. Check `/status` and `/limits` in the group, then one real `/login` by a seat
   owner.

To undo it, set `enabled` to false and restart.

## Left to the builder

Exact wording, how messages are formatted, retry timings, and how the module is
split into files.
