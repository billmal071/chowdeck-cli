# Project context and decisions

Read this first when picking the project up in a new session. Last updated 2027-01-01.

## Goal

A CLI plus an agent skill so a person's AI assistant can order on Chowdeck (Nigerian delivery platform) for them, with the person approving every order.

## State of play

| Area | Status |
|---|---|
| CLI on Chowdeck's official MCP server (sign-in, addresses, search, menus, options, cart, vouchers, quote, order, status) | Built; tested against a local fake server (283 tests; every line, branch and function is run by a test, and `npm test` fails if one is not); see "Not yet tested" under Decisions |
| Safety: dry run, exact-quote confirmation, spend cap, no auto-retry, order log | Built and tested |
| Agent skill | Rewritten for the MCP flow |
| OAuth client document | Live on GitHub Pages at `https://chowdeck.godofshinobi.dev/oauth/client.json` (`docs/CNAME`). Changing the domain breaks sign-in until `src/env.ts` and `docs/oauth/client.json` match it, because Chowdeck does not follow redirects |
| Live test against Chowdeck | **Partly done (2026-12-22, production, by the user):** sign-in, tools, search, menu, item, addresses, cart sync and payment options work. Reported by the user on 2027-01-01: they have tested paying and it works, with money in the wallet or a saved card. No real quote, order or timeline reply has been captured here, so the field names are still guesses, and `track` has not been reported as tried |
| Saved sign-in | Encrypted with the key in the system keychain; verified with a real Linux keyring. macOS and Windows code is tested only with stand-ins for the system tools |
| Sandbox | Registration is disabled; Chowdeck must provision an account (asked for on 2026-12-22 if the user sent the request). Until then use production for browsing and quotes only, with `config --max-spend 1` |
| Cancel orders | Not possible: the MCP server has no cancellation tool (22 tools listed on 2026-12-24, none cancels). `cancel` says so and fails |
| Watch an order (`track`) | Built against guessed replies; needs a real order to check the field names |
| Meal reminders (`remind`) | Built for Linux (systemd user timer, `notify-send`) and macOS (launch agent, `osascript`); not Windows. On Linux, tried on 2026-12-25: systemd accepts the unit files and `remind test` shows a notification; the timer itself has not been left running for a day. macOS is tested only through stand-in tools: nobody has run it on a Mac |
| CI and releases | GitHub Actions: `ci.yml` runs typecheck and tests on Node 24 (Linux, macOS, Windows), fails below the coverage floors in `scripts/test.mjs`, and checks the npm package's contents. `release.yml` publishes to npm when a GitHub release is published, through npm trusted publishing (no token in the repo); it can't work until the package exists on npm and the trusted publisher is added there. Dependabot updates npm and Actions weekly |

## Key findings (2026-12-22)

- Chowdeck publishes an MCP server: docs at https://chowdeck-api.readme.io/docs/mcp-getting-started (pages: getting started, authentication, tools, ordering and vouchers, troubleshooting).
- Endpoints: production `https://api.chowdeck.com/mcp`, sandbox `https://console-api.chowdeck.com/mcp`. Both answer every unauthenticated request (including `tools/list`) with 401, so live schemas need a signed-in session.
- OAuth: authorization code + PKCE S256, public clients (`token_endpoint_auth_method: none`), `resource` parameter, `client_id_metadata_document_supported: true`, `iss` in the authorization response, no dynamic registration. Scopes: `addresses:read/write`, `catalog:read`, `cart:write`, `checkout:write`, `orders:read` (+ `identity:read` in the sandbox). Access tokens 1 hour; refresh tokens rotate, 30 days maximum.
- 21 tools. `prepare_checkout` returns `checkout_id`, `expires_at` and `quote` (`fingerprint`, `currency`, `amounts`) and pays nothing. `confirm_checkout(checkout_id, fingerprint, confirmed: true)` creates and pays for a real order; confirmations expire after 5 minutes and replays are rejected. A timeout is not proof that no order was created.
- Amounts are integers in minor units. Currencies: NGN, GHS, XAF, XOF.
- **Real reply fields** (production, 2026-12-22). Vendors: `id`, `name`, `location`, `currency`, `is_open`, `is_temporarily_unavailable`, `opening_time_text`, `delivery_price`, `minimum_order_amount`, `minimum_delivery_time`, `maximum_delivery_time`. Catalog items: `id`, `name`, `price`, `discount_price` (equal to `price` when not discounted), `in_stock`, `is_active`, `is_published`, `maximum_quantity`, `container_name`, `container_price` (packaging), `modifiers[]` = groups with `id`, `name`, `minimum_selection`, `maximum_selection`, `items[]` (`id`, `name`, `price`, `in_stock`). Addresses: `id`, `pretty_name`, `city`, `state`. Payment options: `type`, `pretty_name`, `is_current_active` (the wallet has no `id`; a card's fields are unseen).
- Cart item sent: `{item_id, type: "menu", quantity, modifiers: [{id, menu_group_id, quantity}], pack_reference}`.
- An underfunded wallet makes `prepare_checkout` fail with code 400 and `data: {shortfall, currency}`, so there is no price until the wallet covers the order.
- **Reply not captured here:** a successful `prepare_checkout` (names inside `quote.amounts`) and `confirm_checkout` (order ID). The CLI refuses to order if it can't identify the payable total. Next: run `chowdeck quote --json`, then `scripts/shape.mjs`, and tighten `quoteTotal` in `src/fields.ts`.
- No cancellation or refund tool, and no documented rate-limit numbers (only: back off on 429).

## History

- The first version automated chowdeck.com in a browser (Playwright). It worked for browsing, cart and subtotal, but checkout needed a logged-in session and the site had a Cloudflare challenge, so ordering was never built. It was removed on 2026-12-22 when Chowdeck's MCP server appeared; the code is in git history before that date (commit `3bafe38`).
- A partner-access email was drafted in `docs/outreach/` before the MCP server existed. It is likely no longer needed.

## Decisions

- **TypeScript**, Node 24+ (`.nvmrc`; decided 2026-12-22), no runtime dependencies (hand-written MCP and OAuth clients, Node's `fetch`).
- **Local cart is the source of truth**; it is sent to Chowdeck in full on `quote`.
- **Modifiers by ID** (`--modifier GROUP_ID:OPTION_ID`), because names can be ambiguous.
- **Fail closed on money**: no identified payable total, no order. The same for an unreadable expiry, an unknown currency, a cart reply that can't be compared, and a confirmation reply that doesn't say "success" (decided 2026-12-22, after a bug and security review).
- **One command at a time changes local state** (`checkout.lock`), and a command given an option it doesn't take does nothing.
- **Test-driven** (decided 2026-12-22): a failing test comes before the code that makes it pass. `npm test` enforces coverage floors.
- **Every change goes through a pull request and a code review before it is merged** (decided 2026-12-22), Dependabot's included. See `AGENTS.md`.
- **Reminders only know this computer's orders:** `remind tick` reads `orders.jsonl` and never asks Chowdeck, so an order made in the Chowdeck app or on another computer does not quiet a reminder, yet the notification says "You have not ordered today" `--help` says "unless you ordered that day" and `remind set` prints "unless you have ordered that day". The readme, website and skill now say so; those three texts in `src/cli.ts` still need rewording (a code change, test first).
- **Tested only against guessed replies:** `address search` and `address add`, `timeline` and `track` (a step's time is looked for under `time`, `timestamp` or `at`, its minutes to go under `eta` or `eta_minutes`; Chowdeck's tool description says a step still to come has a null timestamp and that ETAs are in minutes, but no reply has been seen; if the real names differ, `track` still prints the status and each change. `track` stops only at its time limit: once a real order shows which status or timeline means "over", make it stop there), the voucher commands, `search --products` and `tools`. Their replies have not been seen from the real server, so the fake server answers with the names the CLI already reads (`place_id`, `latitude`, `data.id` and so on); the tests show what the CLI does with such a reply, not that Chowdeck sends one. **Not tested:** `login` opening the system's own browser (tests use `--no-browser` or a stand-in named in `CHOWDECK_BROWSER`), and each system's real keychain tool (tests give the commands to a stand-in). Full coverage means every line ran, not that every reply Chowdeck can send was tried.
- **Repo:** https://github.com/billmal071/chowdeck-cli (public, `main`). Commits are authored as `billmal071 <5255082+billmal071@users.noreply.github.com>` with no AI trailers, at the user's request. License MIT.

## Next steps

Do these on the computer that is signed in. A cloud session can't sign in.

1. **Capture the real replies.** Paying works (reported by the user on 2027-01-01), but no quote reply has been saved to read the field names from. This needs money in the wallet or a saved card. Set `chowdeck config --max-spend 1` first so the CLI refuses to order. Then:
   ```bash
   chowdeck quote --json > quote.json 2> quote-error.txt
   node scripts/shape.mjs quote.json
   ```
   With a card, look at `chowdeck pay options --json` first: a card's fields are unseen, and `pay use card` needs its ID.
2. **Match the code to it.**
   - `quoteTotal` in `src/fields.ts`: replace the guessed list of names with the real field for the amount to pay. Check it equals items + packaging + delivery + fees - discounts, and matches the Chowdeck app. Decide what counts against the spend cap when a voucher or a wallet/card split applies.
   - `cartIdOf` and the order ID lookup in `src/cli.ts` also try several names; keep only the real ones once seen.
   - Copy the real shape into `src/testing/fakeChowdeck.ts`, then run `npm test`.
   - `expires_at` must be a full timestamp with a time zone (as in `2026-12-22T17:03:00Z`) or the CLI refuses to order. If the real one differs, change `expiryMs` in `src/fields.ts` to match it.
   - These checks refuse when the reply is not shaped as guessed, so a real reply may show they need the real names (each says "rerun with --json and report it"):
     - `quote` needs the cart reply's lines at `data.items`, `data.cart_items` or `data.cart.items` (it checks every one of them that is a list), each with `item_id` and `quantity` (`cartMismatch` in `src/cart.ts`).
     - `quote` treats a `get_cart` error as "no cart yet" only when the reply's `status` is "failed". If the real "no cart" answer is shaped differently, every first quote for a vendor fails.
     - `quote` compares choices only when the cart reply lists `modifiers` as an array (of `menu_group_id`, `id`, `quantity`) on a line; it refuses `modifiers` in any other form, and warns when the cart has choices and no line lists any. It refuses any line whose `type` is not `menu` or `container`, and any quantity that is not a whole number of 0 or more.
     - `quote` needs `quote.currency` to be NGN, GHS, XAF or XOF.
     - `order --confirm` counts a reply as an order only when its `status` is "success".
     - `--tip` needs the menu item's `currency`, recorded when it is added. A cart filled before 2026-12-22 has none: clear it and add the items again.
   - Left from the 2026-12-22 reviews:
     - `logout` can't end the sign-in at Chowdeck: its sign-in server names no revocation endpoint (public metadata read 2026-12-22). `logout` says so. If one appears, call it from `logout`.
     - Packaging (`container`) lines in Chowdeck's cart are counted and shown by `quote`, not limited: nothing in a real reply seen so far says how many to expect.
     - `pack_reference` is compared only when the cart names packs and the reply lists them. If Chowdeck renames packs, every quote with `--pack` is refused; read a real reply.
     - After the last look at the checkout, `confirm_checkout` is sent at once, with two exceptions: a sign-in that expires in that instant is renewed first, and a 401 answer to the confirmation leads to a renewal and one resend (`src/mcp.ts`). Either can wait up to 90 s for another command that is renewing, so the confirmation could go out after `cart clear` stopped waiting. The resend is safe only because a 401 is refused before the request is processed.
     - If the checkout can't be saved as `confirming` after the attempt was logged (a full disk), the command stops with the bare file error and nothing is sent, but `history` shows an attempt with no result. Say "nothing was ordered" there, with a test that makes that one write fail (a script loaded through `NODE_OPTIONS=--require` that wraps `fs.promises.rename` can).
     - A sign-in server that sends its headers and then stalls is not stopped by the 30 s timeout: a renewal waited five minutes in a test, holding the sign-in lock, and then counted as a refusal. Older than `track`, and it does not affect whether an order is sent. Put a time limit on reading the reply in `tokenRequest` (`src/oauth.ts`), and check `src/mcp.ts` for the same.
     - A quote that waited for another quote uses the address and payment method read before the wait; if they changed, its result is thrown away at the end and it must be run again.
3. **Capture a real order's replies.** On the next real order, the user picks it, sees the full quote, sets the spend cap just above it and runs `chowdeck order --confirm` themselves. An agent must not run it to test. Quotes expire within about 5 minutes. Save the reply's structure, then check `status`, `timeline` and `history`.
4. **Update the status notes** in `README.md` ("Status: early") and `docs/index.html` ("Where it stands"), and the status table above.
5. **Try the skill with a real agent** (`chowdeck skill install`) with the cap at 1: it should ask about required options, show the whole quote and stop for approval.
6. **Publish to npm** from the user's account. `chowdeck-cli` was free on 2026-12-22. Then make `npm install -g chowdeck-cli` the install step in the README, website and skill. The first publish is by hand (`npm publish`); then add the trusted publisher on npmjs.com (GitHub Actions, `billmal071/chowdeck-cli`, workflow `release.yml`, environment `npm`) so later versions publish from a GitHub release whose tag is `v` + the `package.json` version.
7. Later: test sign-in storage on macOS and Windows; delete `docs/outreach/` if the user agrees, since it is public on the website.
