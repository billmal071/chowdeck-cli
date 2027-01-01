<p align="center"><img src="docs/logo.svg" width="96" height="96" alt=""></p>

# chowdeck-cli

[![CI](https://github.com/billmal071/chowdeck-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/billmal071/chowdeck-cli/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-F7B500)](LICENSE)

Let your AI agent order from [Chowdeck](https://chowdeck.com): food, groceries and pharmacy items. It finds a vendor, builds the cart and shows you the price, and nothing is paid for until you say yes.

See [the website](https://chowdeck.godofshinobi.dev) for a quick look. You get a `chowdeck` command that works in any terminal, and a skill that teaches agents how to use it. It runs on Chowdeck's official MCP server. This is an independent project, not made by Chowdeck.

> **Status: early.** Sign-in, addresses, search, menus, options, carts and payment work on the real Chowdeck: all you need to pay is money in your Chowdeck wallet or a saved card. Some other things, such as watching an order with `track` and vouchers, have only been tried against a local stand-in server. Check every quote before you confirm. Want to help test it safely? See [the website](https://chowdeck.godofshinobi.dev/#test).

## Install

You need [Node.js](https://nodejs.org) 24 or newer.

```bash
git clone https://github.com/billmal071/chowdeck-cli
cd chowdeck-cli
npm install
npm install -g .
```

That puts `chowdeck` on your PATH. Keep the folder, because the command runs from it. To update, run `git pull && npm install` there.

## Set up once

```bash
chowdeck login                    # opens Chowdeck's sign-in page in your browser (--no-browser only prints the address)
chowdeck address list             # your saved delivery addresses
chowdeck address use ADDRESS_ID
chowdeck config --max-spend 10000 # the most any one order can cost, in naira
```

You stay signed in for up to 30 days.

## Use it with an agent

```bash
chowdeck skill install            # Claude Code, all projects
```

Then just ask:

> Find me jollof rice nearby, under ₦6,000, and show me the total before ordering.

| Agent | How to add the skill |
|---|---|
| Claude Code, all projects | `chowdeck skill install` |
| Claude Code, one project | `chowdeck skill install --project` |
| Other agents that support skills | `npx skills add billmal071/chowdeck-cli`, or `chowdeck skill install --dir PATH` |
| Anything else with a shell | `chowdeck skill` prints the instructions to paste in |

The agent needs to run shell commands on the computer where you signed in. You sign in yourself; the agent never needs your phone number or OTP.

**Building your own agent?** Every command takes `--json` and never prompts, except `login`, which waits for the browser. Results go to stdout, errors go to stderr, and a failure exits with a non-zero code. Amounts from Chowdeck are in minor units (100000 = ₦1,000).

## Use it yourself

```bash
chowdeck search "jollof rice"
chowdeck menu VENDOR_ID
chowdeck item VENDOR_ID ITEM_ID       # sizes, sides and extras, with their IDs
chowdeck cart add VENDOR_ID ITEM_ID 2 --modifier GROUP_ID:OPTION_ID
chowdeck quote                        # the real price; pays nothing
chowdeck order                        # review it
chowdeck order --confirm              # place it and pay
chowdeck track ORDER_ID               # watch it as it moves
```

| Command | What it does |
|---|---|
| `login`, `logout`, `whoami` | Manage your sign-in. `logout` removes it from this computer; Chowdeck offers no way to end it early on its side |
| `address list \| use \| search \| add` | Choose or save a delivery address |
| `search`, `menu`, `item` | Find vendors (`--type`), products (`--products`) and item options |
| `cart add \| show \| remove \| clear \| note` | Build the cart, one vendor at a time |
| `pay options \| use wallet \| use card` | Choose how to pay (wallet by default) |
| `quote`, `order` | Price the order, then review or confirm it |
| `status`, `timeline`, `history` | Look at an order once, or at this computer's record of orders |
| `track ORDER_ID` | Watch an order: prints it each time it changes, for 90 minutes unless you stop it with Ctrl-C (`--interval SECONDS`, `--for MINUTES`). It doesn't stop by itself when the order arrives, and gives up early if Chowdeck refuses or stops answering |
| `remind set \| list \| off \| test` | A notification at a set time, unless you ordered here that day. See [Reminders to eat](#reminders-to-eat) |
| `vouchers list \| balances \| claim` | Use vouchers |
| `config --max-spend` | Set your spending limit per order |
| `skill`, `skill install` | Print or install the agent skill |

`chowdeck --help` has every option. Orders can't be cancelled from here, because Chowdeck's server has no way to do it; use the Chowdeck app or support. `chowdeck cancel ORDER_ID` cancels nothing: it says so, shows the order's status, and fails.

## Reminders to eat

```bash
chowdeck remind set 13:00 --days weekdays   # also: weekends, daily, or mon,wed,fri
chowdeck remind test                        # show the notification now, to see that it works
chowdeck remind list
```

Around each time you set, your computer shows a notification, unless you already ordered that day with chowdeck on this computer. It doesn't know about orders made in the Chowdeck app or anywhere else. It never orders anything. Your agent can set it up if you ask: "remind me to eat at 1pm on weekdays".

- **Timing:** the check runs every five minutes while this computer is on and you are logged in. If it was asleep at the time, the reminder shows when it wakes, up to two hours late.
- **Turning it off:** `chowdeck remind off 13:00` removes one reminder, and `chowdeck remind off` removes them all.
- **Where it works:** Linux (needs systemd and `notify-send`) and macOS. On macOS it has passed the tests but hasn't been tried on a real Mac yet.
- **After moving things:** run `remind set` again after moving the chowdeck-cli folder or changing your Node version.

## Safety

- **Nothing is paid without `order --confirm`**, and only for the exact quote you last saw. If the cart, address or payment method changes, or the quote expires, you need a new one.
- **Spending limit:** orders over your limit (₦15,000 unless you change it) are refused, and so is any quote whose total can't be read with certainty.
- **No double orders:** if Chowdeck doesn't answer a confirmation, or answers without saying it succeeded, it is never retried. New orders are blocked until you have looked in the Chowdeck app to see what happened and run `chowdeck cart clear`. `chowdeck history` lists only what this computer recorded.
- **Your sign-in goes only to Chowdeck:** it is never sent to another server, and names and messages from Chowdeck are shown as plain text.
- **Your sign-in is encrypted**, with its key in your system's keychain where there is one. [How it's stored](docs/INSTALL.md#how-your-sign-in-is-stored).
- **Wallet payments need the money there first:** Chowdeck won't give a quote until your wallet covers the order.
- **Know the limits:** asking you first is an instruction in the skill, and an agent with full shell access could ignore it. Keep your agent's permission prompts on for `chowdeck order`, and set a low spending limit.

## More

- [Install details, storage and uninstalling](docs/INSTALL.md)
- [How it works, and all settings](docs/ARCHITECTURE.md)
- [Project status and decisions](docs/CONTEXT.md)
- [The agent skill](skills/chowdeck/SKILL.md)

Want to help? See [CONTRIBUTING.md](CONTRIBUTING.md). AI agents working on the code should read [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
