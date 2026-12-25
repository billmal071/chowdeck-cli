# Architecture

```
src/cli.ts       commands, safety checks, output (human or --json)
src/mcp.ts       minimal MCP client: Streamable HTTP POST, JSON-RPC, one refresh-and-retry on 401
src/oauth.ts     OAuth 2.0 + PKCE: discovery, loopback sign-in, code exchange, refresh with rotation
src/session.ts   token storage: encryption, plain-file fallback, cross-process renewal lock
src/lock.ts      the lock file shared by chowdeck processes, and safe takeover from a crashed owner
src/keychain.ts  macOS Keychain, Linux Secret Service and Windows DPAPI, via system tools
src/files.ts     atomic, user-only file writes
src/env.ts       production / sandbox endpoints, client ID, redirect port
src/store.ts     per-environment files under $CHOWDECK_HOME
src/cart.ts      local cart: merging lines, wire format, zeroing removed lines, quote hash
src/fields.ts    defensive field lookup for response fields Chowdeck's docs don't name; quote total and expiry; stripping control characters
src/skill.ts     `chowdeck skill`: prints or installs the bundled agent skill
src/money.ts     minor units and formatting (NGN, GHS, XAF, XOF)
src/testing/fakeChowdeck.ts   local fake of Chowdeck's OAuth and MCP servers for the tests
skills/chowdeck/SKILL.md      instructions that teach an agent the ordering workflow
scripts/build.mjs            clean build, and makes dist/cli.js executable
scripts/test.mjs             builds, then runs every test file with coverage, and fails below its coverage floors
scripts/check-package.mjs    fails unless the npm package holds the CLI and skill and nothing else
scripts/package-files.mjs    the list of files the npm package may hold
scripts/shape.mjs            prints the structure of saved --json replies without the data
docs/index.html, llms.txt     the project website (GitHub Pages serves docs/ at chowdeck.godofshinobi.dev)
docs/oauth/client.json        the OAuth Client ID Metadata Document, served by GitHub Pages
```

## Chowdeck MCP

- Production `https://api.chowdeck.com/mcp`, sandbox `https://console-api.chowdeck.com/mcp`. Streamable HTTP: JSON-RPC over POST, JSON responses, no session ID. The client sends `initialize` and `notifications/initialized` once per process, then `tools/call`.
- Tool results carry the business payload in `structuredContent` (and as JSON text). `status: "failed"` / `isError: true` becomes a `ChowdeckError`. Transport failures (no reply, timeout) are marked `uncertain`, because the request may have been processed.
- Every request needs `Authorization: Bearer <token>`, including `tools/list`.

## Sign-in (OAuth)

- Endpoints come from `/.well-known/oauth-protected-resource/mcp` and the authorization server's metadata, not from code.
- Public native client (`token_endpoint_auth_method: none`), identified by a Client ID Metadata Document at `https://chowdeck.godofshinobi.dev/oauth/client.json`. Chowdeck does not offer dynamic registration. The redirect is the loopback `http://127.0.0.1:53682/callback`.
- The authorize request includes `resource` (the exact MCP URL), PKCE S256 and a random `state`. The callback ignores any request without the right `state` (other programs and web pages can reach the port), and requires `iss` to match when the server says it sends one.
- Sign-in refuses a server whose metadata names a `resource` other than the URL asked for, or an authorization server whose `issuer` is not its own address, and requires https for the sign-in addresses. A saved token is sent only to the URL in its `resource`: with `CHOWDECK_MCP_URL` pointing elsewhere the CLI stops and sends nothing.
- Token and MCP requests never follow a redirect.
- Access tokens last an hour and are refreshed a minute before expiry. Refresh tokens rotate (the new one is saved) and the chain ends 30 days after sign-in.
- Tokens are encrypted in `tokens.json`; only the random 256-bit key is in the system keychain, so token size doesn't matter and a renewal replaces one file. The key goes to the system tool over stdin, never as an argument.
- Refresh tokens work once, so renewal holds `tokens.lock` and re-reads the session first. A lock whose owner has died is removed, by one process at a time, which looks again first (`src/lock.ts`).
- `CHOWDECK_ACCESS_TOKEN` overrides the stored session (used by tests).

## Local state and commands run at once

Only one `quote` runs at a time (`quote.lock`): a quote sends the cart and then has Chowdeck price whatever cart is there, so a second one in between would be priced under the first one's name. `cart.json`, `settings.json` and `checkout.json` are changed only while holding `checkout.lock`, and each change starts from the file as it is then, not as it was when the command started. No network call is made while holding it. `quote` checks for an unresolved confirmation again before it saves, so a quote that was already running cannot replace an `unknown` or `confirming` checkout. `cart clear` is the one command that may drop one, and it refuses while the command that is confirming is still running. `quote` also refuses to save if the cart, address or payment method changed while it was being prepared; the payment method is part of the quote's hash and is stored with the checkout, and `order` shows and checks that copy. `order` writes its result only if the checkout is still the one this very command marked (`checkout_id` and `confirming_pid`) and still `confirming`, and empties the cart before marking the checkout `confirmed`; it writes the log whatever the checkout holds, and a log or state file that can't be written after the confirmation was sent is a warning, never the result.

Each command accepts only its own options and arguments (`TAKES` in `src/cli.ts`); anything else is an error, so `order --confirm --max-spend 1` does nothing.

## Text from Chowdeck

Vendor and item names and error messages are written by other people. `text()` removes control characters, escape sequences and text-direction overrides from anything shown, and replaces line breaks, so a name cannot hide or restyle the price or fake a line of output. `--json` keeps the data and writes those characters as `\u` escapes. Human output and errors pass through the same filter once more as they are printed.

## Ordering flow and safety

1. `cart add` validates the item and each `--modifier GROUP_ID:OPTION_ID[:QTY]` against `get_vendor_catalog` and stores the line locally. It refuses sold-out items and choices, missing required choices and too many choices.
2. `quote` sends the whole cart (`create_cart`, or `update_cart` with removed lines at quantity 0), refuses unless the lines in Chowdeck's reply are the items and quantities it sent, with the same choices when the reply lists them (or if it can't find or read the lines or their choices, or one is of a kind it did not send; every list of lines found in the reply is checked; packaging lines are not compared but their number is shown; `pack_reference` is compared when the cart names packs and the reply lists them), then calls `prepare_checkout`. When the cart has choices and the reply lists none, it warns that they could not be checked. It stores `checkout_id`, `quote.fingerprint`, currency, expiry, the payable total and a hash of the cart, notes, address and payment method in `checkout.json`. Nothing is paid.
   A new quote drops the previous one before it starts, so a quote that fails leaves nothing to order. The quote's currency must be one the CLI knows (`src/money.ts`), since the total is in that currency's minor units. `--tip` is converted in the currency recorded from the menu when items were added, and the quote is refused if it comes back in another.
3. `order` is a dry run. `order --confirm` checks: a prepared checkout exists; cart, notes, address and payment method unchanged; not expired (an expiry that is missing or not a full timestamp with a time zone counts as unreadable and blocks the order); payable total identified; total within `max_spend`. Holding `checkout.lock`, it re-reads the checkout and records `confirming`, so of two commands started together only one goes on. It logs the attempt before it records `confirming` (so if the log can't be written nothing has changed, and it stops), signs in and greets the server, then looks at the checkout once more: if `cart clear` or anything else changed it, or the quote expired meanwhile, nothing is sent. Otherwise it restarts the clock that `cart clear` waits on and calls `confirm_checkout` with `checkout_id`, `fingerprint` and `confirmed: true`.
4. Only an explicit refusal from Chowdeck (status "failed", 401, 403, 429) counts as a definite failure; a timeout, 5xx or unreadable reply is "unknown". A reply to `confirm_checkout` counts as an order only when its status is "success"; anything else that is not a refusal is "unknown" too. A definite failure marks the checkout `failed` (quote again to retry). Once the confirmation is sent, a failure to write the log or the checkout on this computer is printed as a warning and never replaces the result. No reply marks it `unknown`: the CLI never retries and blocks quotes, orders and any cart, address or payment change until the user checks and runs `cart clear`.

Menu, vendor and address fields come from real replies (see CONTEXT.md). Cart ID, order ID and the quote's amount names haven't been seen yet, so they are looked up across likely names, and `--json` always shows exactly what the server returned. If the payable total isn't found, ordering is refused.

Chowdeck's MCP server has no cancellation or refund tool. `cancel` reads the order's status, says that it cancelled nothing and where to cancel, and exits with an error whatever the status and even if it could not be read, so that nothing takes the order for cancelled.

`track` only reads: every `--interval` seconds (30 by default, 5 to 3600) it calls `get_order_status` and `get_order_timeline`, prints the order when what it would print has changed (with `--json`, when the replies have), and stops after `--for` minutes (90 by default, a day at most) with a last look. It makes no judgement of its own about whether the order is over: no real timeline has been seen, and every rule tried on guessed replies could end a watch early. It reports the status in Chowdeck's word. A look that fails without a clear refusal (no answer, a server error, a sign-in that could not be renewed because its server did not answer, a reply that can't be read) is tried again at the next one, three times in a row at most; a refusal (not found, signed out, rate limited) stops it at once; if no look ever worked it ends with an error. A timeline that can't be read does not count as a failed look, since the status is still shown. The limits on `--interval` matter: a wait longer than a timer can hold would become no wait at all. The wait starts when a look ends, so slow replies stretch the time between looks, and `--for` can overrun by the time one look takes (two requests, 30 s each at most by default).

## Reminders

`remind` shows a desktop notification at a set time, unless the order log shows an order that day. It never searches, quotes or orders, and it calls nobody: the check reads `reminders.json` and `orders.jsonl` only. The notification's words are fixed; nothing from Chowdeck or the log is put in one.

`remind set` saves the reminder and has the system run `chowdeck remind tick` (this program, by its full path) every five minutes: a systemd user timer on Linux, a launch agent on macOS. Everything else is decided in `src/remind.ts`: which reminders exist, on which days, and whether one is due. A reminder is due from its time until two hours after, so a computer that was asleep still reminds on waking, and at most once a day; one missed over midnight is not shown the next day. A reminder set after its time has passed today is first shown tomorrow. It is marked as dealt with only after the notification was shown, so one that failed is tried at the next check. An order whose outcome is unknown counts as an order, and so does an attempt with no result logged after it: a reminder there could lead to a second one. `remind off` with no reminder left removes the system's entry, and `remind off` with no time does so without reading `reminders.json`, so it also clears up after a damaged file. A change to the schedule that fails puts the files back as they were, so a schedule that worked is not lost (on macOS the earlier agent is loaded again; should that fail too, launchd loads it at the next login); `remind list` warns when reminders exist but the schedule is not installed.

The check is given the data folder as a full path (and `CHOWDECK_NOTIFIER`, if set, as a full path when it was given as a path), so it reads the same files as the command that set the reminder. Because it is started by full path, moving the program or changing the Node version breaks it: run `remind set` again. systemd refuses a program path with `$`, a quote or a backslash in it, so `remind set` refuses one too. Reminders are for production only.

Windows has no built-in support yet. On any system, `CHOWDECK_SCHEDULER` and `CHOWDECK_NOTIFIER` name programs to use in place of the system's: the scheduler is called with `install NAME=VALUE... -- COMMAND...` (run that command every five minutes, with those variables in its environment), `remove`, or `installed` (exit 0 if it is); the notifier with the title and the text as its two arguments. Tests use these to stand in for the real tools.

## Configuration

| Variable | Meaning |
|---|---|
| `CHOWDECK_ENV` | `production` (default) or `sandbox`; `--sandbox` does the same |
| `CHOWDECK_HOME` | data directory (default `~/.config/chowdeck`), one subfolder per environment |
| `CHOWDECK_MCP_URL` | override the MCP endpoint (https, or http on localhost; for tests) |
| `CHOWDECK_CLIENT_ID` | override the OAuth client ID (a client metadata document URL) |
| `CHOWDECK_REDIRECT_PORT` | loopback callback port (default 53682; must be listed in the client document) |
| `CHOWDECK_ACCESS_TOKEN` | use this token instead of the stored session |
| `CHOWDECK_KEYCHAIN` | `off` stores the sign-in in a plain user-only file instead of using the system keychain |
| `CHOWDECK_TIMEOUT_MS` | request timeout (default 30000) |
| `CHOWDECK_SCHEDULER`, `CHOWDECK_NOTIFIER` | programs `remind` uses in place of the system's scheduler and notifier; see Reminders |
| `CHOWDECK_BROWSER` | the program `login` starts with the sign-in address as its one argument, in place of the system's opener. `login --no-browser` starts none and only prints the address |
