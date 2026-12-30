# Usage

Running the server, running Claude Code through it, and the full command reference.

## Start the proxy server

```bash
teamclaude server
```

From a TTY this shows the interactive TUI: an account table with session/weekly quota bars and reset countdowns, a real-time activity log, and keyboard controls.

With accounts from two providers (Claude and Codex) and a terminal at least 127 columns wide, the account table is drawn as two panes side by side, one per provider, each titled with its provider. Each pane carries its own `►` current-account marker, because each provider pool keeps its own cursor. The panes are used only when both can draw every quota bar their rows have, so a fleet with per-model bars, route columns or blocked-family tags needs a little more than 127 columns; a narrower terminal keeps the single list, with the provider named in the type column (and still one `►` per provider). A Codex row whose subscription has reported a weekly window and no 5-hour one draws the weekly bar alone, at the width of both cells, while the Claude rows beside it keep `Ses` and `Wk`; a list made only of such rows drops the `Ses` column outright. An account that has not reported yet keeps both cells, and a row keeps them when its 5-hour window merely runs out.

It falls back to plain log output when stdout is not a TTY (e.g. running as a service). Pass `--headless` (or `--no-tui`) to force plain-log mode from a terminal — useful for backgrounding the proxy.

### Running in a container

A container image is published to GHCR on every version bump (`ghcr.io/karpeleslab/teamclaude`, tagged `latest`, `1`, `1.1` and the full version). It runs `server --headless` bound to `0.0.0.0` inside the container, so publish the port and bind-mount the config file:

```bash
docker run -d --name teamclaude -p 3456:3456 \
  -v ~/.config/teamclaude.json:/data/teamclaude.json \
  ghcr.io/karpeleslab/teamclaude:latest

docker exec -it teamclaude teamclaude login --token   # add accounts from inside
docker exec -it teamclaude teamclaude status
```

The entrypoint starts as root only long enough to match the runtime user to the owner of the mounted config (or of `/data` when the file does not exist yet), then drops privileges — so a file owned by your user stays writable without a `chown`. `TEAMCLAUDE_UID` (and optional `TEAMCLAUDE_GID`) override the detected owner. stderr is folded into stdout so `docker logs` shows one stream; set `TEAMCLAUDE_SPLIT_STDERR=1` to keep them apart. Auto-update is disabled in the image; pull a new tag to upgrade.

The config is created on first start with a random `proxy.apiKey`. Anything reaching the proxy from outside the container is a non-loopback client and must present that key (see [proxy.host](configuration.md#fields)); only `teamclaude` commands run via `docker exec` are exempt.

Build it yourself with `docker build -t teamclaude .` from a checkout.

### Session titles in the activity log

Claude Code sends `x-claude-code-session-id` with each request, so every activity row belongs to a known
session. With `sessionTitles.enabled` set, the row is labelled with that session's name:

```
 ⠋ 17:42:57  adv-review-rewrite POST /v1/messages (claude-opus-5) → claude@rikbrown.co.uk (1.9s...)
 ⠋ 17:42:57  emmy-merge         POST /v1/messages (claude-opus-5) → claude@rikbrown.co.uk (0.4s...)
 ⠋ 17:42:57                     POST /v1/messages?beta=true (claude-opus-5) → claude@rikbrown.co.uk (1.1s...)
```

The name comes from Claude Code's own files under `~/.claude/projects`, in this order:

1. `<session-id>/custom-title.json`, written by `/rename`.
2. A `custom-title` record in the session transcript, which is the only copy for a session renamed before
   that file existed.
3. An `ai-title` record, the title Claude Code generates. Most sessions have one without a rename.

A session with none of these keeps the first six hex characters of its id. So does a request that carries no
session header: a bare SDK or API client reaches the proxy anonymously, and no file names it.

Each label is read once and re-read at most every 30 seconds, off the render path, so a `/rename` reaches the
log without a restart and no frame waits on the disk. Only a session id shaped like a UUID is looked up, and a
title is printed with its control characters removed, since both arrive from outside the proxy.

This is off by default: it reads the tail of every visible session's transcript, which is further than the
proxy reaches for anything else unless asked. Press **g** → **Session titles** to turn the labels on and off
while the proxy runs. Set `sessionTitles.width` to change the columns the label gets. See
[configuration](configuration.md).

Headless, you can re-sync accounts from the config without a restart by POSTing to the local control endpoint (the equivalent of pressing **R** in the TUI):

```bash
curl -X POST http://localhost:3456/teamclaude/reload
```

The switch threshold has a control endpoint of its own — the same change as `teamclaude threshold 90`, and what the browser dashboard's **Auto-switch threshold** control sends:

```bash
curl -X POST http://localhost:3456/teamclaude/threshold \
  -H 'content-type: application/json' -d '{"percent": 90}'
```

It is a setting, not a nudge: the number is written to the config file (under its lock, so an edit the CLI or TUI made meanwhile survives) and the server reloads to apply it. The answer carries the stored ratio and, when one number replaced a per-bucket table, `dropped` names the buckets that went. Per-account `accounts[].switchThreshold` overrides are untouched. A request authenticated with a `proxy.clientKeys` entry is refused with 403 — a client key is a tenant of the proxy, not its operator; the shared `proxy.apiKey` and key-exempt loopback callers are allowed.

You usually don't need to call it directly. `login`, `import`, `enable`, `disable`, `priority`, `route`, `threshold`, `distribute`, `probe` and `warmup` notify a running server themselves.

Control-plane **writes** (`reload`, `switch`, `threshold`, `priority`, `disable`) are refused when the request carries a browser `Origin` or a cross-site `Sec-Fetch-Site`. Loopback is exempt from the proxy API key so the CLI needs no configuration, but that exemption also covers any web page you happen to visit: a page can POST to `127.0.0.1` cross-origin without a preflight, and while it cannot read the reply, the write would still land. `curl` and the CLI send neither header and are unaffected. Reads (`status`) are not restricted — the same-origin policy already stops a page from seeing the response.

`GET /teamclaude/quota` is the compact read endpoint for status-line integrations. It returns tier-weighted fleet aggregates and the underlying per-account limits; see [Fleet quota endpoint](quota.md#fleet-quota-endpoint).

Switching the account by hand has the same headless path — the equivalent of pressing **s** in the TUI and confirming with the default target selected:

```bash
teamclaude switch                 # list accounts, marking the current one
teamclaude switch me@example.com  # make that account the preferred one
```

Both forms need a running server: the choice is runtime state and is never written to the config, so there is nothing to apply on a later restart. The command wraps `POST /teamclaude/switch` with a `{"account": "<name>"}` body, and the account can be given as its display name, its bare email, its `accountUuid`, its `orgUuid`, or the fully qualified `accountUuid/orgUuid` — the last being the only form that tells apart one email that holds accounts in several orgs. The rotation index is deliberately not accepted — it is array position, so a script pinned to `1` would silently follow a different account after a removal.

As in the TUI, the choice is a weak preference rather than a lock, and it is worth knowing both ways it gets dropped. Rotation abandons it once the account becomes unusable (disabled, spent, throttled), and also whenever any available account carries a strictly lower `priority` value, since a higher-priority account preempts a healthy current one. A switch onto an account that cannot take traffic at all is still recorded, exactly as in the TUI, but the command says so instead of reporting a clean success:

```text
Switched to "me@example.com"
Warning: "me@example.com" is disabled, so requests will not route to it until that changes.
```

Taking an account out of rotation, or moving it in the priority order, has a headless path too — the web equivalent of `teamclaude disable` / `enable` and `teamclaude priority --first` / `--last`, and what the browser dashboard's buttons call:

```bash
curl -X POST http://localhost:3456/teamclaude/disable \
  -H 'content-type: application/json' -d '{"account": "me@example.com", "disabled": true}'
curl -X POST http://localhost:3456/teamclaude/priority \
  -H 'content-type: application/json' -d '{"account": "me@example.com", "place": "first"}'
```

`POST /teamclaude/priority` takes `{"account", "place": "first" | "last"}` or `{"account", "priority": <integer>}`; `POST /teamclaude/disable` takes `{"account", "disabled": true | false}`. Both accept an optional `"org"` (name or uuid) for an email that holds accounts in several orgs — an ambiguous name is refused rather than guessed. Unlike `switch`, these are config **writes**: the change is saved to the config file under the same lock the TUI uses, and the server reloads itself afterwards, so it survives a restart. `place` is relative — `first` lands one below the lowest priority in the fleet, `last` one above the highest — and the reply carries the account as it now stands (`{"ok": true, "name": ..., "priority": ...}` or `{"ok": true, "name": ..., "disabled": ...}`), so a caller learns the number it did not choose. An unknown or ambiguous account, or a priority that is not an integer, is a `400` with the reason; a write that landed but whose reload failed is a `500` that says so, since the file did change. A request authenticated with a `proxy.clientKeys` entry is refused with `403`: a client key is for using the fleet, not for changing which accounts it contains. Use the shared proxy key, or call from the proxy's own machine.

### TUI keyboard shortcuts

| Key | Action |
| --- | --- |
| `s` | Switch active account (`←`/`→` picks the default account or a specific [route](routing.md#model-routes)) |
| `d` | Enable/disable an account |
| `l` | Sign an account in again via the browser (opens on the first account in `error`; not in attach mode) |
| `p` | Refresh quota on all accounts (one-shot probe of the zero-spend usage endpoint) |
| `R` | Reload accounts from config |
| `g` | Settings (threshold, quota probe, quota-bar contents, routing, add/remove/reorder accounts, upstream and account proxies, sx.org) |
| `q` | Quit |

In selection mode, use `j`/`k` or the arrow keys to navigate, `Enter` to confirm, `Esc` to cancel.

The settings screen is a list, not a set of letter shortcuts: `↑`/`↓` move between rows, `←`/`→` change the value in place (threshold by 1%, probe by 30s, modes cycle), `Enter` opens a row that needs typing or a sub-screen, `Esc` goes back.

**Reorder accounts** opens the account list with the same two pairs of keys and one extra job for them: `↑`/`↓` pick the account, `←`/`→` move *that account* up and down the list, `Enter` or `Esc` goes back. Every move applies as you make it and is written a moment after the keys stop (or on leaving the screen), so there is nothing to confirm and nothing to cancel. An account moves among the accounts of its own provider: a mixed Claude and Codex fleet is drawn grouped by provider, so a move that would cross into the other group does nothing. This is the order the list is **drawn** in and nothing else — rotation order is [`priority`](routing.md#choosing-an-account), which the screen never touches. `teamclaude attach` draws the same order: each account in `/teamclaude/status` carries its `displayOrder` (`null` until it has been placed).

## Run Claude Code through the proxy

```bash
teamclaude run
```

`run` probes the proxy first. If it's up, Claude Code is routed through it; if it's **not** running, `run` errors out rather than silently bypassing the proxy — which would spend your own quota with no rotation. Pass `--auto-fallback` to launch `claude` directly instead when the proxy is down:

```bash
teamclaude run --auto-fallback
```

Since **1.1.0**, `run` defaults to [MITM forward-proxy mode](proxy-modes.md#mitm-proxy-mode-default) so even hardcoded `api.anthropic.com` endpoints are intercepted. For the previous base-URL-only behavior, pass `--no-mitm` — or set `defaultClientMode: "base-url"` in the config (the **Client mode** row on the TUI settings screen) to make that the default for `run` and `env` alike, with `--mitm` opting back in per launch:

```bash
teamclaude run --no-mitm
```

Arguments after `--` go to `claude`:

```bash
teamclaude run -- --model opus
```

**Claude Code still needs a login of its own.** In both modes the client checks its local login (`~/.claude/.credentials.json`, or the Keychain on macOS) before it sends anything, and the proxy only sees a request once that check passes. The pool's accounts do not stand in for it: they are what the proxy uses upstream, and the two expire independently. So a `claude` that exits at once with `Failed to authenticate: OAuth session expired and could not be refreshed` is reporting its own login, not the pool — run `claude auth login` and launch again. `run` prints a hint to that effect when `claude` dies within seconds of launch and the local login is missing or past its expiry.

### Setting the environment yourself

`teamclaude env` prints the same export lines `run` uses:

```bash
eval "$(teamclaude env)"           # MITM: HTTPS_PROXY + NODE_EXTRA_CA_CERTS
eval "$(teamclaude env --no-mitm)" # base-URL: ANTHROPIC_BASE_URL only
eval "$(teamclaude env --mitm)"    # MITM regardless of defaultClientMode
claude
```

Only the export lines go to stdout (so `eval` is safe); a short summary and any hints go to stderr. No `ANTHROPIC_API_KEY` is emitted — loopback clients are exempt from the proxy key gate, and setting it would drop Claude Code out of subscription mode. A remote (non-loopback) client must add the proxy key itself.

**The proxy variables are shell-wide.** In MITM mode the eval exports `HTTPS_PROXY` and friends, and every other tool in that shell — `gh`, `git`, a package manager — follows them to a listener that only speaks to the providers' hosts; in a sandboxed shell that can surface as a synthetic 403 from an unrelated command. If that is your shell, set `defaultClientMode: "base-url"` (the **Client mode** row on the TUI settings screen): `env` then emits `ANTHROPIC_BASE_URL` only and, re-evaluated, unsets the proxy variables an earlier MITM eval left pointing at this proxy, leaving a real corporate proxy alone. `teamclaude run` scopes the variables to the `claude` process either way.

**Your own `NO_PROXY` is kept.** `run` and `env` both set `NO_PROXY=localhost,127.0.0.1,::1` and append whatever the launching shell already had. That matters for local development: a dev server on a name like `app.test` resolves to 127.0.0.1 through a local resolver, and a forward to loopback is refused, so a client that proxied it would get a 403 on every retry. `export NO_PROXY=.test` before the eval (or before `run`) and the launched client gets `localhost,127.0.0.1,::1,.test`. The one entry that is dropped is `*` — it would send `api.anthropic.com` around the proxy as well, silently ending rotation; use `--no-mitm` for a direct launch.

**Using an agent multiplexer or a tool that spawns `claude` itself?** Export this environment in the process that launches those `claude` instances — e.g. `eval "$(teamclaude env)"` in the shell you start the multiplexer from. Every spawned `claude` then gets the same routing (and MITM interception of hardcoded endpoints) without going through `teamclaude run`. The trade-off: `run`'s proxy-up/down guard only applies when you launch via `run`, so start the server before the multiplexer.

### Routing plain `claude` automatically

So you don't have to type `teamclaude run` every time, add a shell alias that sends plain `claude` through the proxy:

```bash
teamclaude alias              # print the alias for your shell
teamclaude alias --install    # or write it to your shell rc (--uninstall to remove)
```

This is an interactive-shell alias — it affects `claude` typed at a prompt, not `claude` spawned by editors or scripts. It's a thin passthrough to `teamclaude run`, which holds the proxy-up/down logic (so it errors when the proxy is down; add `--auto-fallback` to launch claude directly instead).

## Command reference

```bash
teamclaude login             # Add an account via OAuth (--api for an API key)
teamclaude import            # Import credentials from Claude Code
teamclaude server            # Start the proxy (--headless for plain logs)
teamclaude run               # Run Claude Code through the proxy
teamclaude env               # Print export lines for routing claude yourself
teamclaude alias             # Print/install a `claude` alias that routes via the proxy
teamclaude accounts          # List accounts with subscription tier and token status
teamclaude status            # Show live proxy status (requires running server)
teamclaude attach            # Open the live dashboard against a running server
teamclaude dashboard         # Open the web dashboard in the browser (needs server)
teamclaude service install   # Run the proxy as a login service (uninstall/status/print)
teamclaude switch [name]     # Prefer an account; no name lists them (needs server)
teamclaude remove <name>     # Remove an account (by name or email)
teamclaude disable <name>    # Temporarily exclude an account from rotation
teamclaude enable <name>     # Re-enable it (also clears a stuck error state)
teamclaude priority <name> 1 # Set rotation priority (lower = preferred)
teamclaude route list        # Manage per-model routes (add/rm)
teamclaude threshold 90      # Utilization at which rotation leaves an account
teamclaude distribute on     # Spread new sessions across equal-priority accounts
teamclaude ask on            # Serve POST /teamclaude/ask to the keys you allow (off by default)
teamclaude probe 300         # Enable background quota refresh (off by default)
teamclaude warmup 600        # Enable keep-warm (off by default, spends quota)
teamclaude warmup reset 15:30 --timezone Europe/Moscow
                             # Schedule warm-up for a daily target reset
teamclaude warmup rolling 15:30 --timezone Europe/Moscow
                             # Anchor resets at 15:30, then continue every 5h
teamclaude api <path>        # Call an API endpoint with account credentials
teamclaude update            # Check npm for a newer teamclaude and install it
teamclaude version           # Print the installed version
teamclaude help              # Show all commands
```

`teamclaude status` prints the same picture as the TUI, once, as text. Handy over SSH or in a script; `--json` for machine-readable output. The JSON's `server.version` is the version of the process answering — read once at startup, so right after `teamclaude update` it still names the old code until the restart, where the installed CLI's `teamclaude version` already names the new one; `server.pid` is that process's id, so a caller can tell which server answered on a port. Each account's shared windows carry the time upstream last stated them, beside the value: `quota.unified5hSeenAt` and `quota.unified7dSeenAt`, in epoch milliseconds, for Claude and Codex accounts alike. Only a response or probe that states that window's utilization moves its stamp; a reset time alone, a failed probe or a model-scoped weekly bucket does not. (A Codex subscription states its only 5-hour window inside a model-named family; that reading is the account's 5-hour value, so it moves the 5-hour stamp.) The stamps survive a restart, and a value restored from a state file written before they existed reads `null` until upstream states it again, so `null` means "age unknown", never "just now".

`teamclaude attach` opens the terminal dashboard itself against a server that is already running, which is how you get interactive control back when the proxy runs as a background service. It polls the same status endpoint every second and can do the two things the remote control exposes: `s` switches account, `R` reloads config. The browser dashboard adds the matching **Reload config** action plus a zero-spend **Probe quotas** action; settings editing and the request activity stream still stay in the server's own TUI because they need state that only that process has. When contact with the server drops, the header marker turns from `▲` to `▼` and what is on screen is the last snapshot, not the current state.

`teamclaude service install` registers the proxy as a user service that starts at login and restarts on its own — a LaunchAgent on macOS, a `systemd --user` unit on Linux (`uninstall`, `status` and `print` round it out; `print` writes the unit to stdout without touching anything). On macOS the LaunchAgent runs with `ProcessType` `Standard`: the `Background` class it used before carried a QoS clamp that starved the proxy under host contention (status timeouts, seconds of event-loop lag). The unit is only written at install time, so an existing install keeps whatever it was installed with until you re-run `teamclaude service install`.

![teamclaude status output](assets/status-redacted.png)

## Control routes under a second name

Every `/teamclaude/…` route the server exposes — `status`, `quota`, `forecast`, `reload`, `switch`, `disable`, `priority`, `threshold`, `probe`, `dashboard` and `mcp` — also answers at the same path under `/teamrouter/…`, with the same gates and the same replies. It is the first step of the [rename to TeamRouter](../README.md#renaming-to-teamrouter); scripts and dashboards written against `/teamclaude/…` keep working unchanged.

## Status dashboard (browser)

`GET /teamclaude/dashboard` serves a self-contained HTML page rendering the same data as `teamclaude status`, refreshed every few seconds. Across the top: a nav to the page's sections, **Reload config**, the theme button, and the signed-in client's initial. Under it the overview greets the signed-in client by name with its role beside it, and shows the window's traffic as one large figure (**Tokens used**, or **Requests served**) with its input and output under it, how much of it came in the last hour, where a new request goes right now ("Routing to", one account per provider in a mixed fleet), **Add account** and **Probe quotas**, and beside it the fleet's weekly **forecast** (see [Forecast](#forecast) below). Below sit two cards — **Usage over time** and **Proxy status** (active and known conversations, server uptime, how many accounts are active — enabled and not blocked — out of the fleet, the auto-switch threshold, and for a fleet with Anthropic OAuth accounts two extra-usage rows: **Extra usage**, how many accounts can bill past their plan right now and how many are doing so, and **Extra spend**, this month's extra-usage spend added up across the fleet against the sum of each account's own ceiling — its `maxSpend` cap when that binds, else upstream's monthly limit — with the per-account figures in the tooltip) — then a card per account, the Routing and Clients cards, **Usage by user**, **Users** (for the operator), and any dimension and session tables. Each account card carries a meter per quota bucket (session and weekly, plus one per model-scoped weekly bucket upstream reports) coloured by how full it is — under 60%, 60–90%, 90% and over — and, for an account that can bill or has billed this month, an **Extra** meter: the month's extra-usage (paid overage) spend against upstream's monthly limit, or against `accounts[].maxSpend` when that is lower (the figure then reads "of $20.00 cap"). Its tooltip says whether the account is billing now, and why it was switched off if it was. The card's footer is what the account has served since the proxy started, its tokens split three ways: uncached input, the prompt cache (reads and writes together, which the tooltip takes apart) and output. The page is typeset in DM Sans and DM Mono, embedded in the page (`src/dashboard-fonts.js`, SIL Open Font License) rather than fetched, so it loads nothing from anywhere and works with no route to a CDN. It is dark by default — black, with violet, lime and coral as its colours — and has a light version of the same palette.

`teamclaude dashboard` opens this page in the system browser against a running server (it starts none; use `teamclaude server` or `teamclaude service install` for that). The page's **Reload config** and **Probe quotas** buttons mirror the corresponding TUI actions without spending message quota. The **Theme** button (the icon beside Reload config, which shows the state it is in) cycles system → light → dark; the choice is kept in the browser's localStorage, and "system" follows the browser's `prefers-color-scheme`.

With `proxy.usageDimensions` configured, each dimension gets its own sortable table. With `proxy.sessionDetail` on, a per-conversation table shows each conversation's session, client, project, serving accounts, and what it actually spent per weekly bucket — cache reads and cache creation included — filterable by project or client. A client session that fans out to subagents is one row per agent: the rows carry the same **Session** and are told apart by **Conv**, a short digest of the conversation each one is (see [Session-aware routing](routing.md#session-aware-routing)). That table is off by default; see [Configuration](configuration.md#usage-dimensions).

The overview's figure and its columns appear once any `proxy.clientKeys` key has been used, and follow the **Tokens** / **Requests** buttons beside the figure. **Tokens** are input plus output, the same counters the Clients card shows, and a client's input counts its cache reads and writes as well as its uncached input — on Claude Code traffic the uncached figure alone is a twentieth of a percent of what is sent. (A proxy older than this counted uncached input only, so traffic it recorded, and the windows and history built from it, stay that way.) Under the figure the tokens are shown three ways — uncached input, cache and output — and every client figure on the page (the Clients card, Spend by user, the dimension tables' **Cache tok** column, every tooltip) splits the same way. A client's `inputTokens` keeps counting the cache, and `cacheTokens`, beside it in the status payload and its windows, says how much of that input was cache; the uncached figure is the difference. Traffic recorded before `cacheTokens` existed has none, so its input all reads as uncached. The columns are the two busiest clients on the window and everyone else folded into one ("3 others"; three clients or fewer are each their own column): each column's width and the height its figure stands at follow its share, and the dashed **Average** line is the average client. Every figure there is also in the Clients card. Traffic on the shared `proxy.apiKey` is not attributed to any client, so it is in none of these; a fleet with no client keys shows instead what its accounts have served since the proxy started ("Tokens served since start", cache included, as on the account cards). The small lime figure beside it is the newest hour's traffic.

**Usage over time** is that traffic by hour, every client key together ("All users"), each panel's busiest hour marked with that hour's figure and every hour carrying a tooltip. Tokens are two panels, **Input, cache included** over **Output**, each on its own scale, which its heading names: with the cache counted, input runs a hundred times output, and on one scale the output line would lie flat on the axis. Requests are one panel. It follows the same window and measure controls — **Last 5h** shows five hours, **Last 24h** the day, and **This month** the month so far a day a point, its axis labelled with dates — except that **Total** also shows the day, since the proxy keeps a day of hourly history rather than a lifetime; the caption says which span is on screen; the hourly axis is labelled with clock times, ending at the end of the history. **Tokens by time** (or **Requests by time**), in Usage by user, is the same history as a grid: a row for every client that spent anything on the span, busiest first, and a column per four hours of the day, or per hour of the last five, or, under **This month**, per week from the 1st, each cell shaded by its share of the busiest cell. The shading follows the square root of that share, so a client spending a tenth of the busiest one's still shows. The page fetches the series these and Usage by user are drawn from on its own, after each status poll that shows a client, from `GET /teamclaude/usage/series`, gated like `/teamclaude/status` (every key that can read status can read this, and it reports every client, as the Clients card does). It answers `{ slotMs, bucketMs, buckets, end, clients }`: `buckets` consecutive buckets of `bucketMs` (an hour), oldest first, the last one ending at `end` — the end of the 15-minute slot the clock is in — and per client `requests`, `inputTokens`, `outputTokens` and `cacheTokens` arrays of that length. The buckets are built from the same 15-minute slots the windows are summed from, so they resume across a restart the same way; a client with nothing in the day is left out. Under This month the page asks `GET /teamclaude/usage/series?span=month` instead, behind the same gate, and only while a window control is on it: `{ span: "month", days, buckets, clients }`, where `days` lists the month's days from the 1st through today as `YYYY-MM-DD` on the server's clock, and each client's four arrays have one entry per day.

**Usage by user**, below the Routing and Clients cards, has a window and measure control of its own, beside its heading, which also governs the Tokens by time grid beside **Spend by user**. Spend by user is every client's share of the section's window as a bar, largest first — on tokens the bar is split, input solid and output in a lighter tint beside it, and the figure carries its three sides under it; the Usage over time under them, across the full width, draws a line per client over the history, up to eight each in their own colour and any further clients sharing a grey "others" line, with the scale's top on the chart. On tokens it is two panels like the chart above, input over output, every client a line in both and the output line dashed. A Tokens by time cell's tooltip splits its figure the same way. A client has the same colour in both, set by its name (its place among the drawn clients in alphabetical order), so switching the window or measure does not repaint anyone. As with the chart above, **Total** draws the day, and the caption says so.

Click a row in Spend by user, or focus it and press Enter, to open that user's split by **model** and **effort**. It uses the section's window and measure, and stays open as the page refreshes. Each model the user ran gets a bar showing its share of the user's figure, largest first; its tooltip breaks it down by effort. Below the models, one line lists the effort levels, highest first: `max`, `xhigh`, `high`, `medium`, `low`, then `default` for requests that named no effort and ran at the model's default. Model and effort are read from the request after `proxy.adminOnlyModels` and `proxy.adminOnlyEfforts` have applied. So a non-admin who asks for `max` and is sent `medium` counts as `medium`: what was actually spent. The effort is `output_config.effort` for a Claude request and `reasoning.effort` for a Codex one. Traffic from before the proxy recorded this breakdown shows as **Not broken down**, so the rows always add up to the user's figure. The data is `mix` on each client in `/teamclaude/status`: a list of `{ model, effort, requests, inputTokens, outputTokens, windows }`, one row per model and effort pair, with `windows` left out when the pair spent nothing in any window, as on the client itself. It is kept in the state file alongside the client's counters, so it survives a restart. Both values come from the request body, so they are sanitized, and each user is capped at 100 pairs; anything beyond that is added to one `(other)` row. Only traffic booked to a `proxy.clientKeys` user is broken down. The shared key and loopback traffic have no user to book it to, and dimension tables are not broken down.

A **Usage window** control sits beside the greeting, shown when there are client keys or dimension tables for it to govern, and governs the overview, the two charts under it, the Clients card and every dimension table (Usage by user keeps its own). **Total** is the lifetime counter those tables have always shown; **Last 5h** and **Last 24h** show only what was spent inside that window, and **This month** what was spent since the 1st of the calendar month, on the server's clock — the month extra usage bills by — resetting when the month turns. The Clients card and the tables re-sort on whatever window is selected, so the busiest client of the last five hours is the top row rather than the busiest of all time. **Last used** (the pill on each Clients row, whose dot is lime within ten minutes and lilac within the hour) stays the lifetime figure under every window, since it answers when a client was last seen at all, which a window cannot. The figures come from `windows` on each client and dimension entry in `/teamclaude/status` — a rolled-up `{ requests, connections, inputTokens, outputTokens, cacheTokens }` per window (`5h`, `24h` and `month`). The proxy produces them by tallying traffic into 15-minute slots and keeping only the slots the longest window needs, so a window covers its own length plus at most one slot, and the cost is set by the window rather than by uptime. The month is not tallied in slots — a month of them would be some 3,000 rows a key — but in one row per calendar day with traffic, holding only the current month's days. The slots and the days ride in the state file, so a restart resumes the windows instead of restarting them; a state file written before the day tally existed seeds the month from its slots, so an upgrade starts the month with the last day rather than from zero. A client or value with no traffic in any window carries no `windows` key at all rather than rows of zeros, which keeps the status payload close to its previous size on a dimension whose values are mostly stale. A consumer of `/teamclaude/status` should read an absent `windows` as zero in every window, and note that a proxy older than this feature omits it for the different reason that it has no windows to report. The control does not govern the Sessions table: that reports per weekly quota bucket, which is a different question, and is unaffected by it. `5h` is the shared quota window. There is deliberately no 7-day window: the weekly quota is a bucket with a reset instant rather than a rolling window, so an honest weekly figure is "since the reset", not "in the last 168 hours".

A **warning banner** sits at the top of the page and is empty unless something is wrong. It reports a conversation that has had several client requests in a row come back with nothing usable — the case that reads as zero tokens exactly like an idle one, and is otherwise invisible — plus an account that needs a person (a broken token or a disabled entry). A spent quota bucket on **one** account, a rate-limit back-off and an upstream refusal are **not** reported: those clear themselves, and a banner that is always on is one nobody reads. When *every* account is over its threshold or in a hold, conversations do start starving — and the banner says which of the two it is, rather than blaming the conversation. Overage spend is not reported either: it is a month-to-date figure, so it would be lit for most of the month; the account card and `teamclaude status` carry it with the amount. With `proxy.sessionDetail` off the banner still fires, but names neither the session nor the conversation.

A **Routing** card below the accounts shows, for Fable, Sonnet, and any configured route, which account rotation would pick for a new request of that family and how many accounts could serve it — the ones that cannot are listed under the card as unavailable for that family, which is the reason it is elsewhere. A pinned route names its pin, and says so when the pin is not eligible right now. The last rows are everything without a route of its own, one per provider in the fleet ("Claude default", "Codex default"): each names the server's default target for that provider, which is that provider's current account unless it is blocked or outranked, in which case the row says why. A Claude and a Codex pool keep independent cursors, so the overview's "Routing to" and the `current` badge on each card are per provider too. Targets are the server's own answers (`routes[].target`, `defaultTargets` and `currentAccounts` in `/teamclaude/status`; the older single-valued `defaultTarget` and `currentAccount` are still emitted. `currentIndexes` is `currentAccounts` by position: an object keyed by provider whose value is the current account's zero-based index into the status `accounts` array, or `null` when nothing can serve that provider — a name alone is ambiguous when two accounts share one, and it is what the attached TUI uses to place each `►`), not something the page derives from the quota bars; they describe a fresh request, not one a running conversation has already pinned elsewhere.

Each account card's controls are in its settings dialog, behind the gear on the card. **Switch** makes that account the current one (the same `POST /teamclaude/switch` the CLI uses). It is a nudge, not a pin: normal rotation resumes from there. What happens to traffic already running depends on `distributeSessions` — with it on, a conversation pinned to another account keeps it until it goes idle, so the badge moves before the traffic does; with it off (the default), everything follows the switch on its next request. The page reports whether rotation will actually use the target: a disabled, errored, rate-limited, or over-threshold account — or one outranked by a higher-priority account — is still switched to, but the page says so and why rather than reporting a bare "done".

The **Auto-switch at** control in the Proxy status card sets the fleet-wide switch threshold, the utilization at which rotation leaves an account — the same setting as `teamclaude threshold <1-100>` and the TUI's settings screen, sent as `POST /teamclaude/threshold` with a `{"percent": 1-100}` body. Unlike the switch button this writes the config file and reloads, so it holds across a restart. One number replaces a per-bucket `switchThreshold` table, and the page says which buckets were dropped; per-account `accounts[].switchThreshold` overrides are untouched. The field follows changes made from the CLI, the TUI or another browser on the next poll, except while you are typing in it. A dashboard opened with a `proxy.clientKeys` key may not call it — the server answers 403, since a client key is a tenant of the proxy rather than its operator — unless that key's entry has `"role": "admin"`. The page leaves out every control its key would be refused, and names the signed-in client and its role at the top of the page; a `"readonly"` key sees no controls at all, not even the settings gear.

**Add account** in the overview adds a Claude account without a terminal — the dashboard's face of `teamclaude login --token`. It asks the server for a sign-in link (`POST /teamclaude/login/start`) and opens a dialog on it: open the link, sign in as the account to add, and paste the code Claude then shows back into the dialog, which sends it with the link's state to `POST /teamclaude/login/finish`. The server exchanges the code, saves the account through the same upsert `teamclaude login` uses — an account already in the config gets fresh tokens rather than a second entry, so this is also how to sign an expired account back in — and reloads, so it joins rotation at once. The PKCE verifier never leaves the server: the page holds only the link and its state. A link works for 15 minutes and for five pastes, and the server keeps at most eight open at a time. Like the account controls it is for the operator only — the shared proxy key, a key-exempt local caller, or a `proxy.clientKeys` key with `"role": "admin"` — and the page shows the button to no one else. A browser already signed in to a different Claude account signs that one in instead, so open the link in a private window when adding someone else's. The new account starts with the defaults — priority 0 and no `allowExtraUsage` — so set those afterwards if the rest of the fleet has them.

The **Users** card lists the `proxy.clientKeys` users by name and role, and lets the operator manage them without editing the config. **Add user** takes a name and a role — **User** (a tenant: no `role`), **Admin** or **Read-only** — and the server generates the key (`POST /teamclaude/users/add`). The dialog shows that key once, with a Copy button; it is in no log and never in `/teamclaude/status`. Each row's **Show key** fetches that user's keys on request (`POST /teamclaude/users/key`, one per entry when a name is listed twice) into the row, with a Copy button each, until **Hide key**; every reveal is logged with who asked, never with the key. Each row's role buttons change the role (`POST /teamclaude/users/role`), and **Remove**, pressed twice, deletes every entry with that name (`POST /teamclaude/users/remove`). **Disable** shuts a user out without removing them (`POST /teamclaude/users/disable` with `{"name", "disabled": true | false}`): every entry with that name gets `"disabled": true`, and their keys are refused with a `403` saying the key has been disabled, in Anthropic's error shape so Claude Code shows the reason. That holds on every path: API requests, the dashboard (whose key prompt shows the reason), the MCP endpoint, and HTTPS-proxy tunnels, including one opened before the change, from its next request. Loopback is exempt from presenting a key, not from presenting a disabled one. The row is dimmed and marked **disabled**, and **Enable** in its place lets the same keys back in with the same role; the keys and the usage booked to the user stay throughout, and **Show key** still works. A disabled user's row in the status `users` list carries `"disabled": true`. Each change is written to the config file and reloaded, so a new key works, a removed or disabled one is refused, and a role applies from the next request; a Remote Control WebSocket already open on a removed or disabled key stays open until it closes. Usage already booked to a removed user stays under their name. Like Add account it is for the operator only, and `users` is sent in the status only to them. An admin key is not offered, and the server refuses, removing itself, disabling itself or taking its own admin role away. On a proxy with no `proxy.apiKey`, adding the first user is refused, since with no key at all every caller is let in and the first client key would lock out every remote caller that has none; removing the last one is refused there for the same reason.

Any page signed in with a client key of its own — admin, user or read-only — can rotate that key: the signed-in client's initial in the header opens **Your key**, whose **Rotate key**, pressed twice, replaces the key the page signed in with (`POST /teamclaude/me/rotate`, the one control-plane change a read-only key may make). The old key is refused from that moment, for the page and for every Claude Code client still using it; the page switches to the new key by itself and shows it once, with a Copy button, to hand to those clients. A name listed twice keeps its other key. The shared `proxy.apiKey` and a key-less loopback page have no key of their own to rotate.

The same dialog has a **Priority** stepper and an **Enabled** toggle. The stepper sets the account's priority one lower or higher (`POST /teamclaude/priority` with `priority: n`); rotation picks the lowest number first, so **−** moves an account earlier and **+** later. The toggle is `POST /teamclaude/disable`. Unlike switch, these write the config file and reload the server — the same as `teamclaude priority` and `teamclaude disable` / `enable` — so they persist across restarts. A disabled account cannot be switched to from its dialog; the row says to enable it first. The outcome of each change is shown in the dialog. Both are refused when the page holds a `proxy.clientKeys` key rather than the shared proxy key, unless the key's role is `"admin"`, and the dialog of such a key shows only the switch; see the endpoint notes above.


```
http://localhost:3456/teamclaude/dashboard
```

The page is a static asset and loads without a key; the data does not — its script fetches `/teamclaude/status` first, and asks for the proxy key only if the server refuses the request without one. Loopback browsers are key-exempt as everywhere else, so on the proxy's own machine there is no prompt. A key that is entered is kept in the browser's localStorage, and a 401 after a key rotation brings the prompt back. On deployments that put the proxy behind TLS this works remotely too: `https://your-proxy.example.com/teamclaude/dashboard`.

### Forecast

The chart on the right of the overview answers "at this rate, when do we run out — or how much are we leaving unused?" for the shared weekly bucket of every enabled Claude subscription (Codex, API-key and third-party accounts are not forecast). Up the side is how much of the fleet's combined weekly quota is used, 0% to 100%, with accounts weighed by plan (see **Unit** below); along the bottom is time, a gridline per local midnight (every few hours when the projection is short), from a day ago to the last refill. The solid line is the fleet's weekly utilization over the last day; the dashed line is the projection until every account has refilled once, dropping at each account's reset (a ▲ under the axis); the dashed coral line, labelled with its value, is the auto-switch threshold (98% by default), where the pool is dry. Hovering the chart reads off the time and the used share there, and over a ▲ which accounts reset and how far the fleet drops.

How it is worked out:

- **Unit.** Accounts are weighed by plan — Pro 1, Max 5x 5, Max 20x 20 — so 10% of a Max 20x account counts twice as much as 10% of a Max 5x one.
- **Burn rate.** The server samples every account's quota every minute and keeps four weeks in the state file: every sample for two days, one an hour before that. The rate is how far the weighted meters rose over the last 24 hours. With 6–24 hours of samples it uses what it has (medium confidence); with less, each account's average since its last reset (low confidence, and the chart says so).
- **Pace** is the burn rate against the fleet's weekly capacity: 1.0× spends exactly a week's capacity per week.
- **Projection.** The fleet is run forward in 15-minute steps, draining accounts the way the router does — soonest weekly reset first by default, least remaining first under `distributeSessions: "adaptive"`, spread by plan size under `distributeSessions: true`, best `priority` first in every mode — and refilling each at its reset. What an account had left below its threshold at its reset is counted as unused.
- **Verdict.** *Overusing* when the pool runs dry before a refill or pace is above 1.0×; *underusing* when more than 30% of a week's capacity would reset unused; *on pace* otherwise.

The **?** button opens the breakdown: the verdict in words, the accounts with when each drains or how much it leaves, the model-scoped caps (Fable, Sonnet) where upstream reports them, and **Users** — each client key's share of the last day's weekly-quota spend. That share is measured from the quota headers (each response's rise in its account's weekly meter is booked to the client that sent it), so it reflects what requests cost, not how many tokens they moved. A client spending more than 1.5× an even split is marked *heavy*, and when the pool runs dry each user gets the dry time it would have without them. Each account card also carries one line under its Weekly meter: when it drains, or how much it resets with.

`GET /teamclaude/forecast` returns the same data as JSON, behind the same key as `/teamclaude/status`.

**Explain** (operators only — the shared key, or a client key with `"role": "admin"`) sends the forecast to Claude Haiku and shows a few sentences of advice. It runs the genuine `claude` CLI on the server (`claude -p --bare --model haiku`) pointed at this proxy with the caller's own key, so it needs Claude Code installed on the server and spends a little quota per answer, booked to whoever asked. Answers are kept for 15 minutes. The numbers on the page always come from the forecast itself, never from the model. The same call is `POST /teamclaude/forecast/explain`.

## MCP endpoint

The running server can expose its control plane to Claude Code (or any other MCP client) as tools, so an agent can check the fleet's quota, switch accounts, or change a rotation setting from inside a session. It is off until the config says otherwise:

```json
{ "proxy": { "mcp": "read" } }
```

`"read"` serves `get_status` (the fleet at a glance: server version, current account, and for each account its priority, whether it is disabled, whether rotation can use it and why not, sessions and known quota windows), `get_quota` and `get_settings`. `"full"` adds everything the CLI's management commands can do: `switch_account`, `reload_config`, `probe_quota`, `set_account_enabled`, `set_account_priority`, `set_account_routing`, `remove_account`, `set_threshold`, `set_distribution`, `set_probe_interval`, `set_warmup`, `set_route`, `remove_route`, `set_blocked_models` and `set_client_mode`. There is no tool for adding accounts or handling account credentials, and none for changing `proxy.mcp` itself. `set_account_routing` does take a proxy URL with its password, and the write log prints that URL masked. `reload_config` re-reads the file and reports how many accounts it added and how many it removed: an account whose entry is gone from the file is dropped from the running fleet (see [accounts](accounts.md)). A reload picks the `proxy.mcp` setting up, so the endpoint can be opened, narrowed or closed while the server runs.

Point Claude Code at it once; `teamclaude run` and `teamclaude env` already keep loopback out of the proxy variables, so the connection goes straight to the server and is key-exempt like every other loopback caller:

```bash
claude mcp add --transport http teamclaude http://localhost:3456/teamclaude/mcp
```

A client elsewhere on the network presents the proxy key the same way the CLI does: `--header "x-api-key: tc-…"`.

The endpoint is one more `/teamclaude/` route and is gated like the others: the proxy key or loopback, no cross-origin requests, and, for a caller admitted without a key, a Host header naming this machine. Three things follow from that. Every holder of any proxy key can read through it, but a named `proxy.clientKeys` key is served the `"read"` tools even when the setting is `"full"`: the write tools — removing an account among them — answer only to the shared `proxy.apiKey`, to key-exempt loopback callers, and to a client key whose entry says `"role": "admin"`, so handing a client its own key never hands it the fleet unless you say so. With no proxy key configured at all, the endpoint serves only callers on the proxy's own machine (a loopback peer, no `X-Forwarded-For`/`X-Real-IP`/`Forwarded` header, and `proxy.trustLoopback` not set to `false`) and answers 403 to everyone else; set `proxy.apiKey` to reach it over the network. And a browser-based MCP client cannot reach it, because it sends an `Origin` header and is refused as cross-origin; the endpoint is for clients that run as programs. Each write is logged by the server as one line naming the tool and the arguments.

It speaks both the stateless 2026-07-28 revision of the protocol and the handshake revisions before it, so a client on either works. Replies are plain JSON, never a stream.

## Ask endpoint

`POST /teamclaude/ask` answers one question for a program that has no Claude Code of its own, such as a phone app. The server runs the real CLI (`claude -p`) on the caller's own key, pointed back at itself, so the request is routed, limited and metered like that caller's Claude Code. The `claude` CLI must be installed on the server. Read [Compliance](compliance.md) before turning it on.

It is off by default, and serves only the client keys you name:

```bash
teamclaude ask allow phone    # a proxy.clientKeys name
teamclaude ask on
teamclaude ask                # show the switch and the allowed keys
```

A key that is not on the list gets a `403`, admin keys and the shared `proxy.apiKey` included. A `"readonly"` key can be listed, and is the best fit for a device: it cannot switch accounts or reload. It can still use `/v1/messages`, as every client key can.

```bash
curl https://your-proxy/teamclaude/ask -H "x-api-key: tc-..." -d '{
  "system": "Reply in one sentence.",
  "prompt": "Alice: are you free at 6?\n\nDraft a friendly yes.",
  "model": "sonnet", "effort": "low"
}'
```

```json
{ "ok": true, "text": "...", "model": "claude-sonnet-5-5", "stop_reason": "end_turn", "webUsed": false,
  "usage": { "input_tokens": 97, "output_tokens": 64, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0 } }
```

Only `prompt` is required; `model` defaults to `sonnet`. `model` in the answer is the one that served it, which differs from the one asked for when `adminOnlyModels` replaced it. The body may be up to 256 KB. With `"stream": true` the answer is server-sent events: `text` (`{ "text": "..." }`) as it is written, then `done` with the object above, or `error`.

A failure is `{ "ok": false, "error": "..." }`: `400` a bad request, `401` or `403` the key, `404` ask is off, `413` too long, `429` too many runs at once, `502` Claude refused or gave no answer, `503` the server is not set up for it, `504` out of time. Hanging up cancels the run.

**Web search** is off unless the request says `"webSearch": true`, which gives Claude that one tool. `webUsed` in the answer says whether it was called. `text` is the final answer alone, without anything written before the search; a stream will already have sent that, so take the text from its `done` event. Two things to know:

- After a search, the answer is partly built from web pages that anyone can write. Do not act on commands in it when `webUsed` is true.
- The words Claude searches for leave the server, and text quoted in the prompt can influence them. Leave web search off for prompts that hold private chats.

The CLI gets no other tools, no MCP servers, settings, saved session or server environment, and works in an empty directory that is deleted afterwards (in memory, on a system with `/dev/shm`). The log records who asked, the model and the time taken, not the text. [Request logging](#request-logging) is separate: with `logDir` set, prompts and answers are written there like any other request's.

Without web search, text inside the prompt cannot make Claude *do* anything, but it can still steer what Claude *writes*. Show an answer to a person before sending it anywhere.

**A server that runs as root** must name an unprivileged user in [`proxy.ask`](configuration.md#fields), or ask answers `503`. Give it a user of its own, and a `claude` that user can execute (one under `/root` is not):

```json
"ask": { "enabled": true, "clients": ["phone"], "uid": 990, "gid": 990, "command": "/usr/local/bin/claude" }
```

## Telegram bot

A bot for a team's Telegram group, so that a seat that needs a re-login needs only its owner. When a seat with an [`owner`](configuration.md) stops working, the bot tags them in the group, and again once a day until it is fixed. They send `/login`, open the link, and paste the code Claude shows back into the group; the bot finishes the login and says when the seat works. It runs inside the server and is off by default.

| Command | Answer |
|---|---|
| `/login` | A sign-in link for your own seat, good for 15 minutes and five pastes |
| `/status` | Whether your seat works and whether your key is on |
| `/usage` | Your own requests and tokens over the last 5 hours, the last 24 hours and this month |
| `/limits` | What is left in the pool and when it first resets. Totals only, over the seats that can serve; Fable counts the seats that report a Fable window |

Who can do what:

- Only a seat's owner can get its link or finish its login, admins included; for anyone else's seat there is **Add account** on the dashboard.
- Signing in as any other Claude account saves nothing and gets a new link. Everyone in the group sees the link and the code, but the code is useless without the verifier, which never leaves the server.
- The bot answers in the one group you configure. Private chats, other groups and messages older than five minutes are ignored.
- It reads every message in the group, because people paste a code without replying to anything. It acts on its commands, a login code or callback link, and the sign-in link from Claude's email, which people paste by mistake and which it asks them to delete. Everything else is dropped: never stored, never logged.

To set it up:

1. In Telegram, send `/newbot` to [@BotFather](https://t.me/BotFather) and put the token it gives you in a file only the server's user can read (`chmod 600`).
2. Still in BotFather, send `/setprivacy`, pick the bot, and choose **Disable**, so it sees messages that are not replies to it. Do this before adding it to the group: a group it is already in keeps the old setting until it is removed and added again.
3. Find the group's ID and each person's. Before you switch the bot on, add it to the group, have everyone say something there, and read `chat.id` and `from.id` from `https://api.telegram.org/bot<token>/getUpdates`.
4. Set [`proxy.telegram`](configuration.md), a `telegramId` on each user in `proxy.clientKeys`, and an `owner` on each seat, then restart the server.

People are matched by Telegram account ID, never by username, since a username can change hands. The IDs apply on a reload; the `telegram` block is read at start. When Telegram cannot be reached the bot keeps trying, up to a minute apart, and the proxy carries on without it. Its calls go straight to Telegram, not through `upstreamProxy`. Run one server per bot: Telegram lets only one read a bot's messages.

## Auto-update

When TeamClaude is installed globally via npm, it self-updates in the background: it checks the npm registry at most once a day, and when a newer version is published it runs `npm install -g @karpeleslab/teamclaude@latest` and applies it on the next launch. The check runs after a `teamclaude run` session ends and when a headless server starts. In a headless server the install runs as a background child process, so the proxy keeps serving requests while npm works (a synchronous install used to stall it for the duration). A git checkout is never touched — update that with `git pull`. Run `teamclaude update` to update on demand.

Disable it with `TEAMCLAUDE_DISABLE_AUTOUPDATE=1` or `"autoUpdate": false` in the config.

## Request logging

Log request/response details to a directory, one file per logged request:

```bash
teamclaude server --log-to /tmp/requests
```

Bodies are truncated past a size cap, and files older than the retention window are deleted — see [`logLevel`, `logMaxBodyBytes` and `logRetentionHours`](configuration.md#fields) to widen or disable them. The first start after upgrading sweeps whatever in that directory is already older than the window.

`--activity-log FILE` appends the TUI activity lines to a file instead, and works in headless mode too.

Claude Code's telemetry (`/api/event_logging/*`) is high-volume activity-log noise and is hidden from the log by default; see [`eventLogging`](configuration.md#fields) to block or show it instead.
