# Contributing

Bug reports, fixes and ideas are welcome. This tool spends real money, so changes near ordering get a careful review.

## Report a problem

[Open an issue](https://github.com/billmal071/chowdeck-cli/issues) with the command you ran, the error, your system and your Node version.

**Remove personal details first.** `--json` output can include your address and order details. To share the structure of a reply without the data, save it and run:

```bash
node scripts/shape.mjs reply.json
```

Never share anything from `~/.config/chowdeck`. If you find a security problem, don't put the details in a public issue: see [`SECURITY.md`](SECURITY.md) for how to send it privately.

## Make a change

You need Node.js 24 or newer.

```bash
git clone https://github.com/billmal071/chowdeck-cli
cd chowdeck-cli
npm install
npm test
```

The tests run against a local fake Chowdeck server, so you don't need an account. For anything larger than a small fix, open an issue first so we can agree on the approach.

1. Create a branch.
2. Write a test that fails without your change, watch it fail, then make the change. We work test-first.
3. Run `npm run typecheck` and `npm test`.
4. Update the README, `docs/` and the agent skill if behaviour changed.
5. Open a pull request that says what changed and how you checked it. It is merged after a code review and a green CI run.

[`AGENTS.md`](AGENTS.md) has the rules for safe changes, for people and AI agents alike, and [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) explains the code. Pull requests written with AI are fine if you have read and tested them yourself.

## Test against the real Chowdeck

Set a ₦1 limit first, so the CLI refuses to order:

```bash
chowdeck config --max-spend 1
```

`chowdeck quote` pays nothing, but it changes the cart on your real account. Never run `chowdeck order --confirm` to test something.

By contributing, you agree that your work is released under the [MIT license](LICENSE).
