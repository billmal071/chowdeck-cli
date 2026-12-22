# Project context and decisions

Read this first when picking the project up in a new session. Last updated 2026-12-22.

## Goal

A CLI plus an agent skill so a person's AI assistant can order on Chowdeck (Nigerian delivery platform) for them, with the person approving every order.

## State of play

| Area | Status |
|---|---|
| CLI on Chowdeck's official MCP server (sign-in, addresses, search, menus, options, cart, vouchers, quote, order, status) | Built; tested against a local fake server (35 tests) |
| Safety: dry run, exact-quote confirmation, spend cap, no auto-retry, order log | Built and tested |
| Agent skill | Rewritten for the MCP flow |
| OAuth client document | Live on GitHub Pages at `https://chowdeck.godofshinobi.dev/oauth/client.json` (`docs/CNAME`). Changing the domain breaks sign-in until `src/env.ts` and `docs/oauth/client.json` match it, because Chowdeck does not follow redirects |
| Live test against Chowdeck | **Not done yet**: needs the user to sign in (sandbox first) on their own machine |
| Saved sign-in | Encrypted with the key in the system keychain; verified with a real Linux keyring. macOS and Windows code is tested only with stand-ins for the system tools |
| Sandbox | Registration is disabled; Chowdeck must provision an account (asked for on 2026-12-22 if the user sent the request). Until then use production for browsing and quotes only, with `config --max-spend 1` |
| Cancel orders | Not possible: the MCP server has no cancellation tool |

## Key findings (2026-12-22)

- Chowdeck publishes an MCP server: docs at https://chowdeck-api.readme.io/docs/mcp-getting-started (pages: getting started, authentication, tools, ordering and vouchers, troubleshooting).
- Endpoints: production `https://api.chowdeck.com/mcp`, sandbox `https://console-api.chowdeck.com/mcp`. Both answer every unauthenticated request (including `tools/list`) with 401, so live schemas need a signed-in session.
- OAuth: authorization code + PKCE S256, public clients (`token_endpoint_auth_method: none`), `resource` parameter, `client_id_metadata_document_supported: true`, `iss` in the authorization response, no dynamic registration. Scopes: `addresses:read/write`, `catalog:read`, `cart:write`, `checkout:write`, `orders:read` (+ `identity:read` in the sandbox). Access tokens 1 hour; refresh tokens rotate, 30 days maximum.
- 21 tools. `prepare_checkout` returns `checkout_id`, `expires_at` and `quote` (`fingerprint`, `currency`, `amounts`) and pays nothing. `confirm_checkout(checkout_id, fingerprint, confirmed: true)` creates and pays for a real order; confirmations expire after 5 minutes and replays are rejected. A timeout is not proof that no order was created.
- Amounts are integers in minor units. Currencies: NGN, GHS, XAF, XOF.
- Documented exactly: cart item `{item_id, type: "menu", quantity, modifiers: [{id, menu_group_id, quantity}], pack_reference}`. **Not documented**: response field names for item names/prices, option groups, cart ID, quote amount names, and the order ID from `confirm_checkout`. The CLI looks these up defensively and refuses to order if the payable total can't be identified. **After the first real sign-in, run `chowdeck tools --json` and a sandbox quote with `--json`, and tighten `src/fields.ts` to the real field names.**
- No cancellation or refund tool, and no documented rate-limit numbers (only: back off on 429).

## History

- The first version automated chowdeck.com in a browser (Playwright). It worked for browsing, cart and subtotal, but checkout needed a logged-in session and the site had a Cloudflare challenge, so ordering was never built. It was removed on 2026-12-22 when Chowdeck's MCP server appeared; the code is in git history before that date (commit `3bafe38`).
- A partner-access email was drafted in `docs/outreach/` before the MCP server existed. It is likely no longer needed.

## Decisions

- **TypeScript**, Node 20+, no runtime dependencies (hand-written MCP and OAuth clients, Node's `fetch`).
- **Local cart is the source of truth**; it is sent to Chowdeck in full on `quote`.
- **Modifiers by ID** (`--modifier GROUP_ID:OPTION_ID`), because option field names are undocumented and names can be ambiguous.
- **Fail closed on money**: no identified payable total, no order.
- **Repo:** https://github.com/billmal071/chowdeck-cli (public, `main`). Commits are authored as `billmal071 <5255082+billmal071@users.noreply.github.com>` with no AI trailers, at the user's request. License MIT.

## Next steps

1. (Done) GitHub Pages is live and Chowdeck accepts the client document.
2. On the user's machine: `chowdeck login --sandbox`, then `chowdeck tools --json`, address, search, menu, cart, `quote --json`, and one sandbox `order --confirm`. Advance it in the sandbox console (https://console.chowdeck.com) and check `status`/`timeline`.
3. Tighten `src/fields.ts` and the fake server to the real field names; re-run `npm test`.
4. Then production, starting with a small order.
