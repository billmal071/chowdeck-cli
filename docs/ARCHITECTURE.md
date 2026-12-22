# Architecture

```
src/cli.ts       commands, safety checks, output (human or --json)
src/mcp.ts       minimal MCP client: Streamable HTTP POST, JSON-RPC, one refresh-and-retry on 401
src/oauth.ts     OAuth 2.0 + PKCE: discovery, loopback sign-in, code exchange, refresh with rotation
src/session.ts   token storage: encryption, plain-file fallback, cross-process renewal lock
src/keychain.ts  macOS Keychain, Linux Secret Service and Windows DPAPI, via system tools
src/files.ts     atomic, user-only file writes
src/env.ts       production / sandbox endpoints, client ID, redirect port
src/store.ts     per-environment files under $CHOWDECK_HOME
src/cart.ts      local cart: merging lines, wire format, zeroing removed lines, quote hash
src/fields.ts    defensive field lookup for response fields Chowdeck's docs don't name; quote total
src/skill.ts     `chowdeck skill`: prints or installs the bundled agent skill
src/money.ts     minor units and formatting (NGN, GHS, XAF, XOF)
src/testing/fakeChowdeck.ts   local fake of Chowdeck's OAuth and MCP servers for the tests
skills/chowdeck/SKILL.md      instructions that teach an agent the ordering workflow
scripts/build.mjs            clean build, and makes dist/cli.js executable
scripts/test.mjs             builds, then runs every test file with coverage, and fails below its coverage floors
scripts/check-package.mjs    fails unless the npm package holds the CLI and skill and nothing else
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
- The authorize request includes `resource` (the exact MCP URL), PKCE S256 and a random `state`. The callback checks `state`, and `iss` when present.
- Access tokens last an hour and are refreshed a minute before expiry. Refresh tokens rotate (the new one is saved) and the chain ends 30 days after sign-in.
- Tokens are encrypted in `tokens.json`; only the random 256-bit key is in the system keychain, so token size doesn't matter and a renewal replaces one file. The key goes to the system tool over stdin, never as an argument.
- Refresh tokens work once, so renewal holds `tokens.lock` and re-reads the session first. A lock whose owner has died is removed.
- `CHOWDECK_ACCESS_TOKEN` overrides the stored session (used by tests).

## Ordering flow and safety

1. `cart add` validates the item and each `--modifier GROUP_ID:OPTION_ID[:QTY]` against `get_vendor_catalog` and stores the line locally. It refuses sold-out items and choices, missing required choices and too many choices.
2. `quote` sends the whole cart (`create_cart`, or `update_cart` with removed lines at quantity 0), refuses if Chowdeck's cart holds menu lines the CLI didn't send, then calls `prepare_checkout`. It stores `checkout_id`, `quote.fingerprint`, currency, expiry, the payable total and a hash of the cart, notes and address in `checkout.json`. Nothing is paid.
3. `order` is a dry run. `order --confirm` checks: a prepared checkout exists; cart, notes and address hash unchanged; not expired; payable total identified; total within `max_spend`. It records `confirming` and logs the attempt before calling `confirm_checkout` with `checkout_id`, `fingerprint` and `confirmed: true`.
4. Only an explicit refusal from Chowdeck (status "failed", 401, 403, 429) counts as a definite failure; a timeout, 5xx or unreadable reply is "unknown". A definite failure marks the checkout `failed` (quote again to retry). No reply marks it `unknown`: the CLI never retries and blocks quotes, orders and any cart, address or payment change until the user checks and runs `cart clear`.

Menu, vendor and address fields come from real replies (see CONTEXT.md). Cart ID, order ID and the quote's amount names haven't been seen yet, so they are looked up across likely names, and `--json` always shows exactly what the server returned. If the payable total isn't found, ordering is refused.

There is no cancel command because Chowdeck's MCP server has no cancellation or refund tool.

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
