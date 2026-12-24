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

// Names and messages from Chowdeck are written by vendors and others. Printed as they are, an
// escape sequence could hide or rewrite the price on screen, and a newline could fake a line.
const REORDER = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const UNSAFE_IN_JSON = /[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;

/** One line of text with nothing in it that a terminal would act on. */
export const clean = (s: string): string => s.replace(REORDER, "").replace(CONTROL, " ");

/** The same for text of several lines: its own line breaks stay. */
export const cleanLines = (s: string): string => s.split("\n").map(clean).join("\n");

/** JSON for the terminal: the same data, with those characters written as \\u escapes. */
export const safeJson = (v: unknown, indent = 2): string =>
  JSON.stringify(v, null, indent).replace(UNSAFE_IN_JSON, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export const text = (v: unknown): string => (v === undefined || v === null ? "" : clean(String(v)));

/** When a quote expires, in epoch milliseconds; null unless it is a full timestamp with a time zone. */
export function expiryMs(v: unknown): number | null {
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)$/.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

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

const int = (o: unknown, key: string): number | undefined => {
  const v = get(o, key);
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
};

/** What one unit costs now: the discounted price when there is one. */
export const price = (o: unknown): number | undefined => {
  const full = int(o, "price");
  const now = int(o, "discount_price");
  return full !== undefined && now !== undefined && now < full ? now : full;
};

/** Packaging the vendor charges for with an item (Chowdeck calls it a container). */
export const packaging = (o: unknown): { name: string; minor: number } | null => {
  const minor = int(o, "container_price");
  return minor ? { name: text(pick(o, "container_name")) || "packaging", minor } : null;
};

/** False when Chowdeck marks a menu item, group or option as sold out or switched off. */
export const available = (o: unknown): boolean => !["in_stock", "is_active", "is_published"].some((k) => get(o, k) === false);

export const modifierGroups = (o: unknown) => list(o, "modifiers").filter((g) => get(g, "is_published") !== false);
export const groupOptions = (g: unknown) => list(g, "items");

/** How many choices a group needs and allows; max is undefined when there is no limit. */
export const groupRule = (g: unknown): { min: number; max?: number } => ({
  min: int(g, "minimum_selection") ?? 0,
  max: int(g, "maximum_selection") || undefined,
});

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
  for (const key of PAYABLE_KEYS) {
    for (const path of [`amounts.${key}`, key]) {
      const v = get(quote, path);
      if (v === undefined) continue;
      // The best-named field decides. If it is there but unusable, a lesser field must not
      // stand in for it: the total is then unknown and ordering stays off.
      return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? { minor: v, key: path } : null;
    }
  }
  return null;
}

/** IDs in the docs' examples are numbers; keep numeric strings numeric. */
export const idArg = (s: string): string | number => (/^\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : s);
