// The local cart is the source of truth. On `quote` it is sent to Chowdeck in full
// (create_cart, or update_cart for an existing cart, zeroing lines removed since the last sync).
import { createHash } from "node:crypto";
import type { Cart, CartItem } from "./store.js";
import { available, get, groupOptions, groupRule, idArg, modifierGroups, name, pick, price, text } from "./fields.js";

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
  // Notes are written for one vendor; they don't follow the cart to another.
  const moved = cart.vendor_id !== null && String(cart.vendor_id) !== String(vendorId);
  const { vendor_note: _v, delivery_note: _d, currency: _c, ...rest } = cart;
  return { ...(moved ? rest : cart), vendor_id: vendorId, items };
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

/** Checks a line against the menu before it goes in the cart. Returns its unit price for estimates. */
export function checkLine(item: unknown, quantity: number, modifiers: NonNullable<CartItem["modifiers"]>, itemCmd: string, inCart = 0): number | undefined {
  const label = name(item) || "this item";
  if (!available(item)) throw new Error(`${label} is sold out`);
  const most = get(item, "maximum_quantity");
  if (typeof most === "number" && most > 0 && quantity + inCart > most) {
    throw new Error(`${label} is limited to ${most} per order${inCart ? ` and the cart already has ${inCart}` : ""}`);
  }

  const groups = modifierGroups(item);
  let unit = price(item);
  for (const m of modifiers) {
    const g = groups.find((x) => text(pick(x, "id")) === String(m.menu_group_id));
    const o = groupOptions(g).find((x) => text(pick(x, "id")) === String(m.id));
    if (!g || !o) throw new Error(`modifier ${m.menu_group_id}:${m.id} is not an option of ${label}; see \`${itemCmd}\``);
    if (!available(o)) throw new Error(`${name(o)} is sold out; choose another option from \`${itemCmd}\``);
    if (modifiers.filter((x) => x.menu_group_id === m.menu_group_id && x.id === m.id).length > 1) {
      throw new Error(`modifier ${m.menu_group_id}:${m.id} was given twice; use ${m.menu_group_id}:${m.id}:QTY`);
    }
    const extra = price(o);
    unit = unit === undefined || extra === undefined ? undefined : unit + extra * m.quantity;
  }
  for (const g of groups) {
    const picked = modifiers.filter((m) => String(m.menu_group_id) === text(pick(g, "id")));
    const { min, max } = groupRule(g);
    if (picked.reduce((n, m) => n + m.quantity, 0) < min) {
      const choices = groupOptions(g).filter(available).map((o) => `${name(o)} (${text(pick(g, "id"))}:${text(pick(o, "id"))})`);
      throw new Error(`${label} needs ${min === 1 ? "a choice" : `${min} choices`} for "${name(g)}": ${choices.slice(0, 12).join(", ")}${choices.length > 12 ? ", and more" : ""}. See \`${itemCmd}\``);
    }
    if (max !== undefined && picked.reduce((n, m) => n + m.quantity, 0) > max) throw new Error(`"${name(g)}" allows at most ${max} choice${max === 1 ? "" : "s"}`);
  }
  return unit;
}

/** How many of an item the cart holds, over all its lines. */
export const quantityOf = (cart: Cart, itemId: string | number): number =>
  cart.items.filter((i) => String(i.item_id) === String(itemId)).reduce((n, i) => n + i.quantity, 0);

/** Why Chowdeck's cart lines differ from the local ones, or null when they hold the same items. */
export function cartMismatch(cart: Cart, serverLines: Record<string, unknown>[]): string | null {
  const count = (pairs: [string, number][]) => {
    const m = new Map<string, number>();
    for (const [id, q] of pairs) m.set(id, (m.get(id) ?? 0) + q);
    return m;
  };
  const server: [string, number][] = [];
  for (const line of serverLines) {
    const id = get(line, "item_id");
    const q = get(line, "quantity");
    if ((typeof id !== "string" && typeof id !== "number") || typeof q !== "number") return "a line has no readable item_id and quantity";
    if (q > 0) server.push([String(id), q]);
  }
  const mine = count(cart.items.map((i) => [String(i.item_id), i.quantity]));
  const theirs = count(server);
  for (const id of new Set([...mine.keys(), ...theirs.keys()])) {
    if (mine.get(id) !== theirs.get(id)) return `item ${id}: ${mine.get(id) ?? 0} here, ${theirs.get(id) ?? 0} on Chowdeck`;
  }
  return null;
}

/** Items only, before packaging, delivery and fees; null when any line's price is unknown. */
export function estimate(cart: Cart): number | null {
  let sum = 0;
  for (const i of cart.items) {
    if (i.unit_minor === undefined) return null;
    sum += i.unit_minor * i.quantity;
  }
  return cart.items.length ? sum : null;
}
