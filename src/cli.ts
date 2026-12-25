#!/usr/bin/env node
// chowdeck: order food on Chowdeck from the terminal, through Chowdeck's MCP server.
// Every command prints JSON with --json. Nothing is paid for without `order --confirm`.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { addLine, cartHash, cartMismatch, checkLine, estimate, MAX_QTY, parseModifier, quantityOf, updateItems, wireItems } from "./cart.js";
import { resolveEnv } from "./env.js";
import { available, clean, cleanLines, expiryMs, get, groupOptions, groupRule, idArg, list, modifierGroups, name, packaging, pick, price, quoteTotal, safeJson, text } from "./fields.js";
import { ChowdeckError, isTransient, McpClient } from "./mcp.js";
import { formatMoney, knownCurrency, toMinor } from "./money.js";
import { accessToken, login, type Tokens } from "./oauth.js";
import { checkEnvironment, dayNames, dueNow, firedAfterSet, localDay, needNotifier, needScheduler, needTools, orderedOn, parseDays, parseTime } from "./remind.js";
import { installSkill, skillText } from "./skill.js";
import { root, Store, type Cart, type PendingCheckout, type Settings } from "./store.js";

/** What a reminder says. Fixed words: nothing from Chowdeck or the order log is put in a notification. */
const REMINDER = { title: "Time to eat", body: 'You have not ordered today. Find something with: chowdeck search "jollof"' };

/** How `track` watches when not told otherwise: seconds between looks, and minutes in all. */
const TRACK = { every: 30, minutes: 90 };

const usage = `chowdeck - order food on Chowdeck from the terminal

Account
  chowdeck login [--no-browser] | logout | whoami
  chowdeck config [--max-spend AMOUNT]

For AI agents
  chowdeck skill                                  print the agent skill (instructions for driving this CLI)
  chowdeck skill install [--project | --dir PATH] add it to Claude Code, this project, or another skills folder

Delivery address (required before searching)
  chowdeck address list | use ADDRESS_ID
  chowdeck address search "QUERY"
  chowdeck address add PLACE_ID --name LABEL [--house-number N] [--floor F] [--direction TEXT] [--tag T] [--confirm]

Browse
  chowdeck search "QUERY" [--type restaurant|supermarket|pharmacy|local-market|herbal|chowstore] [--products]
  chowdeck menu VENDOR_ID [--category ID] [--page N]
  chowdeck item VENDOR_ID ITEM_ID                 show an item's option groups and modifier IDs

Cart and checkout
  chowdeck cart add VENDOR_ID ITEM_ID [QTY] [--modifier GROUP_ID:OPTION_ID[:QTY]]... [--pack REF]
  chowdeck cart show | remove LINE | clear | note [--vendor TEXT] [--delivery TEXT]
  chowdeck pay options [--amount AMOUNT] | use wallet | use card PAYMENT_METHOD_ID [--split-wallet]
  chowdeck quote [--tip AMOUNT] [--promo CODE]...  syncs the cart and prepares a checkout (pays nothing)
  chowdeck order [--confirm]                       dry run, or place and pay for the quoted order
  chowdeck status ORDER_ID | timeline ORDER_ID | history
  chowdeck track ORDER_ID [--interval SECONDS] [--for MINUTES]   watch an order (default: look every ${TRACK.every} s, for ${TRACK.minutes} min)
  chowdeck cancel ORDER_ID                         explains where to cancel: Chowdeck offers apps no way to do it

Reminders (a notification on this computer; nothing is ever ordered for you)
  chowdeck remind set TIME [--days daily|weekdays|weekends|mon-fri|mon,wed,fri]   remind at TIME (24-hour, as in 13:00) unless you ordered that day
  chowdeck remind [list] | off [TIME] | test       show them, remove one or all, or show a notification now

Vouchers
  chowdeck vouchers [list] | balances | claim CODE [--answer TEXT]

Other
  chowdeck tools                                   list the MCP tools this sign-in can use

Options: --json for machine-readable output, --sandbox (or CHOWDECK_ENV=sandbox) for the test environment.
Amounts given on the command line (--max-spend, --tip, --amount) are in major units, e.g. naira.`;

// What each command takes. An option or argument given to a command that does not use it is
// refused: `order --confirm --max-spend 1` must never place an order with the limit ignored.
const ANYWHERE = ["json", "sandbox", "help"];
const GROUPS = ["skill", "address", "cart", "pay", "vouchers", "remind"];
const TAKES: Record<string, { opts?: string[]; args: number }> = {
  login: { opts: ["no-browser"], args: 0 },
  logout: { args: 0 },
  whoami: { args: 0 },
  tools: { args: 0 },
  history: { args: 0 },
  config: { opts: ["max-spend"], args: 0 },
  skill: { args: 0 },
  "skill install": { opts: ["project", "dir"], args: 0 },
  address: { args: 0 },
  "address list": { args: 0 },
  "address use": { args: 1 },
  "address search": { args: 1 },
  "address add": { opts: ["name", "house-number", "floor", "direction", "tag", "confirm"], args: 1 },
  search: { opts: ["type", "products"], args: 1 },
  menu: { opts: ["category", "page"], args: 1 },
  item: { args: 2 },
  cart: { args: 0 },
  "cart show": { args: 0 },
  "cart add": { opts: ["modifier", "pack"], args: 3 },
  "cart remove": { args: 1 },
  "cart clear": { args: 0 },
  "cart note": { opts: ["vendor", "delivery"], args: 0 },
  "pay options": { opts: ["amount"], args: 0 },
  "pay use": { opts: ["split-wallet"], args: 2 },
  quote: { opts: ["tip", "promo"], args: 0 },
  order: { opts: ["confirm"], args: 0 },
  status: { args: 1 },
  timeline: { args: 1 },
  track: { opts: ["interval", "for"], args: 1 },
  cancel: { args: 1 },
  remind: { args: 0 },
  "remind list": { args: 0 },
  "remind set": { opts: ["days"], args: 1 },
  "remind off": { args: 1 },
  "remind test": { args: 0 },
  "remind tick": { args: 0 },
  vouchers: { args: 0 },
  "vouchers list": { args: 0 },
  "vouchers balances": { args: 0 },
  "vouchers claim": { opts: ["answer"], args: 1 },
};

/** True while a process with this number exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function checkTakes(cmd: string, pos: string[], given: string[]): void {
  const two = `${cmd} ${pos[0] ?? ""}`;
  if (GROUPS.includes(cmd) && pos[0] && !(two in TAKES)) return; // an unknown subcommand gets the usage line
  const key = two in TAKES ? two : cmd in TAKES ? cmd : null;
  if (!key) return;
  const takes = TAKES[key]!;
  const stray = given.find((o) => !ANYWHERE.includes(o) && !(takes.opts ?? []).includes(o));
  if (stray) throw new Error(`--${stray} is not an option of \`chowdeck ${key}\`; nothing was done`);
  const rest = pos.slice(key === two ? 1 : 0);
  if (rest.length > takes.args) throw new Error(`\`chowdeck ${key}\` takes no more arguments: "${rest[takes.args]}" (put a phrase in quotes); nothing was done`);
}

async function main(argv: string[]): Promise<void> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      "no-browser": { type: "boolean" },
      sandbox: { type: "boolean" },
      confirm: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      "max-spend": { type: "string" },
      modifier: { type: "string", multiple: true },
      pack: { type: "string" },
      type: { type: "string" },
      products: { type: "boolean" },
      category: { type: "string" },
      page: { type: "string" },
      name: { type: "string" },
      "house-number": { type: "string" },
      floor: { type: "string" },
      direction: { type: "string" },
      tag: { type: "string" },
      tip: { type: "string" },
      promo: { type: "string", multiple: true },
      amount: { type: "string" },
      "split-wallet": { type: "boolean" },
      answer: { type: "string" },
      vendor: { type: "string" },
      delivery: { type: "string" },
      project: { type: "boolean" },
      dir: { type: "string" },
      interval: { type: "string" },
      days: { type: "string" },
      for: { type: "string" },
    },
  });
  const [cmd, ...pos] = positionals;
  if (!cmd || cmd === "help" || v.help) return void console.log(usage);
  checkTakes(cmd, pos, Object.keys(v));

  if (cmd === "skill") {
    if (!pos[0]) return void console.log(await skillText());
    if (pos[0] !== "install" || (v.project && v.dir)) throw new Error("usage: chowdeck skill [install [--project | --dir PATH]]");
    const file = await installSkill({ project: v.project, dir: v.dir });
    return void console.log(v.json ? JSON.stringify({ installed: file }) : `installed the chowdeck skill: ${file}\nRun this again after updating chowdeck-cli.`);
  }

  const env = resolveEnv(!!v.sandbox);
  const store = new Store(env.name);
  const timeoutMs = Number(process.env.CHOWDECK_TIMEOUT_MS) || 30_000;
  const api = new McpClient(env.mcpUrl, (rejected) => accessToken(store, env.mcpUrl, rejected), timeoutMs);
  const out = (data: unknown, human: string) => console.log(v.json ? safeJson(data) : cleanLines(human));

  const settings = await store.settings();
  const needAddress = () => {
    if (settings.address_id === null) throw new Error("no delivery address; run `chowdeck address list` and `chowdeck address use ADDRESS_ID`");
    return settings.address_id;
  };
  // `chowdeck history` is this computer's own record. After a confirmation with no clear answer
  // it cannot say whether Chowdeck placed the order, so the advice is the app, never the history.
  const unknownOutcome = () =>
    new Error("the last order confirmation has an unknown outcome. Look in the Chowdeck app (or ask Chowdeck support) to see whether the order was placed before doing anything else, then run `chowdeck cart clear`.");
  /** Drops a prepared quote. An unresolved confirmation must not be dropped this way. Call it holding the lock. */
  const dropQuote = async () => {
    await assertResolved();
    await store.clearCheckout();
  };
  /** Drops a prepared quote after a change. */
  const invalidateQuote = () => store.lockCheckout(dropQuote);
  /** Changes the settings as they are now, not as they were when this command started. */
  const updateSettings = (change: (s: Settings) => void) =>
    store.lockCheckout(async () => {
      const fresh = await store.settings();
      change(fresh);
      await store.saveSettings(fresh);
      Object.assign(settings, fresh);
    });
  const paying = (p: Settings["payment"]) => `${p.method}${p.payment_method_id ? ` ${p.payment_method_id}` : ""}${p.split_payment_with_wallet ? " + wallet" : ""}`;
  const capMinor = (currency: string) => {
    const n: unknown = settings.max_spend;
    if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) throw new Error("the spend limit in your settings is not a positive number, so nothing can be checked against it; set it with `chowdeck config --max-spend AMOUNT`");
    return toMinor(n, currency);
  };
  const confirming = () =>
    new Error("another chowdeck command is already confirming this order, or one was interrupted before it finished. Do NOT order again. Wait for it, then check the Chowdeck app before doing anything else; if no order is there, run `chowdeck cart clear`.");
  const assertResolved = async () => {
    const c = await store.checkout();
    if (c?.state === "confirming") throw confirming();
    if (c?.state === "unknown") throw unknownOutcome();
  };
  const amountArg = (flag: string, raw: string | undefined, currency = "NGN") => {
    const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} must be a non-negative amount`);
    return toMinor(n, currency);
  };

  switch (cmd) {
    case "login": {
      const t = await login(env, store, v["no-browser"] ? { open: null } : {});
      return out({ environment: env.name, scope: t.scope }, `signed in to Chowdeck (${env.name})${t.scope ? `\nscopes: ${t.scope}` : ""}`);
    }

    case "logout": {
      const had = await store.session.locked(async () => {
        const saved = (await store.session.load<Tokens>().catch(() => "damaged")) !== null;
        await store.session.clear();
        return saved;
      });
      // Chowdeck's sign-in server names no revocation endpoint, so the tokens can only be forgotten here.
      return out(
        { environment: env.name, signed_in: false, revoked: false },
        `signed out of Chowdeck (${env.name}) on this computer${had ? "\nChowdeck gives apps no way to end a sign-in early: the removed sign-in is gone from this computer, and expires at Chowdeck on its own (within 30 days of signing in)." : ""}`,
      );
    }

    case "whoami": {
      const t = await store.session.load<Tokens>();
      const info = t
        ? {
            environment: env.name,
            signed_in: true,
            scope: t.scope ?? null,
            access_expires: new Date(t.expires_at).toISOString(),
            session_ends_by: new Date(t.issued_at + 30 * 86_400_000).toISOString(),
            storage: await store.session.describe(),
          }
        : { environment: env.name, signed_in: false };
      return out(info, t ? `signed in (${env.name}); session ends by ${info.session_ends_by}\nstored: ${info.storage}${t.scope ? `\nscopes: ${t.scope}` : ""}` : `not signed in (${env.name}); run \`chowdeck login\``);
    }

    case "config": {
      if (v["max-spend"] !== undefined) {
        const n = Number(v["max-spend"]);
        if (!Number.isFinite(n) || n <= 0) throw new Error("--max-spend must be a positive amount");
        await updateSettings((s) => void (s.max_spend = n));
      }
      return out(
        { environment: env.name, ...settings },
        [
          `environment: ${env.name}`,
          `delivery address: ${settings.address_id === null ? "not set" : `${settings.address_label} (${settings.address_id})`}`,
          `payment: ${settings.payment.method}${settings.payment.payment_method_id ? ` ${settings.payment.payment_method_id}` : ""}${settings.payment.split_payment_with_wallet ? " + wallet" : ""}`,
          `max spend per order: ${settings.max_spend} (major units of the quote's currency)`,
        ].join("\n"),
      );
    }

    case "tools": {
      const tools = await api.listTools();
      return out(tools, tools.map((t) => `${text(t.name)}${t.description ? `  ${text(String(t.description).split("\n")[0])}` : ""}`).join("\n"));
    }

    case "address":
      return addressCommand();

    case "search": {
      if (!pos[0]) throw new Error('usage: chowdeck search "QUERY"');
      const args: Record<string, unknown> = { query: pos[0], address_id: needAddress() };
      if (v.type) args.vendor_type = v.type;
      const p = await api.call(v.products ? "search_products" : "search_vendors", args);
      const vendors = list(p);
      const lines = vendors.map((vd) => {
        const products = list(vd, "products");
        const head = `${text(pick(vd, "id"))}  ${name(vd)}${pick(vd, "vendor_type") ? ` (${text(pick(vd, "vendor_type"))})` : ""}${openLabel(vd)}${vendorFacts(vd)}`;
        return [head, ...products.slice(0, 5).map((pr) => `    ${text(pick(pr, "id"))}  ${name(pr)}${money(pr)}`)].join("\n");
      });
      return out(p, lines.length ? lines.join("\n") : "no results");
    }

    case "menu": {
      if (!pos[0]) throw new Error("usage: chowdeck menu VENDOR_ID");
      const args: Record<string, unknown> = { vendor_id: idArg(pos[0]), per_page: 50 };
      if (v.category) args.menu_category_id = idArg(v.category);
      if (v.page !== undefined) {
        if (!/^[1-9]\d*$/.test(v.page)) throw new Error("--page must be a whole number, 1 or more");
        args.page = Number(v.page);
      }
      const p = await api.call("get_vendor_catalog", args);
      const items = list(p);
      const lines = items.map((it) => `  ${text(pick(it, "id"))}  ${name(it)}${money(it)}${modifierGroups(it).length ? "  [options]" : ""}${available(it) ? "" : "  [sold out]"}`);
      const more = pick(p, "meta.has_more", "meta.next_page") ? "\n(more items: use --page)" : "";
      return out(p, (lines.length ? lines.join("\n") : "no in-stock items") + more);
    }

    case "item": {
      if (!pos[0] || !pos[1]) throw new Error("usage: chowdeck item VENDOR_ID ITEM_ID");
      const it = await findItem(pos[0], pos[1]);
      const groups = modifierGroups(it);
      const lines = [`${text(pick(it, "id"))}  ${name(it)}${money(it)}`];
      if (!groups.length) lines.push("no option groups: add it as it is");
      const pack = packaging(it);
      if (pack) lines.push(`the vendor may add ${pack.name}: ${formatMoney(pack.minor, text(pick(it, "currency")) || "NGN")}`);
      for (const g of groups) {
        const { min, max } = groupRule(g);
        const rule = min ? `required, choose ${min === max ? min : max ? `${min} to ${max}` : `at least ${min}`}` : `optional${max ? `, up to ${max}` : ""}`;
        lines.push(`group ${text(pick(g, "id"))}: ${name(g)} (${rule})`);
        for (const o of groupOptions(g)) {
          lines.push(`    --modifier ${text(pick(g, "id"))}:${text(pick(o, "id"))}   ${name(o)}${money(o, "+")}${available(o) ? "" : "  [sold out]"}`);
        }
      }
      return out(it, lines.join("\n"));
    }

    case "cart":
      return cartCommand();

    case "pay":
      return payCommand();

    case "quote":
      return quoteCommand();

    case "order":
      return orderCommand();

    case "status": {
      if (!pos[0]) throw new Error("usage: chowdeck status ORDER_ID");
      const order = await api.call("get_order_status", { order_id: idArg(pos[0]) });
      const payment = await api.call("get_checkout_status", { order_id: idArg(pos[0]) }).catch((e: Error) => ({ error: e.message }));
      const d = pick(order, "data") ?? order;
      const currency = text(pick(d, "currency")) || "NGN";
      const total = pick(d, "total", "amount", "total_amount");
      const lines = [
        `order ${pos[0]}: ${statusOf(order, "unknown status")}`,
        typeof total === "number" ? `total: ${formatMoney(total, currency)}` : "",
        pick(d, "delivery_pin", "pin") ? `delivery PIN: ${text(pick(d, "delivery_pin", "pin"))}` : "",
        `payment: ${text(pick(payment, "data.payment_status", "payment_status", "error")) || "unknown"}`,
      ].filter(Boolean);
      return out({ order, payment }, lines.join("\n"));
    }

    case "timeline": {
      if (!pos[0]) throw new Error("usage: chowdeck timeline ORDER_ID");
      const p = await api.call("get_order_timeline", { order_id: idArg(pos[0]) });
      const lines = stepsOf(p).map(stepLine);
      return out(p, lines.length ? lines.join("\n") : JSON.stringify(p, null, 2));
    }

    case "track": {
      if (!pos[0]) throw new Error("usage: chowdeck track ORDER_ID [--interval SECONDS] [--for MINUTES]");
      // Limits on both: a wait too long for a timer becomes no wait at all, and the server would be flooded.
      const every = v.interval === undefined ? TRACK.every : Number(v.interval || NaN);
      if (!(every >= 5 && every <= 3600)) throw new Error("--interval must be from 5 to 3600 seconds");
      const minutes = v.for === undefined ? TRACK.minutes : Number(v.for || NaN);
      if (!(minutes > 0 && minutes <= 1440)) throw new Error("--for must be more than 0 and at most 1440 minutes");
      const again = `Run \`chowdeck track ${clean(pos[0])}${v.sandbox ? " --sandbox" : ""}\` to go on.`;
      const until = Date.now() + minutes * 60_000;
      let shown = "";
      let status = ""; // empty until a look has worked
      let failures = 0;
      let lastFailure = "";
      // Only reads, and no judgement of its own: nobody has yet seen what Chowdeck's timeline looks
      // like when an order is over, so this watches for the time given and reports what it is told.
      for (;;) {
        try {
          const order = await api.call("get_order_status", { order_id: idArg(pos[0]) });
          // The status alone is worth showing, so a timeline that can't be read is not a failed look.
          const timeline = await api.call("get_order_timeline", { order_id: idArg(pos[0]) }).catch((e: Error) => ({ error: e.message }));
          failures = 0;
          status = statusOf(order);
          const steps = stepsOf(timeline);
          const unread = text(get(timeline, "error"));
          const none = unread ? `  (timeline not read: ${unread})` : "  (no steps found in Chowdeck's reply)";
          // With --json every change in the replies counts, since this CLI may not know every field.
          const view = v.json ? safeJson({ order, timeline }, 0) : [`order ${clean(pos[0])}: ${status}`, ...(steps.length ? steps.map(stepLine) : [none])].join("\n");
          if (view !== shown) {
            shown = view;
            const at = new Date();
            console.log(v.json ? safeJson({ at: at.toISOString(), order, timeline }, 0) : cleanLines(`${at.toTimeString().slice(0, 5)}  ${view}\n`));
          }
        } catch (e) {
          // An answer that never came may come at the next look; a refusal (not found, signed out, rate limited) will not.
          failures += 1;
          lastFailure = (e as Error).message;
          const stop = (why: string) => new ChowdeckError(`${lastFailure}. ${why}; the order itself is not affected. ${again}`, "get_order_status", (e as ChowdeckError).payload);
          if (!isTransient(e)) throw stop("Stopped watching");
          if (failures === 3) throw stop("Stopped watching after 3 failures in a row");
          console.error(`warning: could not read the order (${clean(lastFailure)}); will look again`);
        }
        const wait = Math.min(every * 1000, until - Date.now());
        if (wait <= 0) {
          if (!status) throw new Error(`could not read the order in ${minutes} minutes (${lastFailure}). The order itself is not affected. ${again}`);
          if (v.json) return void console.log(safeJson({ stopped: "time_limit", status, failed_looks: failures, watched_minutes: minutes }, 0));
          return void console.log(`Stopped watching after ${minutes} minutes. Last status: ${status}${failures ? " (the last look failed)" : ""}. ${again}`);
        }
        await new Promise((r) => setTimeout(r, wait));
      }
    }

    case "cancel": {
      if (!pos[0]) throw new Error("usage: chowdeck cancel ORDER_ID");
      const status = await api.call("get_order_status", { order_id: idArg(pos[0]) }).then(
        (order) => statusOf(order),
        (e: Error) => `not known (${e.message})`,
      );
      // Chowdeck's MCP server has no cancellation tool. This is always an error, whatever the
      // status and even if it could not be read, so that nothing takes the order for cancelled.
      throw new Error(`chowdeck cancelled nothing: Chowdeck's server gives apps no way to cancel an order. Order ${clean(pos[0])}'s status: ${status}. To cancel it, use the Chowdeck app or ask Chowdeck support.`);
    }

    case "history": {
      const entries = await store.history();
      const damaged = entries.filter((e) => e.event === "damaged").length;
      const lines = entries.filter((e) => e.event !== "damaged").map(
        (e) =>
          `${text(e.at)}  ${text(e.event)}  ${e.order_id !== undefined && e.order_id !== null ? `order ${text(e.order_id)}  ` : ""}${typeof e.total_minor === "number" ? formatMoney(e.total_minor, text(e.currency) || "NGN") : ""}`,
      );
      if (damaged) lines.push(`(${damaged} damaged line${damaged === 1 ? "" : "s"} in the log could not be read)`);
      return out(entries, lines.length ? lines.join("\n") : "no orders yet");
    }

    case "remind":
      return remindCommand();

    case "vouchers": {
      const sub = pos[0] ?? "list";
      if (sub === "list") {
        const p = await api.call("discover_vouchers", { currency: "NGN" });
        const lines = list(p).map(
          (vc) => `  ${text(pick(vc, "code"))}  ${text(pick(vc, "display_name"))}  ${typeof get(vc, "value_per_redemption") === "number" ? formatMoney(get(vc, "value_per_redemption") as number, text(pick(vc, "currency")) || "NGN") : ""}${pick(vc, "expiry_time") ? `  expires ${text(pick(vc, "expiry_time"))}` : ""}${pick(vc, "security_question") ? "  (needs an answer)" : ""}`,
        );
        return out(p, lines.length ? lines.join("\n") : "no vouchers available");
      }
      if (sub === "balances") {
        const p = await api.call("get_voucher_balances", { currency: "NGN" });
        return out(p, list(p).map((b) => `  ${name(b) || text(pick(b, "code"))}  ${money(b)}`).join("\n") || "no voucher balances");
      }
      if (sub === "claim") {
        if (!pos[1]) throw new Error("usage: chowdeck vouchers claim CODE [--answer TEXT]");
        const args: Record<string, unknown> = { code: pos[1], currency: "NGN" };
        if (v.answer) args.security_answer = v.answer;
        const p = await api.call("claim_voucher", args);
        return out(p, `claimed voucher ${pos[1]}; it applies when you quote and order`);
      }
      throw new Error("usage: chowdeck vouchers [list] | balances | claim CODE");
    }

    default:
      throw new Error(`unknown command "${cmd}"\n\n${usage}`);
  }

  // ---- helpers that need the command context ----

  /** An order's status in Chowdeck's own word. */
  function statusOf(order: unknown, missing = "unknown"): string {
    // Outside `data`, "status" is the reply's own word ("success"), not the order's.
    const data = get(order, "data");
    return text(data && typeof data === "object" ? pick(data, "status", "order_status") : get(order, "order_status")) || missing;
  }

  function stepsOf(timeline: unknown): Record<string, unknown>[] {
    return list(timeline, "data", "data.timeline", "data.milestones");
  }

  /** When a step happened; empty for one still to come. */
  function stepTime(step: unknown): string {
    return text(pick(step, "time", "timestamp", "at"));
  }

  function stepLine(step: unknown): string {
    const eta = pick(step, "eta", "eta_minutes");
    const toGo = !stepTime(step) && typeof eta === "number" ? ` (about ${eta} min)` : "";
    return `  ${stepTime(step) || "(upcoming)"}  ${name(step) || text(pick(step, "status", "milestone"))}${toGo}`;
  }

  function money(o: unknown, sign = ""): string {
    const p = price(o);
    if (p === undefined) return "";
    return `  ${sign}${formatMoney(p, text(pick(o, "currency")) || "NGN")}`;
  }

  function openLabel(o: unknown): string {
    if (get(o, "is_temporarily_unavailable") === true) return "  unavailable";
    const open = get(o, "is_open");
    if (typeof open !== "boolean") return "";
    const when = text(get(o, "opening_time_text"));
    return open ? "  open" : `  closed${when ? ` (${when})` : ""}`;
  }

  function vendorFacts(o: unknown): string {
    const cur = text(get(o, "currency")) || "NGN";
    const n = (key: string) => (typeof get(o, key) === "number" ? (get(o, key) as number) : undefined);
    const [from, to, fee, least] = [n("minimum_delivery_time"), n("maximum_delivery_time"), n("delivery_price"), n("minimum_order_amount")];
    const facts = [
      from !== undefined && to !== undefined ? `${from}-${to} min` : "",
      fee !== undefined ? `delivery ${formatMoney(fee, cur)}` : "",
      least ? `minimum order ${formatMoney(least, cur)}` : "",
      text(get(o, "location")),
    ].filter(Boolean);
    return facts.length ? `\n    ${facts.join(", ")}` : "";
  }

  async function findItem(vendor: string, itemId: string): Promise<Record<string, unknown>> {
    for (let page = 1; page <= 40; page++) {
      const p = await api.call("get_vendor_catalog", { vendor_id: idArg(vendor), page, per_page: 50 });
      const items = list(p);
      const hit = items.find((it) => text(pick(it, "id")) === itemId);
      if (hit) return hit;
      // A short page ends the menu only when Chowdeck does not say there is more.
      const more = pick(p, "meta.has_more");
      if (!items.length || more === false || (more !== true && items.length < 50)) break;
    }
    throw new Error(`item ${itemId} is not in vendor ${vendor}'s in-stock catalog`);
  }

  async function addressCommand(): Promise<void> {
    const sub = pos[0];
    if (sub === "list" || !sub) {
      const p = await api.call("get_saved_addresses");
      const lines = list(p, "data", "data.addresses").map((a) => {
        const id = text(pick(a, "id"));
        const current = settings.address_id !== null && String(settings.address_id) === id ? "  (current)" : "";
        return `  ${id}  ${name(a)}  ${[pick(a, "city"), pick(a, "state")].filter(Boolean).map(text).join(", ")}${current}`;
      });
      return out(p, lines.length ? lines.join("\n") : "no saved addresses; add one with `chowdeck address search`");
    }
    if (sub === "use") {
      if (!pos[1]) throw new Error("usage: chowdeck address use ADDRESS_ID");
      const p = await api.call("get_saved_addresses");
      const hit = list(p, "data", "data.addresses").find((a) => text(pick(a, "id")) === pos[1]);
      if (!hit) throw new Error(`address ${pos[1]} is not one of your saved addresses`);
      await invalidateQuote();
      await updateSettings((s) => {
        s.address_id = idArg(pos[1]!);
        s.address_label = name(hit);
      });
      return out({ address_id: settings.address_id, label: settings.address_label }, `delivering to ${settings.address_label} (${pos[1]})`);
    }
    if (sub === "search") {
      if (!pos[1]) throw new Error('usage: chowdeck address search "QUERY"');
      const p = await api.call("search_addresses", { query: pos[1] });
      const lines = list(p, "data", "data.suggestions", "data.predictions").map((s) => `  ${text(pick(s, "place_id"))}  ${text(pick(s, "description")) || name(s)}`);
      return out(p, lines.length ? `${lines.join("\n")}\nsave one with: chowdeck address add PLACE_ID --name LABEL` : "no matches");
    }
    if (sub === "add") {
      if (!pos[1] || !v.name) throw new Error("usage: chowdeck address add PLACE_ID --name LABEL [--confirm]");
      const resolved = await api.call("resolve_address", { place_id: pos[1] });
      const d = pick(resolved, "data") ?? resolved;
      const fields: Record<string, unknown> = {
        street: pick(d, "street", "street_name", "route", "address", "formatted_address"),
        city: pick(d, "city", "locality"),
        state: pick(d, "state", "region"),
        country: pick(d, "country"),
        latitude: pick(d, "latitude", "lat", "coordinates.latitude", "location.lat"),
        longitude: pick(d, "longitude", "lng", "lon", "coordinates.longitude", "location.lng"),
      };
      const missing = Object.entries(fields).filter(([, x]) => x === undefined).map(([k]) => k);
      if (missing.length) throw new ChowdeckError(`could not read ${missing.join(", ")} from Chowdeck's resolved address; rerun with --json to inspect it`, undefined, resolved);
      const args: Record<string, unknown> = { ...fields, pretty_name: v.name, confirmed: true };
      if (v["house-number"]) args.house_number = v["house-number"];
      if (v.floor) args.floor = v.floor;
      if (v.direction) args.direction = v.direction;
      if (v.tag) args.tag = v.tag;
      const summary = `${v.name}: ${text(fields.street)}, ${text(fields.city)}, ${text(fields.state)}, ${text(fields.country)}`;
      if (!v.confirm) return out({ dry_run: true, would_save: args }, `DRY RUN: would save address ${summary}\nRe-run with --confirm to save it.`);
      await assertResolved();
      const p = await api.call("save_address", args);
      const id = pick(p, "data.id", "data.address.id", "id");
      if (id !== undefined) {
        await invalidateQuote();
        await updateSettings((s) => {
          s.address_id = id as string | number;
          s.address_label = String(v.name);
        });
      }
      return out(p, `saved address ${summary}${id !== undefined ? ` (${text(id)}), now the delivery address` : ""}`);
    }
    throw new Error("usage: chowdeck address list | use ID | search QUERY | add PLACE_ID --name LABEL");
  }

  async function remindCommand(): Promise<void> {
    // A reminder is to eat, and leads to a real order.
    if (env.name !== "production") throw new Error("reminders are for real orders; run `chowdeck remind` without --sandbox");
    const usageLine = "usage: chowdeck remind set TIME [--days DAYS] | list | off [TIME] | test";
    const scheduler = () => needScheduler(process.platform, homedir(), process.env);
    const sub = pos[0] ?? "list";
    switch (sub) {
      case "list": {
        const r = await store.reminders();
        const lines = r.reminders.map((x) => `  ${x.time}  ${dayNames(x.days)}`);
        if (lines.length) {
          // The list is shown whatever this finds: a schedule that can't be looked at is a warning, not a failure.
          const warning = await Promise.resolve()
            .then(() => scheduler().installed())
            .then(
              (there) => (there ? "" : "the schedule that runs these reminders is not installed on this computer, so none will be shown; run `chowdeck remind set TIME` again"),
              (e: Error) => `could not check whether the schedule that runs these reminders is installed (${e.message})`,
            );
          if (warning) console.error(`warning: ${warning}`);
        }
        return out(r.reminders, lines.length ? lines.join("\n") : "no reminders; add one with `chowdeck remind set 13:00 --days weekdays`");
      }
      case "set": {
        if (!pos[1]) throw new Error(usageLine);
        const reminder = { time: parseTime(pos[1]), days: parseDays(v.days) };
        await store.reminders(); // a damaged file is reported before anything is installed
        // The check that the system will run: this very program, by its full path, every five minutes,
        // told where this command keeps its data.
        await needTools(process.platform, homedir(), process.env).scheduler.install([realpathSync(process.execPath), fileURLToPath(import.meta.url), "remind", "tick"], checkEnvironment(root, process.env));
        await store.lockCheckout(async () => {
          const r = await store.reminders();
          const reminders = [...r.reminders.filter((x) => x.time !== reminder.time), reminder].sort((a, b) => a.time.localeCompare(b.time));
          await store.saveReminders({ reminders, fired: firedAfterSet(r.fired, reminder.time, new Date()) });
        });
        return out(
          reminder,
          `reminding at ${reminder.time} (${dayNames(reminder.days)}), unless you have ordered that day. It only shows a notification, and only while this computer is on.\nThe first one is the next time ${reminder.time} comes round. See one now with \`chowdeck remind test\`.\nIf you move chowdeck or change your Node version, run this again.`,
        );
      }
      case "off": {
        if (pos[1] === undefined) {
          // All of them. The file is not read, so this also clears up after one that was damaged.
          await store.lockCheckout(() => store.saveReminders({ reminders: [], fired: {} }));
          await scheduler().remove();
          return out([], "reminders are off");
        }
        const time = parseTime(pos[1]);
        const left = await store.lockCheckout(async () => {
          const r = await store.reminders();
          const reminders = r.reminders.filter((x) => x.time !== time);
          await store.saveReminders({ reminders, fired: r.fired });
          return reminders;
        });
        if (!left.length) await scheduler().remove();
        return out(left, left.length ? `removed; still reminding at ${left.map((x) => x.time).join(", ")}` : "reminders are off");
      }
      case "test":
        await needNotifier().notify(REMINDER.title, "This is a test: chowdeck reminders work on this computer.");
        return out({ notified: true }, "a notification was shown");
      case "tick": {
        // Run by the system every five minutes. It reads this computer's own files and calls nobody.
        const now = new Date();
        const due = dueNow(await store.reminders(), now);
        if (!due) return out({ due: null }, "no reminder is due");
        const ordered = orderedOn(await store.history(), now);
        if (!ordered) await needNotifier().notify(REMINDER.title, REMINDER.body);
        // Marked only once the notification was shown, so that one that failed is tried at the next check.
        await store.lockCheckout(async () => {
          const fresh = await store.reminders();
          await store.saveReminders({ ...fresh, fired: { ...fresh.fired, [due.time]: localDay(now) } });
        });
        return out({ due: due.time, notified: !ordered }, ordered ? `${due.time}: you have ordered today, so no reminder` : `${due.time}: reminded`);
      }
      default:
        throw new Error(usageLine);
    }
  }

  async function cartCommand(): Promise<void> {
    let cart = await store.cart();
    const sub = pos[0];
    // The cart is read again inside the lock, so two commands at once each build on the other's change.
    const change = (fn: (c: Cart) => Cart) =>
      store.lockCheckout(async () => {
        const next = fn(await store.cart());
        await dropQuote();
        await store.saveCart(next);
        cart = next;
      });
    const cur = (c: Cart) => c.currency ?? "NGN";
    const show = (c: Cart) =>
      c.items.length
        ? [`vendor: ${text(c.vendor_id)}`, ...c.items.map((i, n) => `  ${n + 1}. ${i.quantity}x ${i.label ?? `item ${i.item_id}`}${i.modifiers?.length ? ` [${i.modifiers.map((m) => `${m.menu_group_id}:${m.id}${m.quantity > 1 ? `x${m.quantity}` : ""}`).join(", ")}]` : ""}${i.unit_minor !== undefined ? `  ${formatMoney(i.unit_minor * i.quantity, cur(c))}` : ""}`), ...(estimate(c) !== null ? [`about ${formatMoney(estimate(c)!, cur(c))} before packaging, delivery and fees; \`chowdeck quote\` gives the real total`] : [])].join("\n")
        : "the cart is empty";
    switch (sub) {
      case "add": {
        const [, vendor, itemId, qtyArg] = pos;
        if (!vendor || !itemId) throw new Error("usage: chowdeck cart add VENDOR_ID ITEM_ID [QTY] [--modifier GROUP_ID:OPTION_ID]...");
        const quantity = qtyArg === undefined ? 1 : Number(qtyArg);
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QTY) throw new Error(`QTY must be 1 to ${MAX_QTY}`);
        const modifiers = (v.modifier ?? []).map(parseModifier);
        const item = await findItem(vendor, itemId);
        const currency = text(pick(item, "currency")).toUpperCase();
        await change((c) => {
          const sameVendor = c.vendor_id !== null && String(c.vendor_id) === String(idArg(vendor));
          const unit = checkLine(item, quantity, modifiers, `chowdeck item ${vendor} ${itemId}`, sameVendor ? quantityOf(c, idArg(itemId)) : 0);
          const next = addLine(c, idArg(vendor), {
            item_id: idArg(itemId),
            quantity,
            ...(modifiers.length ? { modifiers } : {}),
            ...(v.pack ? { pack_reference: v.pack } : {}),
            label: name(item) || undefined,
            ...(unit !== undefined ? { unit_minor: unit } : {}),
          });
          return knownCurrency(currency) ? { ...next, currency } : next;
        });
        return out(cart, `added ${quantity}x ${name(item) || `item ${itemId}`}\n${show(cart)}`);
      }
      case "show":
      case undefined:
        return out(cart, show(cart));
      case "remove": {
        const n = Number(pos[1]);
        await change((c) => {
          if (!Number.isInteger(n) || n < 1 || n > c.items.length) throw new Error("usage: chowdeck cart remove LINE (see `chowdeck cart show`)");
          return { ...c, items: c.items.filter((_, i) => i !== n - 1) };
        });
        return out(cart, show(cart));
      }
      case "clear": {
        // The one command that may drop an unresolved confirmation: the user has checked what happened.
        const pending = await store.lockCheckout(async () => {
          const was = await store.checkout();
          // While the command that is confirming is still running, its answer is still coming.
          // After two minutes (or the time a request may take, if longer) the process number may belong to
          // something else, so it no longer counts. The time is counted from when the confirmation was sent.
          if (was?.state === "confirming" && was.confirming_pid && alive(was.confirming_pid) && Math.abs(Date.now() - Date.parse(was.confirming_at ?? "")) < Math.max(120_000, timeoutMs + 30_000)) {
            throw new Error("another chowdeck command is still confirming an order; wait for it to finish, then look at its result before clearing the cart");
          }
          const now = await store.cart();
          // Keep `synced` so the next quote for the same vendor zeroes the old lines on Chowdeck.
          cart = { vendor_id: null, items: [], synced: now.synced, synced_vendor_id: now.synced_vendor_id };
          await store.saveCart(cart);
          await store.clearCheckout();
          return was;
        });
        return out(cart, `cart cleared${pending && pending.state !== "prepared" ? ` (the previous checkout was ${pending.state}; the Chowdeck app shows whether that order was placed)` : ""}`);
      }
      case "note": {
        await change((c) => ({
          ...c,
          ...(v.vendor !== undefined ? { vendor_note: v.vendor.slice(0, 500) } : {}),
          ...(v.delivery !== undefined ? { delivery_note: v.delivery.slice(0, 500) } : {}),
        }));
        return out(cart, `notes saved\nvendor: ${cart.vendor_note ?? ""}\ndelivery: ${cart.delivery_note ?? ""}`);
      }
      default:
        throw new Error("usage: chowdeck cart add | show | remove LINE | clear | note");
    }
  }

  async function payCommand(): Promise<void> {
    const sub = pos[0];
    if (sub === "options") {
      // Only a quote that can still be ordered says what is about to be paid.
      const last = await store.checkout();
      const pending = last?.state === "prepared" ? last : null;
      const cart = await store.cart();
      const currency = pending?.currency ?? cart.currency ?? "NGN";
      const amount = v.amount !== undefined ? amountArg("--amount", v.amount, currency) : (pending?.total_minor ?? estimate(cart));
      if (amount === null) throw new Error("add something to the cart first, or pass --amount");
      const p = await api.call("get_payment_options", { currency, amount });
      const opts = list(p, "data", "data.options", "data.payment_options");
      const lines = opts.map((o) => `  ${text(pick(o, "method", "type", "payment_method"))}  ${text(pick(o, "id", "payment_method_id"))}  ${text(pick(o, "pretty_name", "label", "masked_label", "name"))}`);
      return out(p, lines.length ? `${lines.join("\n")}\nchoose with: chowdeck pay use wallet | chowdeck pay use card PAYMENT_METHOD_ID` : JSON.stringify(p, null, 2));
    }
    if (sub === "use") {
      let payment: Settings["payment"];
      if (pos[1] === "wallet" && !pos[2] && !v["split-wallet"]) payment = { method: "wallet" };
      else if (pos[1] === "card" && pos[2]) payment = { method: "card", payment_method_id: pos[2], ...(v["split-wallet"] ? { split_payment_with_wallet: true } : {}) };
      else throw new Error("usage: chowdeck pay use wallet | use card PAYMENT_METHOD_ID [--split-wallet]");
      await invalidateQuote();
      await updateSettings((s) => void (s.payment = payment));
      return out(settings.payment, `paying with ${settings.payment.method}${settings.payment.payment_method_id ? ` ${settings.payment.payment_method_id}` : ""}${settings.payment.split_payment_with_wallet ? " (wallet first)" : ""}`);
    }
    throw new Error("usage: chowdeck pay options | use wallet | use card PAYMENT_METHOD_ID");
  }

  /** One quote at a time: a second one would send its cart while the first is still being priced. */
  function quoteCommand(): Promise<void> {
    return store.lockQuote(quoteNow);
  }

  async function quoteNow(): Promise<void> {
    const addressId = needAddress();
    const cart = await store.cart();
    if (!cart.items.length || cart.vendor_id === null) throw new Error("the cart is empty");
    if ((v.promo?.length ?? 0) > 10) throw new Error("at most 10 promo codes"); // before anything is changed
    // A new quote replaces the last one from the start: if this one fails, the old one must not
    // stay orderable with a tip, promo code or payment method the user has since changed.
    await invalidateQuote();

    // 1. Send the cart to Chowdeck.
    const base = {
      vendor_id: cart.vendor_id,
      address_id: addressId,
      // A note that was set and then cleared is sent as empty, so the old one is not left on the order.
      ...(cart.vendor_note !== undefined ? { customer_vendor_note: cart.vendor_note } : {}),
      ...(cart.delivery_note !== undefined ? { customer_delivery_note: cart.delivery_note } : {}),
    };
    const existing = await api.call("get_cart", { vendor_id: cart.vendor_id }).catch((e: unknown) => {
      // Only Chowdeck's own "failed" answer means there is no cart for this vendor. A sign-in
      // problem, a rate limit or an unreachable server says nothing about the cart.
      if (e instanceof ChowdeckError && !e.uncertain && get(e.payload, "status") === "failed") return null;
      throw e;
    });
    const cartIdOf = (p: unknown) => pick(p, "data.cart_id", "data.id", "data.cart.id", "cart_id", "id") as string | number | undefined;
    const existingId = existing ? cartIdOf(existing) : undefined;
    const synced =
      existingId !== undefined
        ? await api.call("update_cart", { ...base, items: updateItems(cart) })
        : await api.call("create_cart", { ...base, items: wireItems(cart) });
    const cartId = cartIdOf(synced) ?? existingId;
    if (cartId === undefined) throw new ChowdeckError("Chowdeck's cart reply has no recognisable cart id; rerun with --json and report it", undefined, synced);
    await store.lockCheckout(async () => {
      // Another command may have changed the cart meanwhile: record what was sent, keep its change.
      await store.saveCart({ ...(await store.cart()), synced: cart.items, synced_vendor_id: cart.vendor_id });
    });

    // Refuse unless Chowdeck's cart holds exactly what was sent: it may have items added in the
    // app. If its lines can't be found or read, that can't be shown, so refuse then too.
    const linesAt = ["data.items", "data.cart_items", "data.cart.items"].filter((path) => Array.isArray(get(synced, path)));
    if (!linesAt.length) throw new ChowdeckError("could not find the item lines in Chowdeck's cart reply, so it can't be checked against this cart; rerun with --json and report it", undefined, synced);
    const serverLines = list(synced, linesAt[0]!);
    // Every line of every list found: it refuses kinds that were not sent.
    const mismatch = linesAt.map((path) => cartMismatch(cart, list(synced, path))).find((m) => m !== null);
    if (mismatch) {
      throw new ChowdeckError(
        `Chowdeck's cart for this vendor does not match this cart (${mismatch}). If items were added in the Chowdeck app, remove them there and quote again; otherwise rerun with --json and report it`,
        undefined,
        synced,
      );
    }
    if (cart.items.some((i) => i.modifiers?.length) && !serverLines.some((l) => get(l, "type") !== "container" && get(l, "quantity") !== 0 && Array.isArray(get(l, "modifiers")))) {
      console.error("warning: Chowdeck's cart reply does not list the choices made for each item, so they could not be checked against this cart. Check them in the Chowdeck app before ordering.");
    }

    // 2. Prepare the checkout. This prices the order and pays nothing.
    const args: Record<string, unknown> = {
      cart_id: cartId,
      address_id: addressId,
      payment_method: settings.payment.method,
    };
    if (settings.payment.method === "card") {
      args.payment_method_id = settings.payment.payment_method_id;
      if (settings.payment.split_payment_with_wallet) args.split_payment_with_wallet = true;
    }
    if (v.promo?.length) args.promo_codes = v.promo;
    if (v.tip !== undefined) {
      amountArg("--tip", v.tip); // is it an amount at all?
      if (!cart.currency) throw new Error("this cart does not record the vendor's currency, so --tip can't be converted; run `chowdeck cart clear`, add the items again, then quote");
      args.tip = amountArg("--tip", v.tip, cart.currency);
    }
    const p = await api.call("prepare_checkout", args).catch((e: unknown) => {
      const short = get((e as ChowdeckError).payload, "data.shortfall"); // undefined for any other error
      if (typeof short !== "number") throw e;
      const cur = text(get((e as ChowdeckError).payload, "data.currency")) || "NGN";
      throw new ChowdeckError(
        `your Chowdeck wallet is ${formatMoney(short, cur)} short, and Chowdeck won't quote until it covers the order. Top it up in the Chowdeck app, or pay by card: \`chowdeck pay options\`, then \`chowdeck pay use card PAYMENT_METHOD_ID\`. Nothing was ordered`,
        "prepare_checkout",
        (e as ChowdeckError).payload,
      );
    });
    const checkoutId = pick(p, "data.checkout_id") as string | undefined;
    const quote = pick(p, "data.quote") as Record<string, unknown> | undefined;
    const fingerprint = text(get(quote, "fingerprint"));
    const currency = text(get(quote, "currency")).toUpperCase();
    // The total is in this currency's minor units. Guessing it would judge the total wrongly.
    if (!knownCurrency(currency)) {
      throw new ChowdeckError(`Chowdeck's quote ${currency ? `is in ${currency}, a currency this CLI does not know` : "names no currency"}, so its total can't be checked against your spend limit and nothing can be ordered from it; rerun with --json and report it`, undefined, p);
    }
    if (v.tip !== undefined && currency !== cart.currency) {
      throw new ChowdeckError(`the tip was converted as ${cart.currency} but the quote is in ${currency}, so the tip may be wrong; nothing can be ordered from this quote. Rerun with --json and report it`, undefined, p);
    }
    if (!checkoutId || !/^[0-9a-f]{64}$/i.test(fingerprint)) {
      throw new ChowdeckError("Chowdeck's checkout reply is missing checkout_id or a valid quote fingerprint; rerun with --json and report it", undefined, p);
    }
    const total = quoteTotal(quote);
    const pending: PendingCheckout = {
      state: "prepared",
      checkout_id: checkoutId,
      fingerprint,
      expires_at: expiryMs(pick(p, "data.expires_at")) === null ? null : (pick(p, "data.expires_at") as string),
      currency,
      total_minor: total?.minor ?? null,
      cart_hash: cartHash(cart, addressId, settings.payment),
      payment: settings.payment,
      address_id: addressId,
      prepared_at: new Date().toISOString(),
      quote,
    };
    await store.lockCheckout(async () => {
      await assertResolved(); // a confirmation may have gone wrong while this quote was being prepared
      // The quote is for the cart, address and payment method as they were when it started.
      // If any has changed since, saving it would quietly bring the old one back.
      const fresh = await store.settings();
      if ((await store.checkout()) || cartHash(await store.cart(), fresh.address_id, fresh.payment) !== pending.cart_hash) {
        throw new Error("the cart, address, payment method or checkout changed while this quote was being prepared, so it was not kept; run `chowdeck quote` again");
      }
      await store.saveCheckout(pending);
    });

    const amounts = get(quote, "amounts");
    const amountLines =
      amounts && typeof amounts === "object"
        ? Object.entries(amounts as Record<string, unknown>)
            .filter(([, x]) => typeof x === "number")
            .map(([k, x]) => `  ${clean(k).replace(/_/g, " ")}: ${formatMoney(x as number, currency)}`)
        : [];
    const cap = capMinor(currency);
    // Packaging is Chowdeck's to add, so it is not compared with the cart; say that it is there.
    const packaging = Math.max(...linesAt.map((path) => list(synced, path).filter((l) => get(l, "type") === "container" && get(l, "quantity") !== 0).length));
    const lines = [
      ...amountLines,
      packaging ? `packaging added by Chowdeck: ${packaging} line${packaging === 1 ? "" : "s"} (its cost is in the total)` : "",
      total ? `to pay: ${formatMoney(total.minor, currency)} (from quote.${total.key})` : "to pay: not identified in the quote; ordering is disabled. Rerun with --json and report the quote.",
      `deliver to: ${settings.address_label || text(addressId)}`,
      `pay with: ${paying(settings.payment)}`,
      pending.expires_at ? `quote expires: ${pending.expires_at}` : "quote expires: not identified in the quote; ordering is disabled. Rerun with --json and report the quote.",
      total && total.minor > cap ? `over your max spend of ${formatMoney(cap, currency)}: raise it with \`chowdeck config --max-spend\` only if you mean to` : "",
      "Nothing has been ordered or paid. Run `chowdeck order` to review, then `chowdeck order --confirm` to place it.",
    ].filter(Boolean);
    return out({ checkout: pending, packaging_lines: packaging, response: p }, lines.join("\n"));
  }

  async function orderCommand(): Promise<void> {
    const pending = await store.checkout();
    if (!pending) throw new Error("no prepared checkout; run `chowdeck quote` first");
    if (pending.state === "confirmed") throw new Error(`this checkout was already ordered (order ${text(pending.order_id) || "id unknown"})`);
    await assertResolved();
    if (pending.state === "failed") throw new Error(`the last confirmation failed (${pending.error ?? "see history"}); run \`chowdeck quote\` again`);
    const cart = await store.cart();
    if (!pending.payment) throw new Error("this quote was made by an older version of chowdeck, which did not record how it would be paid; run `chowdeck quote` again");
    if (cartHash(cart, settings.address_id, pending.payment) !== pending.cart_hash) throw new Error("the cart or address changed since the quote; run `chowdeck quote` again");
    if (paying(pending.payment) !== paying(settings.payment)) throw new Error("the payment method changed since the quote; run `chowdeck quote` again");
    const assertFresh = () => {
      const expires = expiryMs(pending.expires_at);
      if (expires === null) throw new Error("the quote's expiry could not be read, so it can't be shown to be still valid; ordering is disabled. Run `chowdeck quote --json` and report the reply");
      if (expires - Date.now() < 15_000) throw new Error("the quote has expired; run `chowdeck quote` again");
    };
    assertFresh();
    if (!knownCurrency(pending.currency)) throw new Error("the quote's currency is not one this CLI knows, so its total can't be checked; run `chowdeck quote` again");
    if (pending.total_minor === null) throw new Error("the quote's payable total could not be identified, so the spend cap can't be checked; ordering is disabled");
    const cap = capMinor(pending.currency);
    if (pending.total_minor > cap) {
      throw new Error(`the order total ${formatMoney(pending.total_minor, pending.currency)} is over your max spend of ${formatMoney(cap, pending.currency)}`);
    }
    const total = formatMoney(pending.total_minor, pending.currency);
    const summary = `${cart.items.map((i) => `${i.quantity}x ${i.label ?? `item ${i.item_id}`}`).join(", ")} for ${total}, paid by ${paying(pending.payment)}, to ${settings.address_label || text(pending.address_id)}`;

    if (!v.confirm) {
      return out(
        { dry_run: true, checkout_id: pending.checkout_id, total_minor: pending.total_minor, currency: pending.currency, payment: pending.payment, expires_at: pending.expires_at },
        `DRY RUN: would order ${summary}.\nRe-run with --confirm to place and pay for it before ${pending.expires_at}.`,
      );
    }

    // From here a real, paid order may be created. Record the attempt before calling,
    // and never retry automatically: a timeout is not proof that no order was placed.
    // Two commands started together both see a prepared checkout. Only the one that marks it
    // here goes on; the other must not confirm it, nor be told that nothing was ordered.
    await store.lockCheckout(async () => {
      const now = await store.checkout();
      if (now?.checkout_id === pending.checkout_id && now.state === "confirming") throw confirming();
      // Everything above was checked on the checkout as it was read; it must still be that one.
      if (JSON.stringify(now) !== JSON.stringify(pending)) throw new Error("the checkout changed while this command was starting; nothing was ordered. Run `chowdeck order` to see where it stands");
      assertFresh(); // waiting for the lock takes time
      // The attempt is logged before the checkout is marked, so a log that can't be written leaves nothing to undo.
      await store.log({ event: "confirm_attempt", environment: env.name, checkout_id: pending.checkout_id, total_minor: pending.total_minor, currency: pending.currency }).catch((e: Error) => {
        throw new Error(`could not write the order log (${clean(e.message)}), and an order is not placed without a record of the attempt; nothing was ordered`);
      });
      await store.saveCheckout({ ...pending, state: "confirming", confirming_pid: process.pid, confirming_at: new Date().toISOString() });
    });
    /** Records the result, unless the checkout is no longer this command's (cleared, or marked by another). */
    const settle = (result: PendingCheckout, emptyCart = false) =>
      store
        .lockCheckout(async () => {
          const now = await store.checkout();
          if (now?.checkout_id !== pending.checkout_id || now.state !== "confirming" || now.confirming_pid !== process.pid) return;
          // The cart first: if the checkout then can't be saved it stays `confirming`, which blocks another order.
          if (emptyCart) await store.saveCart({ vendor_id: null, items: [], synced: [], synced_vendor_id: null });
          await store.saveCheckout(result);
        })
        // The outcome below must still be reported.
        .catch((e: Error) =>
          console.error(
            `warning: could not record the result on this computer (${clean(e.message)}). ${
              result.state === "unknown" ? "Clear the cart only after you have checked in the Chowdeck app whether the order was placed" : "Run `chowdeck cart clear` before the next order"
            }`,
          ),
        );
    /** Once the confirmation is sent, a log that can't be written must not replace what happened. */
    let logged = true;
    const logResult = (entry: Record<string, unknown>) =>
      store.log(entry).catch((e: Error) => {
        logged = false;
        console.error(`warning: could not write the order log (${clean(e.message)}), so \`chowdeck history\` will not show this attempt's result`);
      });
    let p: Record<string, unknown>;
    try {
      // Sign in and greet the server first: either can take minutes (another command may hold the
      // sign-in lock), and `cart clear` stops waiting for this command two minutes after the mark.
      await api.connect("confirm_checkout");
      // So look again, and count the wait from now: the confirmation is sent next.
      await store
        .lockCheckout(async () => {
          const now = await store.checkout();
          if (now?.checkout_id !== pending.checkout_id || now.state !== "confirming" || now.confirming_pid !== process.pid) {
            throw new ChowdeckError("the checkout was cleared or changed before the confirmation was sent; nothing was ordered", "confirm_checkout");
          }
          assertFresh();
          await store.saveCheckout({ ...now, confirming_at: new Date().toISOString() });
        })
        .catch((e: Error) => {
          throw e instanceof ChowdeckError ? e : new ChowdeckError(e.message, "confirm_checkout"); // nothing was sent
        });
      p = await api.call("confirm_checkout", { checkout_id: pending.checkout_id, fingerprint: pending.fingerprint, confirmed: true });
      // An order counts as placed only when Chowdeck says so. A reply that is neither a refusal
      // nor a success is as unknown as no reply.
      if (p.status !== "success") throw new ChowdeckError("Chowdeck's reply to the confirmation did not say that it succeeded", "confirm_checkout", p, true);
    } catch (e) {
      const uncertain = !(e instanceof ChowdeckError) || e.uncertain;
      const message = (e as Error).message;
      await logResult({ event: uncertain ? "confirm_unknown" : "confirm_failed", environment: env.name, checkout_id: pending.checkout_id, total_minor: pending.total_minor, currency: pending.currency, error: message, payload: e instanceof ChowdeckError ? e.payload : undefined });
      await settle({ ...pending, state: uncertain ? "unknown" : "failed", error: message });
      throw new Error(
        uncertain
          ? `${message}. The order may or may not have been placed. Do NOT order again: look in the Chowdeck app (or ask Chowdeck support) to see whether it was.`
          : `${message}. No order was confirmed; run \`chowdeck quote\` again to retry.`,
      );
    }
    const orderId = pick(p, "data.order_id", "data.order.id", "data.id", "order_id") as string | number | undefined;
    await logResult({ event: "confirmed", environment: env.name, checkout_id: pending.checkout_id, order_id: orderId ?? null, total_minor: pending.total_minor, currency: pending.currency, payload: p });
    await settle({ ...pending, state: "confirmed", order_id: orderId ?? null }, true);
    return out(
      { order_id: orderId ?? null, response: p },
      `ordered ${summary}${orderId !== undefined ? `\norder id: ${text(orderId)} (watch it with \`chowdeck track ${text(orderId)}\`)` : `\nThe reply had no recognisable order id; ${logged ? "the full reply is in `chowdeck history --json`." : "find the order in the Chowdeck app."}`}`,
    );
  }
}

main(process.argv.slice(2)).catch((e: unknown) => {
  // String(e) is "Error: the message" for an Error ("TypeError [ERR_CODE]: the message" for one of
  // Node's own), and still says something for anything else that is thrown.
  console.error("error:", cleanLines(String(e).replace(/^\w*Error(?: \[\w+\])?: /, "")));
  if (process.argv.includes("--json") && e instanceof ChowdeckError && e.payload !== undefined) {
    console.error(safeJson(e.payload)); // what Chowdeck actually returned
  }
  process.exitCode = 1;
});
