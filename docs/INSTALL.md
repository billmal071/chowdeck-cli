# Install and set up

Needs Node 24 or newer.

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

The CLI identifies itself to Chowdeck with the document at `https://chowdeck.godofshinobi.dev/oauth/client.json` (from `docs/oauth/client.json`). It must be live for sign-in to work: in the repository's GitHub settings, **Pages → Build and deployment → Deploy from a branch → `main` / `/docs`**.

## 3. Choose an address and payment

```bash
chowdeck address list
chowdeck address use ADDRESS_ID
chowdeck config --max-spend 15000   # per-order cap in naira (the default)
```

Payment defaults to your Chowdeck wallet. To use a saved card, quote once, then run `chowdeck pay options` and `chowdeck pay use card PAYMENT_METHOD_ID`.

## 4. Install the skill so your agent knows how to use it

The skill is `skills/chowdeck/SKILL.md`. The agent runs `chowdeck` in a shell, so make sure `chowdeck --help` works in the shell the agent uses, and sign in yourself first.

```bash
chowdeck skill install                # Claude Code, all projects
chowdeck skill install --project      # Claude Code, this project only
chowdeck skill install --dir PATH     # another agent's skills folder
```

Other ways: `npx skills add billmal071/chowdeck-cli` installs it for many agents, and `chowdeck skill` prints it so you can paste it into any agent's instructions. Run the install again after updating the CLI.

If Chowdeck has given you a sandbox account, try it there first: `export CHOWDECK_ENV=sandbox`.

## Where data lives

`~/.config/chowdeck/<production|sandbox>/` (or `$CHOWDECK_HOME`): `tokens.json` (your sign-in, see below), `settings.json`, `cart.json`, `checkout.json` (the last prepared quote), `orders.jsonl` (order log) and `reminders.json`. Keep the folder private. To remove everything: if you set reminders, run `chowdeck remind off` (it removes their entry in your system's schedule); run `chowdeck logout`, then `npm uninstall -g chowdeck-cli`, delete that folder and `~/.claude/skills/chowdeck`.

## How your sign-in is stored

You sign in once and stay signed in for up to 30 days, Chowdeck's limit. `chowdeck whoami` shows how the sign-in is stored.

- **With a system keychain**, `tokens.json` is encrypted (AES-256-GCM) and its key is kept by the macOS Keychain, Linux Secret Service (needs `secret-tool`, package `libsecret-tools` or `libsecret`) or Windows data protection (DPAPI). A copied file or backup is useless without your login.
- **Without one** (servers, containers, some WSL setups), it is a plain file only your user account can read, and `chowdeck login` warns you. `CHOWDECK_KEYCHAIN=off` forces this.

This does not protect against a malicious program running as you, which can ask the keychain for the key just as the CLI does. Keep your wallet balance low, or don't save a card, if that worries you. `chowdeck logout` deletes the sign-in from this computer; Chowdeck documents no way to end it on their side.
