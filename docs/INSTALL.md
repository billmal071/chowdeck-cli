# Install and set up

Needs Node 20 or newer.

## 1. Install the CLI

```bash
git clone https://github.com/billmal071/chowdeck-cli
cd chowdeck-cli
npm install          # also builds, via the `prepare` script
npm install -g .     # puts `chowdeck` on your PATH, linked to this folder
```

Keep the clone in place: the global command points at it. After `git pull`, run `npm install` again. For a standalone copy instead, run `npm pack` and `npm install -g ./chowdeck-cli-*.tgz`.

Don't install straight from GitHub with `npm install -g github:billmal071/chowdeck-cli`: with npm 10.9 it links to a temporary clone that is deleted afterwards.

## 2. Sign in

```bash
chowdeck login             # production
chowdeck login --sandbox   # Chowdeck's test environment
```

This opens Chowdeck's sign-in and consent page in your browser and waits for it on `http://127.0.0.1:53682/callback`. Run it on the computer whose browser you use. The session lasts up to 30 days (access tokens renew automatically); `chowdeck logout` forgets it on this computer.

The CLI identifies itself to Chowdeck with the document at `https://billmal071.github.io/chowdeck-cli/oauth/client.json` (from `docs/oauth/client.json`). It must be live for sign-in to work: in the repository's GitHub settings, **Pages → Build and deployment → Deploy from a branch → `main` / `/docs`**.

## 3. Choose an address and payment

```bash
chowdeck address list
chowdeck address use ADDRESS_ID
chowdeck config --max-spend 15000   # per-order cap in naira (the default)
```

Payment defaults to your Chowdeck wallet. To use a saved card, quote once, then run `chowdeck pay options` and `chowdeck pay use card PAYMENT_METHOD_ID`.

## 4. Install the skill so your agent knows how to use it

The skill is `skills/chowdeck/SKILL.md`. The agent runs `chowdeck` in a shell, so make sure `chowdeck --help` works in the shell the agent uses, and sign in yourself first.

- **Claude Code (all projects):**
  ```bash
  mkdir -p ~/.claude/skills/chowdeck
  cp skills/chowdeck/SKILL.md ~/.claude/skills/chowdeck/SKILL.md
  ```
- **Claude Code (one project):** copy it to `.claude/skills/chowdeck/SKILL.md` inside that project.
- **Other agents:** it is plain markdown instructions. Paste it into the agent's instructions or rules file.

Try it in the sandbox first: `export CHOWDECK_ENV=sandbox`.

## Where data lives

`~/.config/chowdeck/<production|sandbox>/` (or `$CHOWDECK_HOME`): `tokens.json` (your session), `settings.json`, `cart.json`, `checkout.json` (the last prepared quote) and `orders.jsonl` (order log). Keep the folder private. To remove everything: `npm uninstall -g chowdeck-cli`, delete that folder and `~/.claude/skills/chowdeck`.
