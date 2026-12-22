# chowdeck-cli

CLI and agent skill for ordering on Chowdeck through Chowdeck's official MCP server. Read `docs/CONTEXT.md` first (status, findings, decisions, next steps), then `docs/ARCHITECTURE.md`.

- Build: `npm install && npm run build`; typecheck: `npm run typecheck`; tests: `npm test` (uses a local fake Chowdeck server, no network).
- `--sandbox` / `CHOWDECK_ENV=sandbox` uses Chowdeck's test environment. Real sign-in needs a browser on the user's machine; a cloud session can't complete it.
- `confirm_checkout` creates and pays for a real order. Never call it outside `order --confirm`, never retry it automatically, and never loosen the checks before it (exact quote, expiry, identified total, spend cap).
- Don't guess undocumented response fields for anything that decides money; read them from a real `--json` response first.
- Commits are authored as `billmal071 <5255082+billmal071@users.noreply.github.com>` with no AI trailers, unless the user says otherwise.
