# Project context and decisions

Read this first when picking the project up in a new session. Last updated 2026-12-22.

## Goal

A CLI plus an agent skill so a person's AI assistant can order on Chowdeck (Nigerian delivery platform) for them, with the person approving every order.

## State of play

| Area | Status |
|---|---|
| CLI on Chowdeck's official MCP server (sign-in, addresses, search, menus, options, cart, vouchers, quote, order, status) | Built; tested against a local fake server (38 tests) |
| Safety: dry run, exact-quote confirmation, spend cap, no auto-retry, order log | Built and tested |
| Agent skill | Rewritten for the MCP flow |
| OAuth client document | Live on GitHub Pages at `https://chowdeck.godofshinobi.dev/oauth/client.json` (`docs/CNAME`). Changing the domain breaks sign-in until `src/env.ts` and `docs/oauth/client.json` match it, because Chowdeck does not follow redirects |
| Live test against Chowdeck | **Partly done (2026-12-22, production, by the user):** sign-in, tools, search, menu, item, addresses, cart sync and payment options work. `prepare_checkout` was reached but refused (empty wallet), so no real quote or order has been seen |
| Saved sign-in | Encrypted with the key in the system keychain; verified with a real Linux keyring. macOS and Windows code is tested only with stand-ins for the system tools |
| Sandbox | Registration is disabled; Chowdeck must provision an account (asked for on 2026-12-22 if the user sent the request). Until then use production for browsing and quotes only, with `config --max-spend 1` |
| Cancel orders | Not possible: the MCP server has no cancellation tool |

## Key findings (2026-12-22)

- Chowdeck publishes an MCP server: docs at https://chowdeck-api.readme.io/docs/mcp-getting-started (pages: getting started, authentication, tools, ordering and vouchers, troubleshooting).
- Endpoints: production `https://api.chowdeck.com/mcp`, sandbox `https://console-api.chowdeck.com/mcp`. Both answer every unauthenticated request (including `tools/list`) with 401, so live schemas need a signed-in session.
- OAuth: authorization code + PKCE S256, public clients (`token_endpoint_auth_method: none`), `resource` parameter, `client_id_metadata_document_supported: true`, `iss` in the authorization response, no dynamic registration. Scopes: `addresses:read/write`, `catalog:read`, `cart:write`, `checkout:write`, `orders:read` (+ `identity:read` in the sandbox). Access tokens 1 hour; refresh tokens rotate, 30 days maximum.
- 21 tools. `prepare_checkout` returns `checkout_id`, `expires_at` and `quote` (`fingerprint`, `currency`, `amounts`) and pays nothing. `confirm_checkout(checkout_id, fingerprint, confirmed: true)` creates and pays for a real order; confirmations expire after 5 minutes and replays are rejected. A timeout is not proof that no order was created.
- Amounts are integers in minor units. Currencies: NGN, GHS, XAF, XOF.
- **Real reply fields** (production, 2026-12-22). Vendors: `id`, `name`, `location`, `currency`, `is_open`, `is_temporarily_unavailable`, `opening_time_text`, `delivery_price`, `minimum_order_amount`, `minimum_delivery_time`, `maximum_delivery_time`. Catalog items: `id`, `name`, `price`, `discount_price` (equal to `price` when not discounted), `in_stock`, `is_active`, `is_published`, `maximum_quantity`, `container_name`, `container_price` (packaging), `modifiers[]` = groups with `id`, `name`, `minimum_selection`, `maximum_selection`, `items[]` (`id`, `name`, `price`, `in_stock`). Addresses: `id`, `pretty_name`, `city`, `state`. Payment options: `type`, `pretty_name`, `is_current_active` (the wallet has no `id`; a card's fields are unseen).
- Cart item sent: `{item_id, type: "menu", quantity, modifiers: [{id, menu_group_id, quantity}], pack_reference}`.
- An underfunded wallet makes `prepare_checkout` fail with code 400 and `data: {shortfall, currency}`, so there is no price until the wallet covers the order.
- **Still unseen:** a successful `prepare_checkout` (names inside `quote.amounts`) and `confirm_checkout` (order ID). The CLI refuses to order if it can't identify the payable total. Next: run `chowdeck quote --json`, then `scripts/shape.mjs`, and tighten `quoteTotal` in `src/fields.ts`.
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
2. User tops up the wallet (or saves a card), keeps `config --max-spend 1`, runs `chowdeck quote --json` and shares its structure with `scripts/shape.mjs`.
3. Match `quoteTotal` and the fake server to it; re-run `npm test`.
4. One small real order the user approves (or a sandbox order, if Chowdeck provisions an account), then check `status` and `timeline`.
5. Publish to npm.
