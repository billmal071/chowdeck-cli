# Instructions for AI agents

**Only want to order food with this tool?** Read [`skills/chowdeck/SKILL.md`](skills/chowdeck/SKILL.md) instead. This file is for working on the code.

chowdeck-cli is a TypeScript command-line client for Chowdeck's official MCP server, plus an agent skill. Read [`docs/CONTEXT.md`](docs/CONTEXT.md) first (status, findings, decisions, next steps), then [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Commands

- `npm install` installs and builds. `npm run build` rebuilds into `dist/`.
- `npm run typecheck` and `npm test` must both pass before you commit. Tests use a local fake Chowdeck server: no network, account or keychain.

## Rules

- **Never place a real order while developing.** `confirm_checkout` creates and pays for one. Don't run `chowdeck order --confirm` against production, and don't call Chowdeck's server around the CLI.
- **Never loosen the checks before `confirm_checkout`:** exact unchanged quote, not expired, total identified, within the spend cap, user confirmed. Never retry it automatically. Anything short of an explicit refusal is an unknown outcome.
- **Don't guess fields that decide money.** Read them from a real reply first. `node scripts/shape.mjs reply.json` prints a reply's structure without personal data.
- **Keep secrets out.** Never read, print or commit anything from `~/.config/chowdeck`, or saved replies (`search.json`, `quote.json` and so on), which can hold addresses.
- **Tests never touch the real keychain:** set `CHOWDECK_KEYCHAIN=off` or pass a fake.
- No runtime dependencies without a strong reason.
- When behaviour changes, update the fake server (`src/testing/fakeChowdeck.ts`), tests, `skills/chowdeck/SKILL.md`, `README.md` and `docs/` in the same change.
- `docs/` is a public website. `docs/oauth/client.json` and `docs/CNAME` keep sign-in working: don't move or rename them without changing `src/env.ts` to match.

Real sign-in needs a browser on the user's own computer, so a cloud session can't complete it.
