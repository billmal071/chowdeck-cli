// The local cart is the source of truth. On `quote` it is sent to Chowdeck in full
// (create_cart, or update_cart for an existing cart, zeroing lines removed since the last sync).
import { createHash } from "node:crypto";
import type { Cart, CartItem } from "./store.js";
import { idArg } from "./fields.js";

export const MAX_QTY = 50;
export const MAX_LINES = 100;
export const MAX_MODIFIERS = 30;

/** Parses "GROUP_ID:OPTION_ID" or "GROUP_ID:OPTION_ID:QTY". */
export function parseModifier(spec: string): NonNullable<CartItem["modifiers"]>[number] {
  const parts = spec.split(":");
  if (parts.length < 2 || parts.length > 3 || !parts[0] || !parts[1]) {
    throw new Error(`--modifier "${spec}" must be GROUP_ID:OPTION_ID or GROUP_ID:OPTION_ID:QTY (see \`chowdeck item\`)`);
  }
  const quantity = parts[2] === undefined ? 1 : Number(parts[2]);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QTY) throw new Error(`modifier quantity must be 1 to ${MAX_QTY}`);
  return { menu_group_id: idArg(parts[0]), id: idArg(parts[1]), quantity };
}

export function lineKey(i: CartItem): string {
  const mods = (i.modifiers ?? [])
    .map((m) => `${m.menu_group_id}:${m.id}x${m.quantity}`)
    .sort()
    .join(",");
  return `${i.item_id}|${mods}|${i.pack_reference ?? ""}`;
}

export function addLine(cart: Cart, vendorId: string | number, item: CartItem): Cart {
  if (cart.vendor_id !== null && String(cart.vendor_id) !== String(vendorId) && cart.items.length) {
    throw new Error("the cart already has items from another vendor; run `chowdeck cart clear` first");
  }
  if ((item.modifiers?.length ?? 0) > MAX_MODIFIERS) throw new Error(`at most ${MAX_MODIFIERS} modifiers per item`);
  const items = [...cart.items];
  const at = items.findIndex((i) => lineKey(i) === lineKey(item));
  if (at >= 0) {
    const quantity = items[at]!.quantity + item.quantity;
    if (quantity > MAX_QTY) throw new Error(`at most ${MAX_QTY} of one item`);
    items[at] = { ...items[at]!, quantity };
  } else {
    if (items.length >= MAX_LINES) throw new Error(`at most ${MAX_LINES} lines in a cart`);
    items.push(item);
  }
  return { ...cart, vendor_id: vendorId, items };
}

const wire = (i: CartItem, quantity = i.quantity) => ({
  item_id: i.item_id,
  type: "menu",
  quantity,
  ...(i.modifiers?.length ? { modifiers: i.modifiers } : {}),
  ...(i.pack_reference ? { pack_reference: i.pack_reference } : {}),
});

export const wireItems = (cart: Cart) => cart.items.map((i) => wire(i));

/** Items for update_cart: every current line, plus quantity 0 for lines removed since the last sync. */
export function updateItems(cart: Cart) {
  const current = new Set(cart.items.map(lineKey));
  const sameVendor = cart.synced_vendor_id !== undefined && String(cart.synced_vendor_id) === String(cart.vendor_id);
  const removed = sameVendor ? cart.synced.filter((s) => !current.has(lineKey(s))) : [];
  return [...wireItems(cart), ...removed.map((s) => wire(s, 0))];
}

/** Identifies exactly what was quoted, so a changed cart or address can't be ordered on an old quote. */
export function cartHash(cart: Cart, addressId: string | number | null): string {
  const body = JSON.stringify({ v: cart.vendor_id, a: addressId, i: wireItems(cart), n: [cart.vendor_note ?? "", cart.delivery_note ?? ""] });
  return createHash("sha256").update(body).digest("hex");
}
