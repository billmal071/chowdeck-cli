import assert from "node:assert/strict";
import { test } from "node:test";
import { addLine, cartHash, cartMismatch, parseModifier, updateItems, wireItems } from "./cart.js";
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
