import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { accessSync, constants, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { FakeChowdeck, type FakeOptions } from "./testing/fakeChowdeck.js";

const CLI = fileURLToPath(new URL("./cli.js", import.meta.url));

async function setup(opts: FakeOptions = {}) {
  const fake = await new FakeChowdeck(opts).start();
  const home = mkdtempSync(join(tmpdir(), "chowdeck-cli-"));
  const run = (...args: string[]) =>
    new Promise<{ code: number; out: string; err: string }>((resolve) => {
      execFile(
        process.execPath,
        [CLI, ...args],
        { env: { ...process.env, CHOWDECK_HOME: home, CHOWDECK_KEYCHAIN: "off", CHOWDECK_MCP_URL: `${fake.base}/mcp`, CHOWDECK_ACCESS_TOKEN: process.env.CHOWDECK_TEST_NO_TOKEN ? "" : "at1", CHOWDECK_TIMEOUT_MS: "1500" } },
        (err, out, errOut) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out, err: errOut }),
      );
    });
  const ok = async (...args: string[]) => {
    const r = await run(...args);
    assert.equal(r.code, 0, `chowdeck ${args.join(" ")} failed: ${r.err}`);
    return r.out;
  };
  return { fake, run, ok };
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
    assert.match((await run("quote")).err, /has 3 item lines but this cart has 2/);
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
    const dir = mkdtempSync(join(tmpdir(), "chowdeck-skill-"));
    for (let i = 0; i < 2; i++) await ok("skill", "install", "--dir", dir); // reinstalling updates it
    assert.equal(readFileSync(join(dir, "chowdeck", "SKILL.md"), "utf8").trim(), skill.trim());
    assert.match((await run("skill", "remove")).err, /usage: chowdeck skill/);
    assert.equal(fake.calls.length, 0);
  } finally {
    await fake.stop();
  }
});
