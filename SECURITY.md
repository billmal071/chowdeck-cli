# Security

This tool signs in to a Chowdeck account and can pay for orders, so security reports are taken seriously.

## Report a problem

Use [Report a vulnerability](https://github.com/billmal071/chowdeck-cli/security/advisories/new) to send it privately. Please don't open a public issue or pull request with the details.

Include what you found, how to reproduce it, and which version or commit you used. Never include anything from `~/.config/chowdeck`, an access token, or `--json` output with your address or order details.

## What is in scope

- The CLI in this repository: sign-in and token storage, the checks before an order is placed, and anything that could place or pay for an order the user did not approve.
- The agent skill in `skills/chowdeck/`.

Problems in Chowdeck's own service or its MCP server should go to Chowdeck.

## Supported versions

Only the latest version on `main` is supported.
