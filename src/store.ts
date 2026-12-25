// Local state under $CHOWDECK_HOME (default ~/.config/chowdeck), one folder per environment.
// The OAuth session is kept by session.ts in the same folder.
import { appendFile, chmod, mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { EnvName } from "./env.js";
import { writePrivate } from "./files.js";
import { withLock } from "./lock.js";
import { readReminders, type Reminders } from "./remind.js";
import { Session } from "./session.js";

// An empty variable counts as unset, and XDG_CONFIG_HOME must be absolute (as its specification
// says): otherwise the sign-in and the spend limit would be read from the current folder.
const xdg = process.env.XDG_CONFIG_HOME;
export const root = process.env.CHOWDECK_HOME || join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "chowdeck");

export interface Settings {
  address_id: string | number | null;
  address_label: string;
  payment: { method: "wallet" | "card"; payment_method_id?: string; split_payment_with_wallet?: boolean };
  /** Per-order cap in major units of the quote's currency (₦ for NGN). */
  max_spend: number;
}

export interface CartItem {
  item_id: string | number;
  quantity: number;
  modifiers?: { id: string | number; menu_group_id: string | number; quantity: number }[];
  pack_reference?: string;
  /** Display name, if known when the item was added. Never sent to the server. */
  label?: string;
  /** Menu price of one unit with its options, in minor units, for estimates only. Never sent. */
  unit_minor?: number;
}

export interface Cart {
  vendor_id: string | number | null;
  items: CartItem[];
  /** Item keys sent in the last sync, so removed items can be zeroed on the server. */
  synced: CartItem[];
  synced_vendor_id?: string | number | null;
  vendor_note?: string;
  delivery_note?: string;
  /** The currency of the vendor's menu, as seen when an item was added. */
  currency?: string;
}

export type CheckoutState = "prepared" | "confirming" | "confirmed" | "failed" | "unknown";

export interface PendingCheckout {
  state: CheckoutState;
  checkout_id: string;
  fingerprint: string;
  expires_at: string | null;
  currency: string;
  /** Payable total in minor units, or null when the quote's total field could not be identified. */
  total_minor: number | null;
  cart_hash: string;
  address_id: string | number;
  prepared_at: string;
  quote: unknown;
  order_id?: string | number | null;
  error?: string;
  /** The payment method that was quoted. */
  payment?: Settings["payment"];
  /** Which process is confirming, and since when, so `cart clear` can tell a running one from a dead one. */
  confirming_pid?: number;
  confirming_at?: string;
}

export class Store {
  readonly dir: string;
  readonly session: Session;
  constructor(env: EnvName) {
    this.dir = join(root, env);
    this.session = new Session(this.dir);
  }

  private async read<T>(name: string, fallback: T): Promise<T> {
    try {
      return { ...fallback, ...JSON.parse(await readFile(join(this.dir, name), "utf8")) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback;
      throw e;
    }
  }

  private async write(name: string, value: unknown): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700); // in case the folder already existed with looser permissions
    await writePrivate(join(this.dir, name), JSON.stringify(value, null, 2));
  }

  settings = () =>
    this.read<Settings>("settings.json", {
      address_id: null,
      address_label: "",
      payment: { method: "wallet" },
      max_spend: 15000,
    });
  saveSettings = (s: Settings) => this.write("settings.json", s);

  cart = () => this.read<Cart>("cart.json", { vendor_id: null, items: [], synced: [] });
  saveCart = (c: Cart) => this.write("cart.json", c);

  checkout = async (): Promise<PendingCheckout | null> => {
    const c = await this.read<Partial<PendingCheckout>>("checkout.json", {});
    return c.checkout_id ? (c as PendingCheckout) : null;
  };
  saveCheckout = (c: PendingCheckout) => this.write("checkout.json", c);
  clearCheckout = () => rm(join(this.dir, "checkout.json"), { force: true });

  /**
   * Runs `fn` as the only chowdeck command reading and changing the cart, settings or checkout.
   * Read inside it what you are about to change. Keep it short: no network calls.
   */
  async lockCheckout<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    return withLock(join(this.dir, "checkout.lock"), "another chowdeck command is still using the cart or checkout", fn);
  }

  /** Meal reminders and the day each was last dealt with. */
  async reminders(): Promise<Reminders> {
    // A file that can't be parsed, or holds something else, is reported as damaged (see readReminders).
    const raw = await this.read<unknown>("reminders.json", { reminders: [], fired: {} }).catch((e: unknown) => {
      if (e instanceof SyntaxError) return null; // not JSON: damaged
      throw e; // a file that can't be opened is not one to wipe
    });
    return readReminders(raw);
  }

  saveReminders(r: Reminders): Promise<void> {
    return this.write("reminders.json", r);
  }

  /** One quote at a time: each sends the cart to Chowdeck, then prices whatever cart is there. */
  async lockQuote<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    return withLock(join(this.dir, "quote.lock"), "another chowdeck quote is still running", fn);
  }

  /** Append-only log of every order attempt and result. */
  async log(entry: Record<string, unknown>): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    // Each entry starts on a new line, so one cut short by a crash can't swallow the next.
    await appendFile(join(this.dir, "orders.jsonl"), "\n" + JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", { mode: 0o600 });
  }

  /** Every logged entry. A line that can't be read (a crash mid-write) is returned as `damaged`. */
  async history(): Promise<Record<string, unknown>[]> {
    try {
      const text = await readFile(join(this.dir, "orders.jsonl"), "utf8");
      return text.split("\n").filter(Boolean).map((l) => {
        try {
          const entry: unknown = JSON.parse(l);
          if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw new Error("not an entry");
          return entry as Record<string, unknown>;
        } catch {
          return { event: "damaged" };
        }
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
  }
}
