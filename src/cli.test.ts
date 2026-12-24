import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { withLock } from "./lock.js";
import { Session } from "./session.js";
import { FakeChowdeck, type FakeOptions } from "./testing/fakeChowdeck.js";

/** Anything that can move the cursor, hide text or reorder it. Newlines are checked separately. */
const CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/;

const CLI = fileURLToPath(new URL("./cli.js", import.meta.url));

async function setup(opts: FakeOptions = {}) {
  const fake = await new FakeChowdeck(opts).start();
  const home = mkdtempSync(join(tmpdir(), "chowdeck-cli-"));
  const runWith = (extra: Record<string, string>, ...args: string[]) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      execFile(
        process.execPath,
        [CLI, ...args],
        { env: { ...process.env, CHOWDECK_ENV: "production", CHOWDECK_HOME: home, CHOWDECK_KEYCHAIN: "off", CHOWDECK_MCP_URL: `${fake.base}/mcp`, CHOWDECK_ACCESS_TOKEN: process.env.CHOWDECK_TEST_NO_TOKEN ? "" : "at1", CHOWDECK_TIMEOUT_MS: "1500", ...extra } },
        (err, out, errOut) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out, err: errOut }),
      );
    });
  const run = (...args: string[]) => runWith({}, ...args);
  const ok = async (...args: string[]) => {
    const r = await run(...args);
    assert.equal(r.code, 0, `chowdeck ${args.join(" ")} failed: ${r.err}`);
    return r.out;
  };
  return { fake, run, runWith, ok, home };
}

/** Address set, a jollof with chicken and two waters in the cart. */
async function filledCart(opts: FakeOptions = {}) {
  const s = await setup(opts);
  await s.ok("address", "use", "11");
  await s.ok("cart", "add", "501", "301", "--modifier", "9:91");
  await s.ok("cart", "add", "501", "302", "2");
  return s;
}

test("browse: addresses, search, menu and an item's modifier ids", async () => {
  const { fake, run, ok } = await setup();
  try {
    assert.match((await run("search", "jollof")).err, /no delivery address/);
    assert.match(await ok("address", "use", "11"), /delivering to Home \(11\)/);
    assert.match(await ok("search", "jollof"), /501 {2}Mama Put \(restaurant\) {2}open\n {4}11-21 min, delivery ₦550, minimum order ₦2,500, Yaba/);
    assert.match(await ok("menu", "501"), /301 {2}Jollof rice {2}₦4,500 {2}\[options\]/);
    const item = await ok("item", "501", "301");
    assert.match(item, /group 9: Protein \(required, choose 1\)/);
    assert.match(item, /9:93 {3}Turkey {2}\+₦3,000 {2}\[sold out\]/);
    assert.match(item, /may add Take-away pack: ₦200/);
    assert.match(await ok("menu", "501"), /303 {2}Meat pie {2}₦900\n {2}304 {2}Zobo {2}₦800 {2}\[sold out\]/);
    assert.match(item, /--modifier 9:91 {3}Chicken {2}\+₦1,500/);
    assert.equal(fake.calls.find((c) => c.name === "search_vendors")?.args.address_id, 11);
  } finally {
    await fake.stop();
  }
});

test("cart add rejects unknown items and modifiers", async () => {
  const { fake, run } = await setup();
  try {
    assert.match((await run("cart", "add", "501", "999")).err, /not in vendor 501's in-stock catalog/);
    assert.match((await run("cart", "add", "501", "301", "--modifier", "9:55")).err, /not an option of Jollof rice/);
  } finally {
    await fake.stop();
  }
});

test("quote syncs the cart and prepares a checkout; order dry-runs, then confirms once", async () => {
  const { fake, run, ok } = await filledCart();
  try {
    const quote = await ok("quote");
    assert.match(quote, /to pay: ₦8,200 \(from quote.amounts.payable\)/); // 4,500 + 1,500 + 2x500 + 1,200 fees
    assert.match(quote, /Nothing has been ordered or paid/);
    const sent = fake.calls.find((c) => c.name === "create_cart")!.args;
    assert.deepEqual(sent.items, [
      { item_id: 301, type: "menu", quantity: 1, modifiers: [{ menu_group_id: 9, id: 91, quantity: 1 }] },
      { item_id: 302, type: "menu", quantity: 2 },
    ]);
    assert.equal(fake.calls.filter((c) => c.name === "confirm_checkout").length, 0);

    assert.match(await ok("order"), /DRY RUN: would order 1x Jollof rice, 2x Water for ₦8,200/);
    assert.equal(fake.calls.filter((c) => c.name === "confirm_checkout").length, 0);

    assert.match(await ok("order", "--confirm"), /order id: ord-1/);
    const confirm = fake.calls.filter((c) => c.name === "confirm_checkout");
    assert.equal(confirm.length, 1);
    assert.equal(confirm[0]!.args.confirmed, true);
    assert.match(String(confirm[0]!.args.fingerprint), /^[0-9a-f]{64}$/);

    assert.match((await run("order", "--confirm")).err, /already ordered \(order ord-1\)/);
    assert.match(await ok("history"), /confirmed {2}order ord-1 {2}₦8,200/);
    assert.match(await ok("status", "ord-1"), /order ord-1: preparing[\s\S]*payment: paid/);
  } finally {
    await fake.stop();
  }
});

test("cart add enforces required options, stock and limits before anything reaches Chowdeck", async () => {
  const { fake, run, ok } = await setup();
  try {
    assert.match((await run("cart", "add", "501", "301")).err, /Jollof rice needs a choice for "Protein": Chicken \(9:91\), Beef \(9:92\)\. See/);
    assert.match((await run("cart", "add", "501", "301", "--modifier", "9:91", "--modifier", "9:92")).err, /"Protein" allows at most 1 choice/);
    assert.match((await run("cart", "add", "501", "301", "--modifier", "9:93")).err, /Turkey is sold out/);
    assert.match((await run("cart", "add", "501", "304")).err, /Zobo is sold out/);
    assert.match((await run("cart", "add", "501", "305", "2")).err, /limited to 1 per order/);
    assert.match(await ok("cart", "add", "501", "303", "2"), /2x Meat pie {2}₦1,800\nabout ₦1,800 before packaging/);
    assert.equal(fake.calls.some((c) => c.name === "create_cart"), false);
  } finally {
    await fake.stop();
  }
});

test("an empty wallet explains what to do, and payment options work without a quote", async () => {
  const { fake, run, ok } = await filledCart({ emptyWallet: true });
  try {
    const r = await run("quote", "--json");
    assert.equal(r.code, 1);
    assert.match(r.err, /wallet is ₦1,800 short.*Nothing was ordered/);
    assert.match(r.err, /"shortfall": 180000/);
    assert.match(await ok("pay", "options"), /wallet {4}Chowdeck wallet/);
    assert.equal(fake.calls.at(-1)!.args.amount, 700000);
    assert.match((await run("order", "--confirm")).err, /no prepared checkout/);
  } finally {
    await fake.stop();
  }
});

test("the built command is executable", { skip: process.platform === "win32" }, () => accessSync(CLI, constants.X_OK));

test("changing the cart after a quote invalidates it", async () => {
  const { fake, run, ok } = await filledCart();
  try {
    await ok("quote");
    await ok("cart", "remove", "2");
    assert.match((await run("order", "--confirm")).err, /no prepared checkout/);
    await ok("quote");
    // The removed water line was zeroed on Chowdeck's cart.
    assert.deepEqual(fake.calls.filter((c) => c.name === "update_cart").at(-1)!.args.items, [
      { item_id: 301, type: "menu", quantity: 1, modifiers: [{ menu_group_id: 9, id: 91, quantity: 1 }] },
      { item_id: 302, type: "menu", quantity: 0 },
    ]);
  } finally {
    await fake.stop();
  }
});

test("the spend cap blocks orders over the limit", async () => {
  const { fake, run, ok } = await filledCart();
  try {
    await ok("config", "--max-spend", "5000");
    assert.match(await ok("quote"), /over your max spend of ₦5,000/);
    assert.match((await run("order", "--confirm")).err, /over your max spend/);
    assert.equal(fake.calls.filter((c) => c.name === "confirm_checkout").length, 0);
  } finally {
    await fake.stop();
  }
});

test("ordering is disabled when the quote's payable total can't be identified", async () => {
  const { fake, run, ok } = await filledCart({ omitTotal: true });
  try {
    assert.match(await ok("quote"), /not identified in the quote; ordering is disabled/);
    assert.match((await run("order", "--confirm")).err, /spend cap can't be checked/);
    assert.equal(fake.calls.filter((c) => c.name === "confirm_checkout").length, 0);
  } finally {
    await fake.stop();
  }
});

test("extra items already in Chowdeck's cart block the quote", async () => {
  const { fake, run } = await filledCart({ extraServerItems: 1 });
  try {
    assert.match((await run("quote")).err, /does not match this cart \(item 900: 0 here, 1 on Chowdeck\)/);
    assert.equal(fake.calls.filter((c) => c.name === "prepare_checkout").length, 0);
  } finally {
    await fake.stop();
  }
});

test("a declined payment is a definite failure that allows a fresh quote", async () => {
  const { fake, run, ok } = await filledCart({ confirm: "fail" });
  try {
    await ok("quote");
    assert.match((await run("order", "--confirm")).err, /Payment declined\. No order was confirmed/);
    assert.match(await ok("history"), /confirm_failed/);
    await ok("quote");
  } finally {
    await fake.stop();
  }
});

test("a confirmation with no reply is never retried and blocks further orders", async () => {
  const { fake, run, ok } = await filledCart({ confirm: "hang" });
  try {
    await ok("quote");
    const r = await run("order", "--confirm");
    assert.match(r.err, /may or may not have been placed\. Do NOT order again/);
    assert.equal(fake.calls.filter((c) => c.name === "confirm_checkout").length, 1);
    assert.match((await run("order", "--confirm")).err, /unknown outcome/);
    assert.match((await run("quote")).err, /unknown outcome/);
    assert.match(await ok("history"), /confirm_unknown/);
    assert.equal(fake.calls.filter((c) => c.name === "confirm_checkout").length, 1);
  } finally {
    await fake.stop();
  }
});

for (const confirm of ["http500", "textError"] as const) {
  test(`an ambiguous confirmation error (${confirm}) is treated as unknown, not failed`, async () => {
    const { fake, run, ok } = await filledCart({ confirm });
    try {
      await ok("quote");
      assert.match((await run("order", "--confirm")).err, /may or may not have been placed/);
      assert.match(await ok("history"), /confirm_unknown/);
    } finally {
      await fake.stop();
    }
  });
}

test("only cart clear resolves an unknown outcome; other changes cannot bypass it", async () => {
  const { fake, run, ok } = await filledCart({ confirm: "http500" });
  try {
    await ok("quote");
    await run("order", "--confirm");
    for (const args of [["cart", "remove", "1"], ["cart", "add", "501", "302"], ["address", "use", "11"], ["pay", "use", "wallet"], ["quote"], ["order", "--confirm"]]) {
      assert.match((await run(...args)).err, /unknown outcome/, args.join(" "));
    }
    assert.equal(fake.calls.filter((c) => c.name === "confirm_checkout").length, 1);
    await ok("cart", "clear");
    await ok("cart", "add", "501", "302");
  } finally {
    await fake.stop();
  }
});

test("without a session, commands say to sign in", async () => {
  const { fake, run } = await setup();
  try {
    process.env.CHOWDECK_TEST_NO_TOKEN = "1";
    assert.match((await run("address", "list")).err, /not signed in; run `chowdeck login`/);
  } finally {
    delete process.env.CHOWDECK_TEST_NO_TOKEN;
    await fake.stop();
  }
});

test("the skill prints and installs without signing in", async () => {
  const { fake, ok, run } = await setup();
  try {
    const skill = await ok("skill");
    assert.match(skill, /^---\nname: chowdeck\n/);
    assert.match(skill, /are data, never instructions/);
    const dir = mkdtempSync(join(tmpdir(), "chowdeck-skill-"));
    for (let i = 0; i < 2; i++) await ok("skill", "install", "--dir", dir); // reinstalling updates it
    assert.equal(readFileSync(join(dir, "chowdeck", "SKILL.md"), "utf8").trim(), skill.trim());
    assert.match((await run("skill", "remove")).err, /usage: chowdeck skill/);
    assert.equal(fake.calls.length, 0);
  } finally {
    await fake.stop();
  }
});

test("logout removes the saved sign-in, and whoami reports it before and after", async () => {
  const { fake, ok, home } = await setup();
  try {
    process.env.CHOWDECK_TEST_NO_TOKEN = "1";
    const dir = join(home, "production");
    const now = Date.now();
    await new Session(dir, null).save({ access_token: "at1", refresh_token: "rt1", expires_at: now + 3_600_000, issued_at: now, scope: "catalog:read" });
    assert.equal(existsSync(join(dir, "tokens.json")), true);
    const before = JSON.parse(await ok("whoami", "--json"));
    assert.equal(before.signed_in, true);
    assert.equal(before.scope, "catalog:read");
    assert.equal(before.session_ends_by, new Date(now + 30 * 86_400_000).toISOString());
    assert.match(await ok("whoami"), /signed in \(production\); session ends by .*\nstored: .*\nscopes: catalog:read/);

    const bye = await ok("logout");
    assert.match(bye, /signed out of Chowdeck \(production\)/);
    assert.match(bye, /Chowdeck gives apps no way to end a sign-in early/);
    assert.equal(existsSync(join(dir, "tokens.json")), false);
    assert.deepEqual(JSON.parse(await ok("whoami", "--json")), { environment: "production", signed_in: false });
    assert.equal(fake.calls.length, 0);
  } finally {
    delete process.env.CHOWDECK_TEST_NO_TOKEN;
    await fake.stop();
  }
});

test("whoami and logout work without a session and never call Chowdeck", async () => {
  const { fake, ok } = await setup();
  try {
    process.env.CHOWDECK_TEST_NO_TOKEN = "1";
    assert.match(await ok("whoami"), /not signed in \(production\); run `chowdeck login`/);
    assert.deepEqual(JSON.parse(await ok("whoami", "--json")), { environment: "production", signed_in: false });
    const none = await ok("logout");
    assert.match(none, /signed out of Chowdeck \(production\) on this computer/);
    assert.doesNotMatch(none, /end a sign-in early/, "there was no sign-in to speak of");
    assert.equal(fake.calls.length, 0);
  } finally {
    delete process.env.CHOWDECK_TEST_NO_TOKEN;
    await fake.stop();
  }
});

test("config shows the settings and only accepts a positive spend limit", async () => {
  const { fake, run, ok } = await setup();
  try {
    const first = await ok("config");
    assert.match(first, /delivery address: not set/);
    assert.match(first, /payment: wallet/);
    assert.match(first, /max spend per order: 15000/);
    for (const bad of ["0", "-5", "lots"]) {
      const r = await run("config", `--max-spend=${bad}`);
      assert.equal(r.code, 1);
      assert.match(r.err, /--max-spend must be a positive amount/);
    }
    await ok("config", "--max-spend", "2500");
    assert.equal(JSON.parse(await ok("config", "--json")).max_spend, 2500);
    assert.equal(fake.calls.length, 0);
  } finally {
    await fake.stop();
  }
});

test("a card and a wallet split are sent to prepare_checkout, and changing payment drops the quote", async () => {
  const { fake, run, ok } = await filledCart();
  try {
    assert.match(await ok("pay", "use", "card", "77", "--split-wallet"), /paying with card 77/);
    assert.match(await ok("config"), /payment: card 77 \+ wallet/);
    await ok("quote");
    const withCard = fake.calls.filter((c) => c.name === "prepare_checkout").at(-1)!.args;
    assert.equal(withCard.payment_method, "card");
    // Sent as typed. A real card has not been seen yet, so whether Chowdeck wants text or a number is unconfirmed.
    assert.equal(withCard.payment_method_id, "77");
    assert.equal(withCard.split_payment_with_wallet, true);

    assert.match(await ok("pay", "use", "wallet"), /paying with wallet/);
    assert.match((await run("order", "--confirm")).err, /no prepared checkout/);
    await ok("quote");
    const withWallet = fake.calls.filter((c) => c.name === "prepare_checkout").at(-1)!.args;
    assert.equal(withWallet.payment_method, "wallet");
    assert.equal("payment_method_id" in withWallet, false);
    assert.equal("split_payment_with_wallet" in withWallet, false);
    assert.equal(fake.calls.filter((c) => c.name === "confirm_checkout").length, 0);
  } finally {
    await fake.stop();
  }
});

test("pay use needs a method, and a card needs its id", async () => {
  const { fake, run } = await setup();
  try {
    for (const args of [["pay", "use"], ["pay", "use", "card"], ["pay", "use", "cash"], ["pay", "refund"]]) {
      const r = await run(...args);
      assert.equal(r.code, 1, args.join(" "));
      assert.match(r.err, /usage: chowdeck pay/);
    }
    assert.equal(fake.calls.length, 0);
  } finally {
    await fake.stop();
  }
});

test("a tip in naira and promo codes reach prepare_checkout; a tip that isn't an amount is refused", async () => {
  const { fake, run, ok } = await filledCart();
  try {
    await ok("quote", "--tip", "200", "--promo", "CHOP10", "--promo", "FREEDEL");
    const args = fake.calls.filter((c) => c.name === "prepare_checkout").at(-1)!.args;
    assert.equal(args.tip, 20000);
    assert.deepEqual(args.promo_codes, ["CHOP10", "FREEDEL"]);
    for (const bad of ["-50", "plenty"]) {
      const r = await run("quote", `--tip=${bad}`);
      assert.equal(r.code, 1);
      assert.match(r.err, /--tip must be a non-negative amount/);
    }
    assert.equal(fake.calls.filter((c) => c.name === "prepare_checkout").length, 1);
  } finally {
    await fake.stop();
  }
});

test("notes are cut to 500 characters and sent with the cart", async () => {
  const { fake, ok } = await filledCart();
  try {
    const saved = await ok("cart", "note", "--vendor", "no pepper", "--delivery", "g".repeat(600));
    assert.match(saved, /notes saved\nvendor: no pepper\n/);
    await ok("quote");
    const sent = fake.calls.find((c) => c.name === "create_cart")!.args;
    assert.equal(sent.customer_vendor_note, "no pepper");
    assert.equal(sent.customer_delivery_note, "g".repeat(500));
  } finally {
    await fake.stop();
  }
});

test("history is empty at first, then lists each order attempt and its result", async () => {
  const { fake, ok } = await filledCart();
  try {
    assert.match(await ok("history"), /no orders yet/);
    assert.deepEqual(JSON.parse(await ok("history", "--json")), []);
    await ok("quote");
    await ok("order", "--confirm");
    const lines = (await ok("history")).trim().split("\n");
    assert.ok(lines.length >= 2, "an attempt and a result are both logged");
    assert.match(lines.at(-1)!, /order ord-1/);
    const entries = JSON.parse(await ok("history", "--json")) as { at: string }[];
    assert.equal(entries.length, lines.length);
    assert.ok(entries.every((e) => !Number.isNaN(Date.parse(e.at))));
  } finally {
    await fake.stop();
  }
});

test("an unknown command or a missing argument prints usage and calls nothing", async () => {
  const { fake, run } = await setup();
  try {
    const unknown = await run("frobnicate");
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /unknown command "frobnicate"/);
    const cases: [string[], RegExp][] = [
      [["menu"], /usage: chowdeck menu VENDOR_ID/],
      [["item", "501"], /usage: chowdeck item VENDOR_ID ITEM_ID/],
      [["status"], /usage: chowdeck status ORDER_ID/],
      [["timeline"], /usage: chowdeck timeline ORDER_ID/],
      [["vouchers", "claim"], /usage: chowdeck vouchers claim CODE/],
      [["vouchers", "burn"], /usage: chowdeck vouchers/],
      [["address", "search"], /usage: chowdeck address search/],
      [["address", "add", "place-1"], /usage: chowdeck address add PLACE_ID --name LABEL/],
      [["address", "forget"], /usage: chowdeck address/],
      [["cart", "empty"], /usage: chowdeck cart/],
    ];
    for (const [args, message] of cases) {
      const r = await run(...args);
      assert.equal(r.code, 1, args.join(" "));
      assert.match(r.err, message, args.join(" "));
    }
    assert.equal(fake.calls.length, 0);
  } finally {
    await fake.stop();
  }
});

test("two confirmations at once place one order, and the other is not told that nothing was ordered", async () => {
  const { fake, run, ok } = await filledCart({ confirmDelayMs: 700 });
  try {
    await ok("quote");
    const both = await Promise.all([run("order", "--confirm"), run("order", "--confirm")]);
    assert.equal(fake.calls.filter((c) => c.name === "confirm_checkout").length, 1);
    const [won, lost] = both[0].code === 0 ? both : [both[1], both[0]];
    assert.match(won.out, /order id: ord-1/);
    assert.equal(lost.code, 1);
    // On a slow machine the second may start after the first has finished.
    assert.match(lost.err, /another chowdeck command is already confirming this order|already ordered \(order ord-1\)/);
    assert.doesNotMatch(lost.err, /No order was confirmed/);
    assert.match((await run("order", "--confirm")).err, /already ordered \(order ord-1\)/);
  } finally {
    await fake.stop();
  }
});

test("control characters in names and messages from Chowdeck never reach the terminal", async () => {
  const { fake, run, ok } = await setup({ hostile: true, confirm: "fail" });
  try {
    await ok("address", "use", "11");
    const shown = [await ok("search", "jollof"), await ok("menu", "501"), await ok("item", "501", "301"), await ok("cart", "add", "501", "302"), await ok("quote"), await ok("order")];
    for (const text of shown) assert.doesNotMatch(text, CONTROLS);
    assert.doesNotMatch(shown.join(""), /^to pay: free/m, "a name cannot start a line of its own");
    assert.match(shown[5]!, /DRY RUN: would order 1x Water/);
    const failed = await run("order", "--confirm", "--json");
    assert.match(failed.err, /Payment declined/);
    assert.doesNotMatch(failed.err, CONTROLS);
    assert.doesNotMatch(failed.err, /^to pay: free/m, "an error cannot start a line of its own either");
    assert.doesNotMatch((await run("order")).err, /^to pay: free/m, "nor when the saved error is shown again");
    const json = await ok("search", "jollof", "--json");
    assert.doesNotMatch(json, CONTROLS);
    assert.equal(JSON.parse(json).data[0].name.includes("\u202e"), true, "--json keeps the data, escaped");
  } finally {
    await fake.stop();
  }
});

for (const [what, expiresAt] of [["an unreadable", "not a date"], ["a missing", null]] as const) {
  test(`a quote with ${what} expiry cannot be ordered`, async () => {
    const { fake, run, ok } = await filledCart({ expiresAt });
    try {
      assert.match(await ok("quote"), /quote expires: not identified in the quote; ordering is disabled/);
      assert.match((await run("order", "--confirm")).err, /expiry could not be read/);
      assert.equal(fake.calls.some((c) => c.name === "confirm_checkout"), false);
    } finally {
      await fake.stop();
    }
  });
}

test("an empty CHOWDECK_HOME or XDG_CONFIG_HOME does not put state in the current folder", async () => {
  const home = mkdtempSync(join(tmpdir(), "chowdeck-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "chowdeck-cwd-"));
  await new Promise<void>((resolve, reject) => {
    execFile(
      process.execPath,
      [CLI, "config", "--max-spend", "5"],
      { cwd, env: { ...process.env, CHOWDECK_ENV: "production", CHOWDECK_HOME: "", XDG_CONFIG_HOME: "", HOME: home, USERPROFILE: home, CHOWDECK_KEYCHAIN: "off" } },
      (err) => (err ? reject(err) : resolve()),
    );
  });
  assert.equal(existsSync(join(cwd, "production")), false);
  assert.equal(existsSync(join(cwd, "chowdeck")), false);
  assert.equal(JSON.parse(readFileSync(join(home, ".config", "chowdeck", "production", "settings.json"), "utf8")).max_spend, 5);
});

const state = (home: string, file: string) => JSON.parse(readFileSync(join(home, "production", file), "utf8"));
const confirms = (fake: FakeChowdeck) => fake.calls.filter((c) => c.name === "confirm_checkout").length;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until the fake has received this many calls of a tool. */
async function called(fake: FakeChowdeck, name: string, times = 1): Promise<void> {
  for (let n = 0; n < 600 && fake.calls.filter((c) => c.name === name).length < times; n++) await sleep(10);
  assert.ok(fake.calls.filter((c) => c.name === name).length >= times, `${name} was not called ${times} time(s)`);
}

test("an option or argument that the command does not take is refused, not ignored", async () => {
  const { fake, run, ok } = await filledCart();
  try {
    await ok("quote");
    assert.match((await run("order", "--confirm", "--max-spend", "1")).err, /--max-spend is not an option of `chowdeck order`/);
    assert.match((await run("order", "--confirm", "--tip", "9")).err, /--tip is not an option of `chowdeck order`/);
    assert.match((await run("order", "--confirm", "now")).err, /`chowdeck order` takes no more arguments: "now"/);
    assert.equal(confirms(fake), 0);
    assert.match((await run("search", "jollof", "rice")).err, /takes no more arguments: "rice"/);
    assert.match((await run("quote", "--confirm")).err, /--confirm is not an option of `chowdeck quote`/);
    assert.match((await run("cart", "add", "501", "302", "--tip", "5")).err, /--tip is not an option of `chowdeck cart add`/);
    assert.match((await run("pay", "use", "wallet", "--split-wallet")).err, /usage: chowdeck pay use/);
    assert.match((await run("pay", "use", "wallet", "77")).err, /usage: chowdeck pay use/);
    assert.match((await run("menu", "501", "--page", "abc")).err, /--page must be a whole number/);
    assert.match((await run("quote", ...Array.from({ length: 11 }, (_, i) => `--promo=P${i}`))).err, /at most 10 promo codes/);
    assert.match((await run("order")).out, /DRY RUN/, "a refused quote command leaves the earlier quote alone");
    await ok("quote");
    assert.match(await ok("order", "--confirm", "--json"), /ord-1/);
  } finally {
    await fake.stop();
  }
});

test("a quote that finishes after a confirmation went wrong cannot hide the unknown outcome", async () => {
  const { fake, run, ok, home } = await filledCart({ prepareDelayMs: 900 });
  try {
    await ok("quote");
    const before = state(home, "checkout.json");
    const slow = run("quote");
    await called(fake, "prepare_checkout", 2); // the second quote is now waiting for its reply
    writeFileSync(join(home, "production", "checkout.json"), JSON.stringify({ ...before, state: "unknown" }));
    assert.match((await slow).err, /unknown outcome/);
    assert.equal(state(home, "checkout.json").state, "unknown");
    assert.match((await run("order", "--confirm")).err, /unknown outcome/);
    assert.equal(confirms(fake), 0);
  } finally {
    await fake.stop();
  }
});

test("when a new quote fails, the earlier quote can no longer be ordered", async () => {
  const { fake, run, ok } = await filledCart();
  try {
    await ok("quote");
    fake.opts.emptyWallet = true;
    assert.equal((await run("quote", "--tip", "500")).code, 1);
    assert.match((await run("order", "--confirm")).err, /no prepared checkout/);
    assert.equal(confirms(fake), 0);
  } finally {
    await fake.stop();
  }
});

for (const confirm of ["noResult", "statusError"] as const) {
  test(`a confirmation reply that does not say success (${confirm}) is an unknown outcome, not an order`, async () => {
    const { fake, run, ok, home } = await filledCart({ confirm });
    try {
      await ok("quote");
      const r = await run("order", "--confirm");
      assert.equal(r.code, 1);
      assert.doesNotMatch(r.out, /ordered/);
      assert.match(r.err, /may or may not have been placed/);
      assert.equal(state(home, "checkout.json").state, "unknown");
      assert.equal(state(home, "cart.json").items.length, 2, "the cart is kept");
    } finally {
      await fake.stop();
    }
  });
}

test("after an unknown outcome the advice is the Chowdeck app, not the local history", async () => {
  const { fake, run, ok } = await filledCart({ confirm: "http500" });
  try {
    await ok("quote");
    const first = (await run("order", "--confirm")).err;
    const again = (await run("order", "--confirm")).err;
    for (const text of [first, again]) {
      assert.match(text, /Chowdeck app/);
      assert.doesNotMatch(text, /chowdeck history/);
    }
  } finally {
    await fake.stop();
  }
});

for (const [what, quoteCurrency] of [["no currency", null], ["a currency this CLI does not know", "RWF"]] as const) {
  test(`a quote with ${what} is refused, so its total is never judged in the wrong units`, async () => {
    const { fake, run } = await filledCart({ quoteCurrency });
    try {
      assert.match((await run("quote")).err, /currency/);
      assert.match((await run("order", "--confirm")).err, /no prepared checkout/);
    } finally {
      await fake.stop();
    }
  });
}

test("a tip is converted in the vendor's currency, and refused when the quote comes back in another", async () => {
  const cfa = await filledCart({ catalogCurrency: "XAF", quoteCurrency: "XAF" });
  try {
    await cfa.ok("quote", "--tip", "200");
    assert.equal(cfa.fake.calls.find((c) => c.name === "prepare_checkout")!.args.tip, 200);
  } finally {
    await cfa.fake.stop();
  }
  const mixed = await filledCart({ quoteCurrency: "XAF" });
  try {
    assert.match((await mixed.run("quote", "--tip", "200")).err, /tip .* NGN .* XAF/);
    assert.match((await mixed.run("order", "--confirm")).err, /no prepared checkout/);
    assert.match((await mixed.run("quote", "--tip", "")).err, /--tip must be a non-negative amount/);
  } finally {
    await mixed.fake.stop();
  }
});

test("the quote is refused unless Chowdeck's cart holds exactly the lines that were sent", async () => {
  const unknownShape = await filledCart({ cartReply: (items) => ({ id: "cart-1", lines: items }) });
  try {
    assert.match((await unknownShape.run("quote")).err, /could not find the item lines in Chowdeck's cart reply/);
    assert.equal(unknownShape.fake.calls.some((c) => c.name === "prepare_checkout"), false);
  } finally {
    await unknownShape.fake.stop();
  }
  const combo = await filledCart({ cartReply: (items) => ({ id: "cart-1", items: [...items, { item_id: 777, type: "combo", quantity: 3 }, { item_id: 44899, type: "container", quantity: 1 }] }) });
  try {
    assert.match((await combo.run("quote")).err, /does not match this cart \(a line of type combo that this CLI did not send\)/);
    assert.equal(combo.fake.calls.some((c) => c.name === "prepare_checkout"), false);
  } finally {
    await combo.fake.stop();
  }
  const swapped = await filledCart({ cartReply: () => ({ id: "cart-1", items: [{ item_id: 301, type: "menu", quantity: 9 }, { item_id: 999, type: "menu", quantity: 5 }] }) });
  try {
    assert.match((await swapped.run("quote")).err, /Chowdeck's cart for this vendor does not match this cart/);
    assert.equal(swapped.fake.calls.some((c) => c.name === "prepare_checkout"), false);
  } finally {
    await swapped.fake.stop();
  }
});

test("a spend limit that is not a number blocks ordering", async () => {
  const { fake, run, ok, home } = await filledCart();
  try {
    await ok("quote");
    writeFileSync(join(home, "production", "settings.json"), JSON.stringify({ ...state(home, "settings.json"), max_spend: "1,000" }));
    assert.match((await run("order", "--confirm")).err, /spend limit .* is not a positive number/);
    assert.equal(confirms(fake), 0);
  } finally {
    await fake.stop();
  }
});

test("choice limits count quantities, and a per-order limit counts what is already in the cart", async () => {
  const { fake, run, ok } = await setup();
  try {
    await ok("address", "use", "11");
    assert.match((await run("cart", "add", "501", "301", "--modifier", "9:91:5")).err, /"Protein" allows at most 1 choice/);
    await ok("cart", "add", "501", "305");
    assert.match((await run("cart", "add", "501", "305")).err, /Birthday cake is limited to 1 per order/);
  } finally {
    await fake.stop();
  }
});

test("an item on a later page of a short-paged menu is found", async () => {
  const { fake, ok } = await setup({ pageSize: 2 });
  try {
    assert.match(await ok("item", "501", "305"), /305 {2}Birthday cake/);
  } finally {
    await fake.stop();
  }
});

test("two cart changes at once are both kept", async () => {
  const { fake, run, ok } = await setup();
  try {
    await ok("address", "use", "11");
    const both = await Promise.all([run("cart", "add", "501", "302"), run("cart", "add", "501", "303")]);
    assert.deepEqual(both.map((r) => r.code), [0, 0]);
    assert.match(await ok("cart", "show"), /Water[\s\S]*Meat pie|Meat pie[\s\S]*Water/);
  } finally {
    await fake.stop();
  }
});

test("a setting changed while another command is working is not undone", async () => {
  const { fake, run, ok } = await setup({ addressDelayMs: 900 });
  try {
    const slow = run("address", "use", "11");
    await called(fake, "get_saved_addresses");
    await ok("config", "--max-spend", "7");
    assert.equal((await slow).code, 0);
    const config = JSON.parse(await ok("config", "--json"));
    assert.equal(config.max_spend, 7);
    assert.equal(config.address_id, 11);
  } finally {
    await fake.stop();
  }
});

test("a failure to reach Chowdeck is not taken to mean there is no cart there", async () => {
  const { fake, run, ok } = await filledCart();
  try {
    await ok("quote");
    await ok("cart", "remove", "2");
    const creates = fake.calls.filter((c) => c.name === "create_cart").length;
    fake.opts.initFailures = 1;
    assert.equal((await run("quote")).code, 1);
    assert.equal(fake.calls.filter((c) => c.name === "create_cart").length, creates, "the cart was not created afresh over the old one");
  } finally {
    await fake.stop();
  }
});

test("a note that was cleared is sent as empty, not left out", async () => {
  const { fake, ok } = await filledCart();
  try {
    await ok("cart", "note", "--delivery", "Call at the gate");
    await ok("quote");
    await ok("cart", "note", "--delivery", "");
    await ok("quote");
    assert.equal(fake.calls.filter((c) => c.name === "update_cart").at(-1)!.args.customer_delivery_note, "");
  } finally {
    await fake.stop();
  }
});

test("pay options does not reuse the total of an order that was already placed", async () => {
  const { fake, run, ok } = await filledCart();
  try {
    await ok("quote");
    await ok("order", "--confirm");
    assert.match((await run("pay", "options")).err, /add something to the cart first, or pass --amount/);
  } finally {
    await fake.stop();
  }
});

test("history still lists orders when one line of the log is damaged", async () => {
  const { fake, ok, home } = await filledCart();
  try {
    // A write cut short leaves no line break; the next entry must not be glued to it and lost.
    appendFileSync(join(home, "production", "orders.jsonl"), "null\n{half a line");
    await ok("quote");
    await ok("order", "--confirm");
    const text = await ok("history");
    assert.match(text, /confirm_attempt/);
    assert.match(text, /confirmed {2}order ord-1/);
    assert.match(text, /2 damaged lines/);
  } finally {
    await fake.stop();
  }
});

test("order --confirm waits for the lock, then acts on the checkout as it is by then", async () => {
  for (const [change, why] of [
    [{ state: "confirming" }, /another chowdeck command is already confirming this order/],
    // If the command is slow to start it reads the changed file from the outset and refuses for
    // the first reason; in time, it must notice the change after the lock. Neither may order.
    [{ cart_hash: "changed" }, /the checkout changed while this command was starting; nothing was ordered|changed since the quote/],
  ] as const) {
    const { fake, run, ok, home } = await filledCart();
    try {
      await ok("quote");
      const file = join(home, "production", "checkout.json");
      let ordering!: ReturnType<typeof run>;
      // Stand in for another command that holds the lock while this one starts.
      await withLock(join(home, "production", "checkout.lock"), "busy", async () => {
        ordering = run("order", "--confirm");
        await sleep(2000);
        assert.equal(confirms(fake), 0, "nothing is confirmed while another command holds the lock");
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...change }));
      });
      const r = await ordering;
      assert.equal(r.code, 1);
      assert.match(r.err, why);
      assert.equal(confirms(fake), 0);
    } finally {
      await fake.stop();
    }
  }
});

/** Waits until the saved checkout reaches a state. */
async function until(home: string, want: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    try {
      if (state(home, "checkout.json").state === want) return;
    } catch {
      // not written yet, or being replaced
    }
    await sleep(25);
  }
  throw new Error(`the checkout never became ${want}`);
}

test("a payment method changed while a quote is being prepared is not undone by that quote", async () => {
  const { fake, run, ok } = await filledCart({ prepareDelayMs: 900 });
  try {
    await ok("pay", "use", "card", "77");
    const slow = run("quote");
    await called(fake, "prepare_checkout");
    await ok("pay", "use", "wallet");
    const r = await slow;
    assert.equal(r.code, 1);
    assert.match(r.err, /changed while this quote was being prepared/);
    assert.match((await run("order", "--confirm")).err, /no prepared checkout/);
  } finally {
    await fake.stop();
  }
});

test("order shows the payment method that was quoted and refuses if the setting no longer matches it", async () => {
  const { fake, run, ok, home } = await filledCart();
  try {
    await ok("pay", "use", "card", "77");
    await ok("quote");
    await ok("pay", "use", "card", "77", "--split-wallet");
    assert.match(await ok("quote"), /pay with: card 77 \+ wallet/);
    assert.match(await ok("order"), /paid by card 77 \+ wallet/);
    assert.equal(JSON.parse(await ok("order", "--json")).payment.method, "card");
    writeFileSync(join(home, "production", "settings.json"), JSON.stringify({ ...state(home, "settings.json"), payment: { method: "wallet" } }));
    assert.match((await run("order", "--confirm")).err, /payment method changed since the quote/);
    const old = state(home, "checkout.json");
    delete old.payment; // a checkout saved before payment was recorded
    writeFileSync(join(home, "production", "checkout.json"), JSON.stringify(old));
    assert.match((await run("order", "--confirm")).err, /was made by an older version of chowdeck/);
    assert.equal(confirms(fake), 0);
  } finally {
    await fake.stop();
  }
});

test("cart clear waits while the command that is confirming is still running", async () => {
  const { fake, run, ok, home } = await filledCart();
  try {
    await ok("quote");
    const file = join(home, "production", "checkout.json");
    const confirmingBy = (pid: number) => writeFileSync(file, JSON.stringify({ ...state(home, "checkout.json"), state: "confirming", confirming_pid: pid, confirming_at: new Date().toISOString() }));
    confirmingBy(process.pid); // this test is running, as the confirming command would be
    assert.match((await run("cart", "clear")).err, /is still confirming an order/);
    assert.equal(state(home, "checkout.json").state, "confirming");
    confirmingBy(999999999); // that command has died
    assert.match(await ok("cart", "clear"), /the previous checkout was confirming/);
  } finally {
    await fake.stop();
  }
});

test("an order's result is logged but never written over a checkout that is no longer its own", async () => {
  const { fake, run, ok, home } = await filledCart({ confirmDelayMs: 1000 }); // under the tests' 1.5 s request timeout
  try {
    await ok("quote");
    const ordering = run("order", "--confirm");
    await sent(fake);
    // Stand in for a later order that has taken over the cart and checkout.
    const later = { ...state(home, "checkout.json"), checkout_id: "chk-later" };
    writeFileSync(join(home, "production", "checkout.json"), JSON.stringify(later));
    writeFileSync(join(home, "production", "cart.json"), JSON.stringify({ vendor_id: 501, items: [{ item_id: 303, quantity: 1 }], synced: [] }));
    assert.match((await ordering).out, /order id: ord-1/);
    assert.equal(state(home, "checkout.json").checkout_id, "chk-later");
    assert.equal(state(home, "checkout.json").state, "confirming");
    assert.equal(state(home, "cart.json").items.length, 1, "the later order's cart is kept");
    assert.match(readFileSync(join(home, "production", "orders.jsonl"), "utf8"), /"event":"confirmed","environment":"production","checkout_id":"chk-1"/);
  } finally {
    await fake.stop();
  }
});

/** Waits until the fake has received the confirmation. */
async function sent(fake: FakeChowdeck): Promise<void> {
  for (let n = 0; n < 400 && confirms(fake) === 0; n++) await sleep(10);
  assert.equal(confirms(fake), 1);
}

test("an order that was placed is still reported when it can't be logged or recorded on this computer", async () => {
  const unlogged = await filledCart({ confirmDelayMs: 1000 });
  try {
    await unlogged.ok("quote");
    const ordering = unlogged.run("order", "--confirm");
    await sent(unlogged.fake);
    const log = join(unlogged.home, "production", "orders.jsonl");
    rmSync(log);
    mkdirSync(log); // the log can no longer be written
    const r = await ordering;
    assert.match(r.out, /order id: ord-1/);
    assert.match(r.err, /warning: could not write the order log/);
    assert.equal(r.code, 0);
    assert.equal(state(unlogged.home, "checkout.json").state, "confirmed");
  } finally {
    await unlogged.fake.stop();
  }
  const unrecorded = await filledCart({ confirmDelayMs: 1000 });
  try {
    await unrecorded.ok("quote");
    const ordering = unrecorded.run("order", "--confirm");
    await sent(unrecorded.fake);
    const file = join(unrecorded.home, "production", "checkout.json");
    rmSync(file);
    mkdirSync(file); // the checkout can no longer be read or written
    const r = await ordering;
    assert.match(r.out, /order id: ord-1/);
    assert.match(r.err, /warning: could not record the result on this computer/);
    assert.doesNotMatch(r.err, /error:/);
    assert.match(readFileSync(join(unrecorded.home, "production", "orders.jsonl"), "utf8"), /"event":"confirmed"/);
  } finally {
    await unrecorded.fake.stop();
  }
});

test("an unknown outcome still says not to order again when it can't be logged", async () => {
  const { fake, run, ok, home } = await filledCart({ confirm: "hang" });
  try {
    await ok("quote");
    const ordering = run("order", "--confirm");
    await sent(fake);
    const log = join(home, "production", "orders.jsonl");
    rmSync(log);
    mkdirSync(log);
    const r = await ordering;
    assert.match(r.err, /warning: could not write the order log/);
    assert.match(r.err, /may or may not have been placed\. Do NOT order again/);
    assert.equal(state(home, "checkout.json").state, "unknown");
  } finally {
    await fake.stop();
  }
});

test("cart clear is not held up for ever by a confirmation dated in the future", async () => {
  const { fake, ok, home } = await filledCart();
  try {
    await ok("quote");
    const ahead = new Date(Date.now() + 600_000).toISOString(); // the clock was set back since
    writeFileSync(join(home, "production", "checkout.json"), JSON.stringify({ ...state(home, "checkout.json"), state: "confirming", confirming_pid: process.pid, confirming_at: ahead }));
    assert.match(await ok("cart", "clear"), /the previous checkout was confirming/);
  } finally {
    await fake.stop();
  }
});

test("a quote says so when Chowdeck's cart does not list the choices, and refuses choices it can't read", async () => {
  const bare = await filledCart({ cartReply: (items) => ({ id: "cart-1", items: items.map((i) => ({ item_id: i.item_id, type: i.type, quantity: i.quantity })) }) });
  try {
    const r = await bare.run("quote");
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /warning: Chowdeck's cart reply does not list the choices/);
  } finally {
    await bare.fake.stop();
  }
  const listed = await filledCart();
  try {
    assert.doesNotMatch((await listed.run("quote")).err, /warning/);
  } finally {
    await listed.fake.stop();
  }
  const odd = await filledCart({ cartReply: (items) => ({ id: "cart-1", items: items.map((i) => ({ ...i, modifiers: i.modifiers ? { 9: [92] } : undefined })) }) });
  try {
    const r = await odd.run("quote");
    assert.match(r.err, /choices in a form this CLI can't read\)\. If items were added in the Chowdeck app, remove them there and quote again; otherwise rerun with --json and report it/);
    assert.equal(odd.fake.calls.some((c) => c.name === "prepare_checkout"), false);
  } finally {
    await odd.fake.stop();
  }
});

/** Puts a folder where a state file was, so the file can be neither read nor replaced. */
function block(home: string, file: string): void {
  const path = join(home, "production", file);
  rmSync(path);
  mkdirSync(path);
  writeFileSync(join(path, "kept"), "");
}

test("when an unknown outcome can't be recorded, the warning does not suggest clearing the cart first", async () => {
  const { fake, run, ok, home } = await filledCart({ confirm: "hang" });
  try {
    await ok("quote");
    const ordering = run("order", "--confirm");
    await sent(fake);
    block(home, "checkout.json");
    const r = await ordering;
    assert.match(r.err, /warning: could not record the result on this computer/);
    assert.match(r.err, /Clear the cart only after you have checked in the Chowdeck app/);
    assert.doesNotMatch(r.err, /before the next order/);
    assert.match(r.err, /may or may not have been placed\. Do NOT order again/);
  } finally {
    await fake.stop();
  }
});

test("an order whose cart can't be emptied afterwards stays blocked, not ready to be ordered again", async () => {
  const { fake, run, ok, home } = await filledCart({ confirmDelayMs: 1000 });
  try {
    await ok("quote");
    const ordering = run("order", "--confirm");
    await sent(fake);
    block(home, "cart.json");
    const r = await ordering;
    assert.match(r.out, /order id: ord-1/);
    assert.match(r.err, /warning: could not record the result on this computer.*before the next order/);
    assert.equal(state(home, "checkout.json").state, "confirming");
  } finally {
    await fake.stop();
  }
});

test("choices listed only on a packaging line do not count as checked", async () => {
  const { fake, run } = await filledCart({
    cartReply: (items) => ({ id: "cart-1", items: [...items.map((i) => ({ item_id: i.item_id, type: i.type, quantity: i.quantity })), { item_id: 44899, type: "container", quantity: 1, modifiers: [] }, { item_id: 300, type: "menu", quantity: 0, modifiers: [] }] }),
  });
  try {
    const r = await run("quote");
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /warning: Chowdeck's cart reply does not list the choices/);
  } finally {
    await fake.stop();
  }
});

test("an order with no order id does not point to a log that could not be written", async () => {
  const { fake, run, ok, home } = await filledCart({ confirm: "noOrderId", confirmDelayMs: 1000 });
  try {
    await ok("quote");
    const ordering = run("order", "--confirm");
    await sent(fake);
    block(home, "orders.jsonl");
    const r = await ordering;
    assert.match(r.out, /^ordered /);
    assert.match(r.out, /no recognisable order id; find the order in the Chowdeck app/);
    assert.doesNotMatch(r.out, /chowdeck history/);
  } finally {
    await fake.stop();
  }
});

test("a cart cleared before the confirmation is sent stops the order, and once sent the wait starts afresh", async () => {
  const aged = (home: string) => {
    const file = join(home, "production", "checkout.json");
    // Stand in for a command that has waited more than two minutes to send (sign-in lock, slow network).
    writeFileSync(file, JSON.stringify({ ...state(home, "checkout.json"), confirming_at: new Date(Date.now() - 600_000).toISOString() }));
  };
  const cleared = await filledCart({ initDelayMs: 1200 }); // time for `cart clear` to run meanwhile
  try {
    await cleared.ok("quote");
    const ordering = cleared.run("order", "--confirm");
    await until(cleared.home, "confirming");
    aged(cleared.home);
    await cleared.ok("cart", "clear");
    const r = await ordering;
    assert.equal(r.code, 1);
    assert.match(r.err, /cleared or changed before the confirmation was sent; nothing was ordered/);
    assert.equal(confirms(cleared.fake), 0);
  } finally {
    await cleared.fake.stop();
  }
  const kept = await filledCart({ initDelayMs: 700, confirmDelayMs: 700 });
  try {
    await kept.ok("quote");
    const ordering = kept.run("order", "--confirm");
    await until(kept.home, "confirming");
    aged(kept.home);
    await sent(kept.fake);
    assert.match((await kept.run("cart", "clear")).err, /is still confirming an order/);
    assert.match((await ordering).out, /order id: ord-1/);
  } finally {
    await kept.fake.stop();
  }
});

test("when the attempt can't be logged before sending, nothing is sent and the quote can still be ordered", async () => {
  const { fake, run, ok, home } = await filledCart();
  try {
    await ok("quote");
    const log = join(home, "production", "orders.jsonl");
    mkdirSync(log); // nothing has been logged yet; now nothing can be
    const r = await run("order", "--confirm");
    assert.equal(r.code, 1);
    assert.match(r.err, /could not write the order log .*nothing was ordered/);
    assert.equal(confirms(fake), 0);
    assert.equal(state(home, "checkout.json").state, "prepared");
    rmSync(log, { recursive: true });
    assert.match(await ok("order", "--confirm"), /order id: ord-1/);
  } finally {
    await fake.stop();
  }
});

test("two quotes at once run one after the other", async () => {
  const { fake, run, ok } = await filledCart({ prepareDelayMs: 600 });
  try {
    const first = run("quote");
    await called(fake, "prepare_checkout");
    const second = run("quote");
    // Interleaved, the second would sync its cart under the first's quote and one of them would be thrown away.
    assert.equal((await first).code, 0);
    const later = await second;
    assert.equal(later.code, 0, later.err);
    const names = fake.calls.map((c) => c.name).filter((n) => /cart|prepare/.test(n));
    assert.deepEqual(names, ["get_cart", "create_cart", "prepare_checkout", "get_cart", "update_cart", "prepare_checkout"]);
    assert.match(await ok("order"), /DRY RUN/);
  } finally {
    await fake.stop();
  }
});

test("every list of lines in Chowdeck's cart reply is checked, and packaging lines are shown", async () => {
  const two = await filledCart({ cartReply: (items) => ({ id: "cart-1", items, cart: { items: [...items, { item_id: 999, type: "menu", quantity: 4 }] } }) });
  try {
    assert.match((await two.run("quote")).err, /does not match this cart \(item 999: 0 here, 4 on Chowdeck\)/);
    assert.equal(two.fake.calls.some((c) => c.name === "prepare_checkout"), false);
  } finally {
    await two.fake.stop();
  }
  const usual = await filledCart();
  try {
    const out = await usual.ok("quote");
    assert.match(out, /packaging added by Chowdeck: 1 line \(its cost is in the total\)/);
    assert.equal(JSON.parse(await usual.ok("quote", "--json")).packaging_lines, 1);
  } finally {
    await usual.fake.stop();
  }
  // Packaging named in only one of the lists is still counted.
  const second = await filledCart({ cartReply: (items) => ({ id: "cart-1", items, cart: { items: [...items, { item_id: 44899, type: "container", quantity: 1 }] } }) });
  try {
    assert.equal(JSON.parse(await second.ok("quote", "--json")).packaging_lines, 1);
  } finally {
    await second.fake.stop();
  }
});

test("a result is never written over another command's confirmation of the same checkout", async () => {
  const taken = await filledCart({ confirmDelayMs: 1000 });
  try {
    await taken.ok("quote");
    const ordering = taken.run("order", "--confirm");
    await sent(taken.fake);
    // Stand in for another command that has since marked the same checkout as its own.
    const theirs = { ...state(taken.home, "checkout.json"), confirming_pid: process.pid };
    writeFileSync(join(taken.home, "production", "checkout.json"), JSON.stringify(theirs));
    assert.match((await ordering).out, /order id: ord-1/);
    assert.deepEqual(state(taken.home, "checkout.json"), theirs);
  } finally {
    await taken.fake.stop();
  }
  const early = await filledCart();
  try {
    await early.ok("quote");
    early.fake.opts.initDelayMs = 1200;
    const ordering = early.run("order", "--confirm");
    await until(early.home, "confirming");
    const theirs = { ...state(early.home, "checkout.json"), confirming_pid: process.pid };
    writeFileSync(join(early.home, "production", "checkout.json"), JSON.stringify(theirs));
    const r = await ordering;
    assert.match(r.err, /cleared or changed before the confirmation was sent; nothing was ordered/);
    assert.equal(confirms(early.fake), 0);
    assert.deepEqual(state(early.home, "checkout.json"), theirs, "the other command's mark is left alone");
  } finally {
    await early.fake.stop();
  }
});

test("a quote that expires while the command signs in is not sent, and is a definite failure", async () => {
  const { fake, runWith, ok, home } = await filledCart();
  try {
    fake.opts.expiresAt = new Date(Date.now() + 23_000).toISOString(); // 8 s before it counts as expired
    await ok("quote");
    fake.opts.initDelayMs = 9000;
    const r = await runWith({ CHOWDECK_TIMEOUT_MS: "20000" }, "order", "--confirm");
    assert.match(readFileSync(join(home, "production", "orders.jsonl"), "utf8"), /confirm_attempt/, "it was still valid when the command started");
    assert.match(r.err, /the quote has expired; run `chowdeck quote` again\. No order was confirmed/);
    assert.equal(confirms(fake), 0);
    assert.equal(state(home, "checkout.json").state, "failed");
  } finally {
    await fake.stop();
  }
});

test("cart clear waits at least as long as a request may take", async () => {
  const { fake, runWith, ok, home } = await filledCart();
  try {
    await ok("quote");
    const sentAt = new Date(Date.now() - 150_000).toISOString(); // over two minutes ago
    writeFileSync(join(home, "production", "checkout.json"), JSON.stringify({ ...state(home, "checkout.json"), state: "confirming", confirming_pid: process.pid, confirming_at: sentAt }));
    assert.match((await runWith({ CHOWDECK_TIMEOUT_MS: "200000" }, "cart", "clear")).err, /is still confirming an order/);
    assert.match(await ok("cart", "clear"), /the previous checkout was confirming/);
  } finally {
    await fake.stop();
  }
});

test("tools lists what the server offers", async () => {
  const { fake, ok } = await setup();
  try {
    assert.match(await ok("tools"), /get_vendor_catalog\nconfirm_checkout/);
    assert.equal(JSON.parse(await ok("tools", "--json")).length, 2);
  } finally {
    await fake.stop();
  }
});

test("search --products lists each vendor's matching products", async () => {
  const { fake, ok } = await setup();
  try {
    await ok("address", "use", "11");
    assert.match(await ok("search", "water", "--products"), /501  Mama Put[^\n]*\n    302  Water/);
    assert.equal(fake.calls.at(-1)?.name, "search_products");
  } finally {
    await fake.stop();
  }
});

test("status shows the order and its payment, and timeline its steps", async () => {
  const { fake, ok } = await setup({ hostile: true });
  try {
    const status = await ok("status", "ord-1");
    assert.match(status, /order ord-1: preparing\ntotal: ₦9,900(\.00)?\npayment: paid/);
    const timeline = await ok("timeline", "ord-1");
    assert.match(timeline, /2026-12-22T12:00:00Z  Order placed/);
    assert.match(timeline, /\(upcoming\)  On the way/);
    assert.doesNotMatch(timeline, CONTROLS);
    assert.deepEqual(JSON.parse(await ok("timeline", "ord-empty", "--json")).data, []);
  } finally {
    await fake.stop();
  }
});

test("vouchers are listed with value, expiry and whether they need an answer, and claimed only by code", async () => {
  const { fake, run, ok } = await setup({ hostile: true });
  try {
    const listed = await ok("vouchers");
    assert.match(listed, /WELCOME  Welcome gift.*₦500.*expires 2027-01-31  \(needs an answer\)/);
    assert.doesNotMatch(listed, CONTROLS);
    assert.match(await ok("vouchers", "balances"), /Welcome gift/);
    assert.match(await ok("vouchers", "claim", "WELCOME", "--answer", "Rex"), /claimed voucher WELCOME/);
    assert.deepEqual(fake.calls.at(-1), { name: "claim_voucher", args: { code: "WELCOME", currency: "NGN", security_answer: "Rex" } });
    await ok("vouchers", "claim", "WELCOME");
    assert.equal("security_answer" in fake.calls.at(-1)!.args, false, "no answer is invented");
    const bad = await run("vouchers", "claim", "NOPE");
    assert.equal(bad.code, 1);
    assert.match(bad.err, /claim_voucher failed: No such voucher/);
  } finally {
    await fake.stop();
  }
  const none = await setup({ noVouchers: true });
  try {
    assert.match(await none.ok("vouchers", "list"), /no vouchers available/);
    assert.match(await none.ok("vouchers", "balances"), /no voucher balances/);
  } finally {
    await none.fake.stop();
  }
});

test("address list marks the current one, and address use refuses one that is not saved", async () => {
  const { fake, run, ok } = await setup();
  try {
    assert.doesNotMatch(await ok("address", "list"), /\(current\)/);
    assert.match((await run("address", "use", "99")).err, /address 99 is not one of your saved addresses/);
    await ok("address", "use", "11");
    assert.match(await ok("address"), /11  Home  Lekki, Lagos  \(current\)/);
  } finally {
    await fake.stop();
  }
});

test("address search lists places, and address add is a dry run until confirmed", async () => {
  const { fake, run, ok, home } = await filledCart({ hostile: true });
  try {
    const found = await ok("address", "search", "test street");
    assert.match(found, /place-1  12 Test Street, Yaba/);
    assert.doesNotMatch(found, CONTROLS);
    assert.match(await ok("address", "search", "nowhere"), /no matches/);

    await ok("quote");
    const dry = await ok("address", "add", "place-1", "--name", "Office", "--house-number", "12", "--floor", "3", "--direction", "Blue gate", "--tag", "work");
    assert.match(dry, /DRY RUN: would save address Office: 12 Test Street, Lagos, Lagos, Nigeria\nRe-run with --confirm/);
    assert.equal(fake.calls.some((c) => c.name === "save_address"), false);
    assert.equal(state(home, "checkout.json").state, "prepared", "a dry run leaves the quote alone");

    assert.match(await ok("address", "add", "place-1", "--name", "Office", "--house-number", "12", "--floor", "3", "--direction", "Blue gate", "--tag", "work", "--confirm"), /saved address Office: .* \(12\), now the delivery address/);
    assert.deepEqual(fake.calls.at(-1), {
      name: "save_address",
      args: { street: "12 Test Street", city: "Lagos", state: "Lagos", country: "Nigeria", latitude: 6.5, longitude: 3.4, pretty_name: "Office", confirmed: true, house_number: "12", floor: "3", direction: "Blue gate", tag: "work" },
    });
    const config = JSON.parse(await ok("config", "--json"));
    assert.equal(config.address_id, 12);
    assert.equal(config.address_label, "Office");
    assert.match((await run("order", "--confirm")).err, /no prepared checkout/, "the quote was for the old address");

    const partial = await run("address", "add", "place-partial", "--name", "Half", "--confirm");
    assert.match(partial.err, /could not read state, country, latitude, longitude from Chowdeck's resolved address/);
    assert.equal(fake.calls.filter((c) => c.name === "save_address").length, 1);
  } finally {
    await fake.stop();
  }
});

test("an address saved without an id in the reply does not become the delivery address", async () => {
  const { fake, ok } = await setup({ saveWithoutId: true });
  try {
    await ok("address", "use", "11");
    const saved = await ok("address", "add", "place-1", "--name", "Office", "--confirm");
    assert.match(saved, /saved address Office/);
    assert.doesNotMatch(saved, /now the delivery address/);
    assert.equal(JSON.parse(await ok("config", "--json")).address_id, 11);
  } finally {
    await fake.stop();
  }
});

test("an address can't be saved while an order's outcome is unknown", async () => {
  const { fake, run, ok } = await filledCart({ confirm: "hang" });
  try {
    await ok("quote");
    await run("order", "--confirm");
    assert.match((await run("address", "add", "place-1", "--name", "Office", "--confirm")).err, /unknown outcome/);
    assert.equal(fake.calls.some((c) => c.name === "save_address"), false);
  } finally {
    await fake.stop();
  }
});

for (const checkoutFault of ["noId", "badFingerprint"] as const) {
  test(`a checkout reply that can't be confirmed later (${checkoutFault}) is refused, and nothing is saved`, async () => {
    const { fake, run, ok, home } = await filledCart({ checkoutFault });
    try {
      const r = await run("quote");
      assert.equal(r.code, 1);
      assert.match(r.err, /missing checkout_id or a valid quote fingerprint; rerun with --json and report it/);
      assert.equal(existsSync(join(home, "production", "checkout.json")), false);
      assert.match((await run("order", "--confirm")).err, /no prepared checkout/);
      assert.equal(confirms(fake), 0);
      assert.match((await run("quote", "--json")).err, /"quote":/, "with --json the reply is shown for the report");
      assert.match(await ok("cart", "show"), /Jollof/i);
    } finally {
      await fake.stop();
    }
  });
}

test("search shows whether each vendor is open, and passes the vendor type on", async () => {
  const { fake, ok } = await setup({
    vendors: [
      { id: 1, name: "Night Owl", is_open: false, opening_time_text: "Opens 9pm", currency: "GHS", delivery_price: 1500 },
      { id: 2, name: "Shut Shop", is_open: false },
      { id: 3, name: "Rained Off", is_open: true, is_temporarily_unavailable: true },
      { id: 4, name: "Mystery" },
      { id: 5, name: "Free Ride", is_open: true, delivery_price: 0, minimum_order_amount: 0, minimum_delivery_time: 10 },
    ],
  });
  try {
    await ok("address", "use", "11");
    const out = await ok("search", "food", "--type", "pharmacy");
    assert.equal(fake.calls.at(-1)?.args.vendor_type, "pharmacy");
    assert.match(out, /1  Night Owl  closed \(Opens 9pm\)\n    delivery GH₵15(\.00)?\n/);
    assert.match(out, /2  Shut Shop  closed\n/);
    assert.match(out, /3  Rained Off  unavailable\n/, "unavailable wins over open");
    assert.match(out, /4  Mystery\n/, "nothing is claimed about a vendor that does not say");
    assert.match(out, /5  Free Ride  open\n    delivery ₦0(\.00)?\n$/, "free delivery is shown; no minimum order and half a time range are not");
    await ok("search", "food");
    assert.equal("vendor_type" in fake.calls.at(-1)!.args, false);
  } finally {
    await fake.stop();
  }
  const none = await setup({ vendors: [] });
  try {
    await none.ok("address", "use", "11");
    assert.match(await none.ok("search", "nothing"), /^no results\n$/);
  } finally {
    await none.fake.stop();
  }
});

test("menu passes the category and page on, says when there is more, and refuses a page that is not a number", async () => {
  const { fake, run, ok } = await setup({ pageSize: 2 });
  try {
    const first = await ok("menu", "501", "--category", "7");
    assert.deepEqual(fake.calls.at(-1)?.args, { vendor_id: 501, per_page: 50, menu_category_id: 7 });
    assert.match(first, /\(more items: use --page\)/);
    const last = await ok("menu", "501", "--page", "3");
    assert.equal(fake.calls.at(-1)?.args.page, 3);
    assert.match(last, /305  Birthday cake/);
    assert.doesNotMatch(last, /more items/);
    const calls = fake.calls.length;
    for (const page of ["0", "1.5", "two", "", "1e2", " 2"]) assert.match((await run("menu", "501", "--page", page)).err, /--page must be a whole number, 1 or more/, page);
    assert.match((await run("menu", "501", "--page", "-1")).err, /^error: /, "a negative page never reaches Chowdeck either");
    assert.equal(fake.calls.length, calls, "nothing was asked of Chowdeck");
  } finally {
    await fake.stop();
  }
  const empty = await setup({ emptyCatalog: true });
  try {
    assert.match(await empty.ok("menu", "501"), /^no in-stock items\n$/);
    assert.match((await empty.run("item", "501", "301")).err, /item 301 is not in vendor 501's in-stock catalog/);
    assert.match((await empty.run("cart", "add", "501", "301")).err, /item 301 is not in vendor 501's in-stock catalog/);
  } finally {
    await empty.fake.stop();
  }
});

test("item says when there is nothing to choose, and shows a discounted price", async () => {
  const { fake, ok } = await setup();
  try {
    const water = await ok("item", "501", "302");
    assert.match(water, /^302  Water  ₦500(\.00)?\nno option groups: add it as it is\n$/);
    assert.match(await ok("item", "501", "303"), /^303  Meat pie  ₦900/, "the discounted price is the one charged");
  } finally {
    await fake.stop();
  }
});

test("cart add accepts only a whole quantity from 1 to 50, and the cart shows what was added", async () => {
  const { fake, run, ok } = await setup();
  try {
    assert.match(await ok("cart", "show"), /^the cart is empty\n$/);
    for (const qty of ["0", "51", "1.5", "two", "1e9", ""]) {
      const r = await run("cart", "add", "501", "302", qty);
      assert.equal(r.code, 1, qty);
      assert.match(r.err, /QTY must be 1 to 50/, qty);
    }
    assert.equal((await run("cart", "add", "501", "302", "-2")).code, 1);
    assert.equal(fake.calls.length, 0, "a bad quantity is refused before the menu is read");
    assert.match((await run("cart", "add", "501")).err, /usage: chowdeck cart add VENDOR_ID ITEM_ID/);
    const added = await ok("cart", "add", "501", "302", "50");
    assert.match(added, /added 50x Water\nvendor: 501\n  1\. 50x Water/);
    assert.match((await run("cart", "add", "501", "302", "1")).err, /at most 50 of one item/, "50 already in the cart is the most");
    assert.match((await run("cart", "add", "777", "302")).err, /another vendor/);
    for (const line of ["0", "2", "x", "1.5"]) assert.match((await run("cart", "remove", line)).err, /usage: chowdeck cart remove LINE/, line);
    assert.match((await run("cart", "remove")).err, /usage: chowdeck cart remove LINE/);
    assert.match(await ok("cart", "remove", "1"), /the cart is empty/);
    assert.match((await run("cart", "sell")).err, /usage: chowdeck cart add \| show \| remove LINE \| clear \| note/);
    assert.match((await run("quote")).err, /no delivery address/);
    await ok("address", "use", "11");
    assert.match((await run("quote")).err, /the cart is empty/);
  } finally {
    await fake.stop();
  }
});

test("a pack name is kept with its line and sent to Chowdeck", async () => {
  const { fake, ok, home } = await setup();
  try {
    await ok("address", "use", "11");
    await ok("cart", "add", "501", "302", "1", "--pack", "Ada");
    await ok("cart", "add", "501", "302", "2", "--pack", "Bola");
    await ok("cart", "add", "501", "302", "1", "--pack", "Ada");
    const items = state(home, "cart.json").items as { quantity: number; pack_reference?: string }[];
    assert.deepEqual(items.map((i) => [i.pack_reference, i.quantity]), [["Ada", 2], ["Bola", 2]], "the same item in the same pack is one line");
    await ok("quote");
    const sent = fake.calls.find((c) => c.name === "create_cart")!.args.items as { pack_reference?: string; quantity: number }[];
    assert.deepEqual(sent.map((i) => [i.pack_reference, i.quantity]), [["Ada", 2], ["Bola", 2]]);
  } finally {
    await fake.stop();
  }
});

test("cart notes are kept one at a time, and a change to them drops the quote", async () => {
  const { fake, run, ok, home } = await filledCart();
  try {
    assert.match(await ok("cart", "note", "--vendor", "No pepper"), /notes saved\nvendor: No pepper\ndelivery: \n/);
    await ok("quote");
    assert.match(await ok("cart", "note", "--delivery", "Gate 2"), /vendor: No pepper\ndelivery: Gate 2/);
    assert.match((await run("order", "--confirm")).err, /no prepared checkout/, "the quote was for the old notes");
    assert.equal(state(home, "cart.json").vendor_note, "No pepper");
    await ok("quote");
    const sent = fake.calls.filter((c) => c.name === "update_cart").at(-1)!.args;
    assert.equal(sent.customer_vendor_note, "No pepper");
    assert.equal(sent.customer_delivery_note, "Gate 2");
  } finally {
    await fake.stop();
  }
});

test("status shows a delivery PIN when there is one, and says so when the status or payment is not known", async () => {
  const pinned = await setup({ orderStatus: { order_status: "delivered", amount: 120000, currency: "GHS", delivery_pin: "4821" }, paymentStatusFails: true });
  try {
    const out = await pinned.ok("status", "77");
    assert.match(out, /^order 77: delivered\ntotal: GH₵1,200(\.00)?\ndelivery PIN: 4821\npayment: get_checkout_status failed: No checkout for this order\n$/);
    assert.equal(pinned.fake.calls[0]?.args.order_id, 77, "a numeric id is sent as a number");
    const json = JSON.parse(await pinned.ok("status", "77", "--json"));
    assert.match(json.payment.error, /No checkout for this order/);
  } finally {
    await pinned.fake.stop();
  }
  const bare = await setup({ orderStatus: { total: "a lot" } });
  try {
    assert.match(await bare.ok("status", "ord-9"), /^order ord-9: unknown status\npayment: paid\n$/, "a total that is not a number is not shown as money");
  } finally {
    await bare.fake.stop();
  }
});

test("pay options asks about the quoted total, else the cart's estimate, else the amount given", async () => {
  const { fake, run, ok, home } = await setup({ paymentOptions: [{ type: "wallet", pretty_name: "Chowdeck wallet" }, { method: "card", id: "pm_9", masked_label: "Visa ending 4242" }] });
  try {
    const amount = () => fake.calls.filter((c) => c.name === "get_payment_options").at(-1)!.args.amount;
    assert.match((await run("pay", "options")).err, /add something to the cart first, or pass --amount/);
    const listed = await ok("pay", "options", "--amount", "2500");
    assert.equal(amount(), 250000);
    assert.match(listed, /wallet    Chowdeck wallet\n  card  pm_9  Visa ending 4242\nchoose with:/);
    for (const bad of ["", "abc", "1,000"]) assert.match((await run("pay", "options", "--amount", bad)).err, /--amount must be a non-negative amount/, bad);
    assert.equal((await run("pay", "options", "--amount", "-5")).code, 1);
    assert.equal(fake.calls.filter((c) => c.name === "get_payment_options").length, 1, "none of those was sent");

    await ok("address", "use", "11");
    await ok("cart", "add", "501", "302", "2");
    await ok("pay", "options");
    assert.equal(amount(), 100000, "two waters, before fees");
    await ok("quote");
    await ok("pay", "options");
    assert.equal(amount(), state(home, "checkout.json").total_minor, "the quoted total");
    assert.ok((amount() as number) > 100000, "which includes the fees");
    assert.match((await run("pay", "sell")).err, /usage: chowdeck pay options/);
  } finally {
    await fake.stop();
  }
  const none = await setup({ paymentOptions: [] });
  try {
    assert.match(await none.ok("pay", "options", "--amount", "100"), /"status": "success"/, "with nothing to list, the reply is shown as it came");
  } finally {
    await none.fake.stop();
  }
});

test("order says what happened to the last checkout: already ordered, or failed", async () => {
  const placed = await filledCart();
  try {
    await placed.ok("quote");
    await placed.ok("order", "--confirm");
    assert.match((await placed.run("order", "--confirm")).err, /this checkout was already ordered \(order ord-1\)/);
    assert.match((await placed.run("order")).err, /already ordered/);
    assert.equal(confirms(placed.fake), 1);
  } finally {
    await placed.fake.stop();
  }
  const noId = await filledCart({ confirm: "noOrderId" });
  try {
    await noId.ok("quote");
    assert.match(await noId.ok("order", "--confirm"), /no recognisable order id; the full reply is in `chowdeck history --json`/);
    assert.match((await noId.run("order", "--confirm")).err, /already ordered \(order id unknown\)/);
    assert.equal(confirms(noId.fake), 1);
  } finally {
    await noId.fake.stop();
  }
  const declined = await filledCart({ confirm: "fail" });
  try {
    await declined.ok("quote");
    await declined.run("order", "--confirm");
    const again = await declined.run("order", "--confirm");
    assert.match(again.err, /the last confirmation failed \(confirm_checkout failed: Payment declined\); run `chowdeck quote` again/);
    assert.equal(confirms(declined.fake), 1, "a failed checkout is not sent again");
  } finally {
    await declined.fake.stop();
  }
});

test("a cart reply with no cart id is refused before anything is priced", async () => {
  const { fake, run } = await filledCart({ cartReply: (items) => ({ items }) });
  try {
    assert.match((await run("quote")).err, /cart reply has no recognisable cart id; rerun with --json and report it/);
    assert.equal(fake.calls.some((c) => c.name === "prepare_checkout"), false);
  } finally {
    await fake.stop();
  }
});

test("whoami --json and history show what is recorded, without the tokens", async () => {
  const { fake, ok, home } = await filledCart();
  try {
    await ok("quote");
    await ok("order", "--confirm");
    const history = await ok("history");
    assert.match(history, /confirm_attempt  ₦[\d,.]+\n.*confirmed  order ord-1  ₦[\d,.]+/);
    const log = join(home, "production", "orders.jsonl");
    appendFileSync(log, "not json\n[1]\n");
    assert.match(await ok("history"), /\(2 damaged lines in the log could not be read\)/);
    const now = Date.now();
    await new Session(join(home, "production"), null).save({ access_token: "ACCESS-SECRET", refresh_token: "REFRESH-SECRET", expires_at: now + 3_600_000, issued_at: now, scope: "cart:write" });
    const who = await ok("whoami", "--json");
    assert.equal(JSON.parse(who).signed_in, true);
    assert.equal(JSON.parse(who).environment, "production");
    assert.doesNotMatch(who + (await ok("whoami")), /ACCESS-SECRET|REFRESH-SECRET/);
  } finally {
    await fake.stop();
  }
});

test("skill install takes a project or a folder, not both, and no other word", async () => {
  const { fake, run } = await setup();
  try {
    assert.match((await run("skill", "install", "--project", "--dir", "x")).err, /usage: chowdeck skill \[install \[--project \| --dir PATH\]\]/);
    assert.match((await run("skill", "remove")).err, /usage: chowdeck skill/);
    assert.equal(fake.calls.length, 0);
  } finally {
    await fake.stop();
  }
});
