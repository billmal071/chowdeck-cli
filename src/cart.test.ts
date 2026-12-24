import assert from "node:assert/strict";
import { test } from "node:test";
import { addLine, cartHash, cartMismatch, checkLine, estimate, parseModifier, quantityOf, updateItems, wireItems } from "./cart.js";
import { quoteTotal } from "./fields.js";
import { formatMoney, toMinor } from "./money.js";
import type { Cart } from "./store.js";

const empty = (): Cart => ({ vendor_id: null, items: [], synced: [] });

test("modifiers parse as GROUP:OPTION[:QTY] with numeric ids", () => {
  assert.deepEqual(parseModifier("9:91"), { menu_group_id: 9, id: 91, quantity: 1 });
  assert.deepEqual(parseModifier("9:91:2"), { menu_group_id: 9, id: 91, quantity: 2 });
  assert.throws(() => parseModifier("Chicken"), /GROUP_ID:OPTION_ID/);
  assert.throws(() => parseModifier("9:91:0"), /1 to 50/);
});

test("identical lines merge; different modifiers stay separate", () => {
  let c = addLine(empty(), 501, { item_id: 301, quantity: 1, modifiers: [parseModifier("9:91")] });
  c = addLine(c, 501, { item_id: 301, quantity: 2, modifiers: [parseModifier("9:91")] });
  c = addLine(c, 501, { item_id: 301, quantity: 1, modifiers: [parseModifier("9:92")] });
  assert.equal(c.items.length, 2);
  assert.equal(c.items[0]!.quantity, 3);
  assert.throws(() => addLine(c, 777, { item_id: 1, quantity: 1 }), /another vendor/);
});

test("cart lines go out as type menu, and removed lines are zeroed only for the same vendor", () => {
  const c: Cart = { vendor_id: 501, items: [{ item_id: 302, quantity: 1, label: "Water" }], synced: [{ item_id: 301, quantity: 2 }], synced_vendor_id: 501 };
  assert.deepEqual(wireItems(c), [{ item_id: 302, type: "menu", quantity: 1 }]);
  assert.deepEqual(updateItems(c), [{ item_id: 302, type: "menu", quantity: 1 }, { item_id: 301, type: "menu", quantity: 0 }]);
  assert.equal(updateItems({ ...c, synced_vendor_id: 999 }).length, 1);
});

test("the quote hash changes with the cart, notes or address", () => {
  const c: Cart = { vendor_id: 501, items: [{ item_id: 302, quantity: 1 }], synced: [] };
  const h = cartHash(c, 11);
  assert.equal(cartHash({ ...c, items: [{ item_id: 302, quantity: 1, label: "renamed" }] }, 11), h, "labels are local only");
  assert.notEqual(cartHash({ ...c, items: [{ item_id: 302, quantity: 2 }] }, 11), h);
  assert.notEqual(cartHash(c, 12), h);
  assert.equal(cartHash(c, 11, { method: "wallet" }), cartHash(c, 11, { method: "wallet" }));
  assert.notEqual(cartHash(c, 11, { method: "wallet" }), cartHash(c, 11, { method: "card", payment_method_id: "77" }), "the payment method is part of what was quoted");
  assert.notEqual(cartHash({ ...c, delivery_note: "gate 2" }, 11), h);
});

test("the payable total is found only under known keys, preferring payable over total", () => {
  assert.deepEqual(quoteTotal({ amounts: { subtotal: 100, total: 900, payable: 500 } }), { minor: 500, key: "amounts.payable" });
  assert.deepEqual(quoteTotal({ amounts: { total: 900 } }), { minor: 900, key: "amounts.total" });
  assert.equal(quoteTotal({ amounts: { subtotal: 100, delivery_fee: 50 } }), null);
  assert.equal(quoteTotal({ amounts: { payable: 12.5 } }), null);
});

test("money is in minor units per currency", () => {
  assert.equal(formatMoney(100000, "NGN"), "₦1,000");
  assert.equal(formatMoney(150050, "NGN"), "₦1,500.50");
  assert.equal(formatMoney(5000, "XOF"), "XOF 5,000");
  assert.equal(toMinor(15000, "NGN"), 1500000);
  assert.equal(toMinor(15000, "XAF"), 15000);
});

test("notes for one vendor are not carried to another", () => {
  const emptied: Cart = { vendor_id: 501, items: [], synced: [], vendor_note: "No pepper", delivery_note: "Gate 2" };
  const next = addLine(emptied, 777, { item_id: 1, quantity: 1 });
  assert.equal(next.vendor_note, undefined);
  assert.equal(next.delivery_note, undefined);
  const same = addLine(emptied, 501, { item_id: 1, quantity: 1 });
  assert.equal(same.vendor_note, "No pepper");
});

test("Chowdeck's cart must hold the same items, choices and quantities, and nothing of a kind that was not sent", () => {
  const cart: Cart = { vendor_id: 501, items: [{ item_id: 301, quantity: 1, modifiers: [parseModifier("9:91")] }, { item_id: 302, quantity: 2 }], synced: [] };
  const chicken = { item_id: 301, type: "menu", quantity: 1, modifiers: [{ id: 91, menu_group_id: 9, quantity: 1 }] };
  const water = { item_id: 302, type: "menu", quantity: 2 };
  const pack = { item_id: 44899, type: "container", quantity: 1 };
  assert.equal(cartMismatch(cart, [chicken, water, pack]), null);
  assert.equal(cartMismatch(cart, [water, chicken]), null);
  assert.match(cartMismatch(cart, [chicken, water, { item_id: 777, type: "combo", quantity: 3 }])!, /a line of type combo/);
  assert.match(cartMismatch(cart, [{ ...chicken, modifiers: [{ id: 92, menu_group_id: 9, quantity: 1 }] }, water])!, /item 301/);
  assert.match(cartMismatch(cart, [chicken, { ...water, quantity: 3 }])!, /item 302: 2 here, 3 on Chowdeck/);
  assert.match(cartMismatch(cart, [chicken, water, { item_id: 999, type: "menu", quantity: 1 }])!, /item 999/);
  assert.match(cartMismatch(cart, [chicken, { type: "menu" }])!, /no readable item_id and quantity/);
  assert.match(cartMismatch(cart, [{ ...chicken, modifiers: { 9: [92] } }, water])!, /choices in a form this CLI can't read/);
  assert.match(cartMismatch(cart, [chicken, water, { item_id: 999, type: "menu", quantity: -1 }])!, /no readable item_id and quantity/);
  assert.match(cartMismatch(cart, [chicken, { ...water, quantity: 1.5 }])!, /no readable item_id and quantity/);
  assert.equal(cartMismatch(cart, [chicken, water, { item_id: 999, type: "menu", quantity: 0 }]), null);
  // A reply that lists no choices at all can only be compared by item and quantity.
  assert.equal(cartMismatch(cart, [{ item_id: 301, type: "menu", quantity: 1 }, water]), null);
});

test("packs are compared when Chowdeck's cart lists them", () => {
  const cart: Cart = { vendor_id: 501, items: [{ item_id: 301, quantity: 1, pack_reference: "A" }, { item_id: 301, quantity: 2, pack_reference: "B" }], synced: [] };
  const a = { item_id: 301, type: "menu", quantity: 1, pack_reference: "A" };
  const b = { item_id: 301, type: "menu", quantity: 2, pack_reference: "B" };
  assert.equal(cartMismatch(cart, [a, b]), null);
  assert.match(cartMismatch(cart, [{ ...a, quantity: 2 }, { ...b, quantity: 1 }])!, /item 301 in pack A: 1 here, 2 on Chowdeck/);
  // Choices are compared within each pack, not across the whole cart.
  const mixed: Cart = { vendor_id: 501, items: [{ item_id: 301, quantity: 1, pack_reference: "A", modifiers: [parseModifier("9:91")] }, { item_id: 301, quantity: 1, pack_reference: "B", modifiers: [parseModifier("9:92")] }], synced: [] };
  const line = (pack: string, option: number) => ({ item_id: 301, type: "menu", quantity: 1, pack_reference: pack, modifiers: [{ id: option, menu_group_id: 9, quantity: 1 }] });
  assert.equal(cartMismatch(mixed, [line("A", 91), line("B", 92)]), null);
  assert.match(cartMismatch(mixed, [line("A", 92), line("B", 91)])!, /item 301 in pack A/);
  // A reply that names no packs can only be compared by item and quantity.
  assert.equal(cartMismatch(cart, [{ item_id: 301, type: "menu", quantity: 3 }]), null);
  // Packs are Chowdeck's to name when this cart uses none.
  const plain: Cart = { vendor_id: 501, items: [{ item_id: 301, quantity: 3 }], synced: [] };
  assert.equal(cartMismatch(plain, [{ item_id: 301, type: "menu", quantity: 3, pack_reference: "auto-1" }]), null);
});

const option = (id: number, name: string, price: number, extra: object = {}) => ({ id, name, price, in_stock: true, is_active: true, ...extra });
const group = (id: number, name: string, min: number, max: number, items: object[]) => ({ id, name, is_published: true, minimum_selection: min, maximum_selection: max, items });
const bowl = {
  id: 1,
  name: "Rice bowl",
  price: 300000,
  in_stock: true,
  is_active: true,
  modifiers: [group(9, "Protein", 1, 1, [option(91, "Chicken", 150000), option(92, "Beef", 100000), option(93, "Turkey", 300000, { in_stock: false })]), group(8, "Sides", 0, 2, [option(81, "Plantain", 50000), option(82, "Salad", 40000)])],
};
const pick = (...specs: string[]) => specs.map(parseModifier);

test("a line's price is the item plus each choice times its quantity", () => {
  assert.equal(checkLine(bowl, 1, pick("9:91"), "cmd"), 450000);
  assert.equal(checkLine(bowl, 3, pick("9:92", "8:81:2"), "cmd"), 500000, "per unit, whatever the quantity");
  assert.equal(checkLine({ ...bowl, price: undefined }, 1, pick("9:91"), "cmd"), undefined, "unknown when the item has no price");
});

test("a line is refused when a required choice is missing, a group is over its limit, or a choice is unknown, sold out or repeated", () => {
  assert.throws(() => checkLine(bowl, 1, [], "chowdeck item 5 1"), /Rice bowl needs a choice for "Protein": Chicken \(9:91\), Beef \(9:92\)\. See `chowdeck item 5 1`/);
  assert.throws(() => checkLine(bowl, 1, pick("9:91", "9:92"), "cmd"), /"Protein" allows at most 1 choice$/);
  assert.throws(() => checkLine(bowl, 1, pick("9:91:2"), "cmd"), /"Protein" allows at most 1 choice$/, "quantities count, not lines");
  assert.throws(() => checkLine(bowl, 1, pick("9:91", "8:81:2", "8:82"), "cmd"), /"Sides" allows at most 2 choices$/);
  assert.throws(() => checkLine(bowl, 1, pick("9:93"), "cmd"), /Turkey is sold out; choose another option from `cmd`/);
  assert.throws(() => checkLine(bowl, 1, pick("9:99"), "cmd"), /modifier 9:99 is not an option of Rice bowl; see `cmd`/);
  assert.throws(() => checkLine(bowl, 1, pick("7:91"), "cmd"), /modifier 7:91 is not an option of Rice bowl/);
  assert.throws(() => checkLine(bowl, 1, pick("9:91", "8:81", "8:81"), "cmd"), /modifier 8:81 was given twice; use 8:81:QTY/);
  const pair = { ...bowl, modifiers: [group(9, "Protein", 2, 3, bowl.modifiers[0]!.items)] };
  assert.throws(() => checkLine(pair, 1, pick("9:91"), "cmd"), /needs 2 choices for "Protein"/);
  assert.equal(checkLine(pair, 1, pick("9:91", "9:92"), "cmd"), 550000);
  assert.equal(checkLine(pair, 1, pick("9:91:2"), "cmd"), 600000, "two of one choice meet a need for two");
  const many = { ...bowl, modifiers: [group(9, "Protein", 1, 1, Array.from({ length: 15 }, (_, n) => option(100 + n, `Option ${n}`, 0)))] };
  assert.throws(() => checkLine(many, 1, [], "cmd"), /Option 11 \(9:111\), and more\. See/);
  assert.throws(() => checkLine({ ...many, modifiers: [group(9, "Protein", 1, 1, [])] }, 1, [], "cmd"), /needs a choice for "Protein": \. See/, "a group with nothing left still blocks the line");
});

test("sold-out items and per-order limits are refused, counting what the cart already holds", () => {
  assert.throws(() => checkLine({ ...bowl, in_stock: false }, 1, pick("9:91"), "cmd"), /Rice bowl is sold out/);
  assert.throws(() => checkLine({ id: 2, in_stock: false }, 1, [], "cmd"), /this item is sold out/, "an item with no name is still described");
  const cake = { id: 3, name: "Cake", price: 900000, in_stock: true, maximum_quantity: 2 };
  assert.equal(checkLine(cake, 2, [], "cmd"), 900000);
  assert.throws(() => checkLine(cake, 3, [], "cmd"), /Cake is limited to 2 per order$/);
  assert.throws(() => checkLine(cake, 1, [], "cmd", 2), /Cake is limited to 2 per order and the cart already has 2/);
  assert.equal(checkLine({ ...cake, maximum_quantity: 0 }, 40, [], "cmd"), 900000, "0 and null mean no limit");
  assert.equal(checkLine({ ...cake, maximum_quantity: null }, 40, [], "cmd"), 900000);
});

test("at most 30 choices on a line, each with a whole quantity", () => {
  assert.throws(() => parseModifier("9:91:51"), /1 to 50/);
  assert.throws(() => parseModifier("9:91:1.5"), /1 to 50/);
  assert.throws(() => parseModifier("9"), /GROUP_ID:OPTION_ID/);
  assert.throws(() => parseModifier("9:91:1:1"), /GROUP_ID:OPTION_ID/);
  const thirty = Array.from({ length: 30 }, (_, n) => parseModifier(`9:${n + 1}`));
  assert.equal(addLine(empty(), 501, { item_id: 1, quantity: 1, modifiers: thirty }).items.length, 1);
  assert.throws(() => addLine(empty(), 501, { item_id: 1, quantity: 1, modifiers: [...thirty, parseModifier("9:99")] }), /at most 30 modifiers per item/);
});

test("the cart's quantity of an item and its estimate count every line", () => {
  let c = addLine(empty(), 501, { item_id: 301, quantity: 2, unit_minor: 450000, modifiers: pick("9:91") });
  c = addLine(c, 501, { item_id: 301, quantity: 1, unit_minor: 400000, modifiers: pick("9:92") });
  c = addLine(c, 501, { item_id: 302, quantity: 3, unit_minor: 50000 });
  assert.equal(quantityOf(c, 301), 3);
  assert.equal(quantityOf(c, "301"), 3, "ids compare as text");
  assert.equal(quantityOf(c, 999), 0);
  assert.equal(estimate(c), 2 * 450000 + 400000 + 3 * 50000);
  assert.equal(estimate(addLine(c, 501, { item_id: 303, quantity: 1 })), null, "unknown when any line has no price");
  assert.equal(estimate(empty()), null);
  assert.deepEqual(wireItems(addLine(empty(), 501, { item_id: 1, quantity: 1, pack_reference: "A", modifiers: pick("9:91:2") })), [{ item_id: 1, type: "menu", quantity: 1, modifiers: [{ id: 91, menu_group_id: 9, quantity: 2 }], pack_reference: "A" }]);
});

test("a cart holds at most 100 lines, and adding to a line it already has is still allowed", () => {
  let c = empty();
  for (let n = 1; n <= 100; n++) c = addLine(c, 501, { item_id: n, quantity: 1 });
  assert.equal(c.items.length, 100);
  assert.throws(() => addLine(c, 501, { item_id: 101, quantity: 1 }), /at most 100 lines in a cart/);
  assert.equal(addLine(c, 501, { item_id: 7, quantity: 2 }).items[6]!.quantity, 3);
});

// These two (and one in fields.test.ts) are also reached through the CLI's own tests, which run it
// as a separate program; they are repeated here so that the count of what is tested does not depend on those.
test("one line holds at most 50 of an item, however it is added up", () => {
  const c = addLine(empty(), 501, { item_id: 1, quantity: 30 });
  assert.equal(addLine(c, 501, { item_id: 1, quantity: 20 }).items[0]!.quantity, 50);
  assert.throws(() => addLine(c, 501, { item_id: 1, quantity: 21 }), /at most 50 of one item/);
});

test("a line with no pack is compared as such when other lines name packs", () => {
  const cart: Cart = { vendor_id: 501, items: [{ item_id: 301, quantity: 1, pack_reference: "A" }, { item_id: 302, quantity: 2 }], synced: [] };
  const packed = { item_id: 301, type: "menu", quantity: 1, pack_reference: "A" };
  assert.equal(cartMismatch(cart, [packed, { item_id: 302, type: "menu", quantity: 2 }]), null);
  assert.equal(cartMismatch(cart, [packed, { item_id: 302, type: "menu", quantity: 2, pack_reference: null }]), null);
  assert.match(cartMismatch(cart, [packed, { item_id: 302, type: "menu", quantity: 2, pack_reference: "A" }])!, /item 302 in pack \(none\): 2 here, 0 on Chowdeck|item 302 in pack A: 0 here, 2 on Chowdeck/);
  // With choices listed too, the pack and the choices are one key.
  const chosen: Cart = { vendor_id: 501, items: [{ item_id: 301, quantity: 1, pack_reference: "A", modifiers: [parseModifier("9:91")] }, { item_id: 302, quantity: 1 }], synced: [] };
  const withChoice = { ...packed, modifiers: [{ id: 91, menu_group_id: 9, quantity: 1 }] };
  assert.equal(cartMismatch(chosen, [withChoice, { item_id: 302, type: "menu", quantity: 1, modifiers: [] }]), null);
  assert.match(cartMismatch(chosen, [{ ...withChoice, modifiers: [{ id: 92, menu_group_id: 9, quantity: 1 }] }, { item_id: 302, type: "menu", quantity: 1, modifiers: [] }])!, /item 301 in pack A \[9:9[12]x1\]/);
});
