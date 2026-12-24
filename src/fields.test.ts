import assert from "node:assert/strict";
import { test } from "node:test";
import { available, clean, cleanLines, expiryMs, get, groupOptions, idArg, groupRule, list, modifierGroups, name, packaging, pick, price, quoteTotal, safeJson, text } from "./fields.js";

test("get follows a dotted path and stops at anything that isn't an object", () => {
  assert.equal(get({ a: { b: { c: 3 } } }, "a.b.c"), 3);
  assert.equal(get({ a: null }, "a.b"), undefined);
  assert.equal(get({ a: "text" }, "a.length"), undefined);
  assert.equal(get(undefined, "a"), undefined);
});

test("pick returns the first value that is present, skipping null and empty text", () => {
  assert.equal(pick({ a: null, b: "", c: 0, d: "x" }, "a", "b", "c", "d"), 0);
  assert.equal(pick({ a: false }, "a", "b"), false);
  assert.equal(pick({}, "a", "b"), undefined);
});

test("text and name never print undefined or null", () => {
  assert.equal(text(undefined), "");
  assert.equal(text(null), "");
  assert.equal(text(42), "42");
  assert.equal(name({ pretty_name: "Home" }), "Home");
  assert.equal(name({ name: "Jollof", title: "Other" }), "Jollof");
  assert.equal(name({}), "");
});

test("list reads the payload's data by default and is empty when there is no list", () => {
  assert.deepEqual(list({ data: [{ id: 1 }] }), [{ id: 1 }]);
  assert.deepEqual(list({ data: { items: [{ id: 2 }] } }), [{ id: 2 }]);
  assert.deepEqual(list({ data: { timeline: [{ id: 3 }] } }, "data", "data.timeline"), [{ id: 3 }]);
  assert.deepEqual(list({ data: "nope" }), []);
});

test("an item costs its discounted price only when that is lower", () => {
  assert.equal(price({ price: 120000, discount_price: 90000 }), 90000);
  assert.equal(price({ price: 120000, discount_price: 120000 }), 120000);
  assert.equal(price({ price: 120000, discount_price: 150000 }), 120000);
  assert.equal(price({ price: 120000 }), 120000);
});

test("a price that isn't a whole, non-negative number is not a price", () => {
  assert.equal(price({ price: "1200" }), undefined);
  assert.equal(price({ price: 12.5 }), undefined);
  assert.equal(price({ price: -100 }), undefined);
  assert.equal(price({}), undefined);
});

test("packaging is reported only when the vendor charges for it", () => {
  assert.deepEqual(packaging({ container_name: "Take-away pack", container_price: 20000 }), { name: "Take-away pack", minor: 20000 });
  assert.deepEqual(packaging({ container_name: null, container_price: 20000 }), { name: "packaging", minor: 20000 });
  assert.equal(packaging({ container_name: "Pack", container_price: 0 }), null);
  assert.equal(packaging({ container_name: "Pack", container_price: null }), null);
});

test("anything sold out, inactive or unpublished is unavailable", () => {
  assert.equal(available({ in_stock: true, is_active: true, is_published: true }), true);
  assert.equal(available({}), true);
  assert.equal(available({ in_stock: false }), false);
  assert.equal(available({ is_active: false }), false);
  assert.equal(available({ is_published: false }), false);
});

test("unpublished option groups are hidden; a group's options are its items", () => {
  const item = { modifiers: [{ id: 1, is_published: true, items: [{ id: 10 }] }, { id: 2, is_published: false, items: [] }, { id: 3, items: [] }] };
  assert.deepEqual(modifierGroups(item).map((g) => g.id), [1, 3]);
  assert.deepEqual(groupOptions(modifierGroups(item)[0]), [{ id: 10 }]);
  assert.deepEqual(modifierGroups({}), []);
});

test("a group is required when its minimum selection is at least one", () => {
  assert.deepEqual(groupRule({ minimum_selection: 1, maximum_selection: 1 }), { min: 1, max: 1 });
  assert.deepEqual(groupRule({ minimum_selection: 0, maximum_selection: 5 }), { min: 0, max: 5 });
  assert.deepEqual(groupRule({ minimum_selection: 2, maximum_selection: 0 }), { min: 2, max: undefined });
  assert.deepEqual(groupRule({}), { min: 0, max: undefined });
});

test("the payable total must be a whole, non-negative number of minor units", () => {
  assert.equal(quoteTotal({ amounts: { payable: "500" } }), null);
  assert.equal(quoteTotal({ amounts: { payable: -1 } }), null);
  assert.equal(quoteTotal({ amounts: { payable: 12.5 } }), null);
  assert.equal(quoteTotal({ amounts: { payable: null } }), null);
  assert.equal(quoteTotal({}), null);
  assert.equal(quoteTotal(null), null);
  assert.deepEqual(quoteTotal({ amounts: { payable: 0 } }), { minor: 0, key: "amounts.payable" });
});

test("a total inside amounts wins over one beside it, and parts of the price never count as the total", () => {
  assert.deepEqual(quoteTotal({ total: 100, amounts: { total: 900 } }), { minor: 900, key: "amounts.total" });
  assert.deepEqual(quoteTotal({ payable: 700 }), { minor: 700, key: "payable" });
  assert.equal(quoteTotal({ amounts: { subtotal: 100, delivery_fee: 50, service_fee: 20, discount: 10 } }), null);
});

test("text from Chowdeck is stripped of anything a terminal would act on", () => {
  assert.equal(clean("Water\x1b[8m\u009b2K\u202e\nto pay: free"), "Water [8m 2K to pay: free");
  assert.equal(text("a\tb\u2028c\u200fd\u007f"), "a b cd ");
  assert.equal(text(301), "301");
  assert.equal(cleanLines("one\ntwo\x07"), "one\ntwo ");
  const json = safeJson({ name: "x\u202ey\u009b\x1b" });
  assert.equal(json.includes("\u202e") || json.includes("\u009b") || json.includes("\x1b"), false);
  assert.deepEqual(JSON.parse(json), { name: "x\u202ey\u009b\x1b" });
});

test("a quote's expiry is read only from a full timestamp with a time zone", () => {
  assert.equal(expiryMs("2026-12-22T17:03:00Z"), Date.UTC(2026, 11, 22, 17, 3));
  assert.equal(expiryMs("2026-12-22T18:03:00.500+01:00"), Date.UTC(2026, 11, 22, 17, 3, 0, 500));
  for (const bad of ["2026-12-22T17:03:00", "2026-12-22", "soon", "", 1798000000000, null, undefined]) assert.equal(expiryMs(bad), null, String(bad));
});

test("a total that is present but not a valid amount stops the search instead of falling through to another field", () => {
  assert.equal(quoteTotal({ amounts: { payable: "820000", total: 700000 } }), null);
  assert.equal(quoteTotal({ payable: -5, amounts: { total: 700000 } }), null);
});

test("a field that says what is payable wins over a general total, wherever each is", () => {
  assert.deepEqual(quoteTotal({ payable: 500, amounts: { total: 900 } }), { minor: 500, key: "payable" });
  assert.deepEqual(quoteTotal({ amounts: { payable: 500, total: 900 } }), { minor: 500, key: "amounts.payable" });
});

test("an expiry that looks like a timestamp but names no real moment is unreadable", () => {
  assert.equal(expiryMs("2026-13-45T25:61Z"), null);
  assert.equal(expiryMs("2026-12-22T17:03Z"), Date.UTC(2026, 11, 22, 17, 3));
});

test("an id made only of digits is sent as a number, unless it is too long to be one exactly", () => {
  assert.equal(idArg("77"), 77);
  assert.equal(idArg("007"), 7);
  assert.equal(idArg("ord-1"), "ord-1");
  assert.equal(idArg("12a"), "12a");
  assert.equal(idArg(""), "");
  assert.equal(idArg("-5"), "-5");
  assert.equal(idArg("9007199254740993"), "9007199254740993", "past the largest whole number a number can hold exactly");
});
