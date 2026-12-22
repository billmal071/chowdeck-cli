// Chowdeck's docs name the fields that matter for safety (checkout_id, quote.fingerprint,
// quote.currency) but not most display fields, so display values are looked up across likely
// names. Anything used for money decisions must be found exactly or the CLI refuses to proceed.

export function get(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** The first defined, non-null value among the paths. */
export function pick(obj: unknown, ...paths: string[]): unknown {
  for (const p of paths) {
    const v = get(obj, p);
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

export const text = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

/** The first array among the paths (default: the payload's `data`). */
export function list(obj: unknown, ...paths: string[]): Record<string, unknown>[] {
  for (const p of paths.length ? paths : ["data", "data.items", "items"]) {
    const v = get(obj, p);
    if (Array.isArray(v)) return v as Record<string, unknown>[];
  }
  return [];
}

export const name = (o: unknown): string =>
  text(pick(o, "name", "pretty_name", "display_name", "title", "vendor_name", "description", "label"));

export const price = (o: unknown): number | undefined => {
  const v = pick(o, "price", "amount", "unit_price", "selling_price", "price_minor");
  return typeof v === "number" && Number.isSafeInteger(v) ? v : undefined;
};

export const modifierGroups = (o: unknown): Record<string, unknown>[] =>
  list(o, "modifier_groups", "modifiers", "menu_groups", "groups", "option_groups");

export const groupOptions = (g: unknown): Record<string, unknown>[] =>
  list(g, "modifiers", "options", "items", "choices");

// Ordered so that a field explicitly about the amount to pay wins over a generic total.
const PAYABLE_KEYS = [
  "payable",
  "payable_amount",
  "amount_payable",
  "amount_due",
  "total_payable",
  "total",
  "grand_total",
  "total_amount",
];

/** The quote's payable amount in minor units, with the key it came from; null if not identifiable. */
export function quoteTotal(quote: unknown): { minor: number; key: string } | null {
  for (const scope of ["amounts", ""]) {
    for (const key of PAYABLE_KEYS) {
      const path = scope ? `${scope}.${key}` : key;
      const v = get(quote, path);
      if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return { minor: v, key: path };
    }
  }
  return null;
}

/** IDs in the docs' examples are numbers; keep numeric strings numeric. */
export const idArg = (s: string): string | number => (/^\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : s);
