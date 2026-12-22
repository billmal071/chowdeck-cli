# chowdeck-cli

Order food, groceries and pharmacy items on [Chowdeck](https://chowdeck.com) from the terminal, through Chowdeck's official MCP server, plus an agent skill so an AI assistant can do it for you with your approval.

```bash
npm install && npm run build
node dist/cli.js login                    # sign in on Chowdeck's page in your browser
node dist/cli.js address list
node dist/cli.js address use ADDRESS_ID
node dist/cli.js search jollof
node dist/cli.js menu VENDOR_ID
node dist/cli.js item VENDOR_ID ITEM_ID   # option groups and their --modifier IDs
node dist/cli.js cart add VENDOR_ID ITEM_ID 1 --modifier GROUP_ID:OPTION_ID
node dist/cli.js quote                    # prices the order on Chowdeck; pays nothing
node dist/cli.js order                    # dry run
node dist/cli.js order --confirm          # places and pays for it
```

Add `--sandbox` (or `CHOWDECK_ENV=sandbox`) to use Chowdeck's test environment, and `--json` to any command for machine-readable output.

## Safety

- Nothing is paid for without `order --confirm`, and only for the exact quote last prepared: a changed cart, address or payment method, or an expired quote, needs a new `quote`.
- A per-order spend cap (`config --max-spend`, default ₦15,000). If the quote's payable total can't be identified, ordering is refused rather than guessed.
- A confirmation that gets no reply is never retried, and further orders are blocked until you have checked what happened.
- Every confirmation attempt and result is logged to `orders.jsonl`.
- Sign-in uses OAuth with PKCE on Chowdeck's own page; the CLI never sees your password or OTP.
- The saved sign-in is encrypted, with its key in your system's keychain where there is one (see [`docs/INSTALL.md`](docs/INSTALL.md#how-your-sign-in-is-stored)).

## Docs

- [`docs/INSTALL.md`](docs/INSTALL.md): install, sign in, install the agent skill
- [`docs/CONTEXT.md`](docs/CONTEXT.md): status, findings about Chowdeck, decisions and next steps (start here in a new session)
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md): code layout, MCP client, OAuth, safety model, configuration
- [`skills/chowdeck/SKILL.md`](skills/chowdeck/SKILL.md): the agent skill

`npm test` runs the unit and end-to-end tests against a local fake Chowdeck server.

## License

[MIT](LICENSE)
