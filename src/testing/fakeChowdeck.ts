// A local stand-in for Chowdeck's OAuth + MCP server, used by the tests. Field names follow
// Chowdeck's documented contract where it names them (checkout_id, quote.fingerprint,
// quote.currency, status/isError); undocumented display fields use plausible names.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

type WireItem = { item_id: number; type: string; quantity: number; pack_reference?: string; modifiers?: { id: number; menu_group_id: number; quantity: number }[] };

export interface FakeOptions {
  /** prepare_checkout omits every payable/total amount field. */
  omitTotal?: boolean;
  /** Menu item lines already in Chowdeck's cart that the CLI did not send. */
  extraServerItems?: number;
  /** prepare_checkout refuses because the wallet is empty. */
  emptyWallet?: boolean;
  /** How confirm_checkout behaves. */
  confirm?: "ok" | "fail" | "hang" | "http500" | "textError" | "noResult" | "statusError" | "noOrderId" | "unauthorized";
  /** prepare_checkout and get_saved_addresses answer after this many milliseconds. */
  prepareDelayMs?: number;
  addressDelayMs?: number;
  /** The quote's currency; null leaves it out. Default NGN. */
  quoteCurrency?: string | null;
  /** The currency of menu items. Default NGN. */
  catalogCurrency?: string;
  /** Replaces the data of a create_cart or update_cart reply. */
  cartReply?: (items: WireItem[]) => Record<string, unknown>;
  /** get_vendor_catalog returns this many items a page, whatever per_page asks for. */
  pageSize?: number;
  /** prepare_checkout answers without a checkout id, or with a fingerprint that is not one. */
  checkoutFault?: "noId" | "badFingerprint";
  /** A tool's whole business payload, in place of the usual one; a tool not named, or answered with undefined, replies as usual. */
  replies?: Record<string, (args: Record<string, unknown>) => Record<string, unknown> | undefined>;
  /** The token reply names no scope. */
  noScope?: boolean;
  /** What tools/list names. */
  tools?: Record<string, unknown>[];
  /** What search_vendors finds, in place of the one open restaurant. */
  vendors?: Record<string, unknown>[];
  /** What get_order_status answers with. */
  orderStatus?: Record<string, unknown>;
  /** get_checkout_status fails. */
  paymentStatusFails?: boolean;
  /** get_vendor_catalog answers with a vendor whose every item is out of stock (an empty list). */
  emptyCatalog?: boolean;
  /** get_payment_options answers with these. */
  paymentOptions?: Record<string, unknown>[];
  /** No vouchers to discover and no balances. */
  noVouchers?: boolean;
  /** save_address answers without the new address's id. */
  saveWithoutId?: boolean;
  /** `initialize` answers after this many milliseconds. */
  initDelayMs?: number;
  /** This many `initialize` requests are answered with HTTP 503. */
  initFailures?: number;
  /** confirm_checkout answers after this many milliseconds. */
  confirmDelayMs?: number;
  /** Names and messages carry terminal escape sequences, as a hostile vendor's might. */
  hostile?: boolean;
  /** What prepare_checkout returns as expires_at; null leaves it out. Default: five minutes from now. */
  expiresAt?: string | null;
}

/** Control characters a hostile name might carry: ESC, a C1 control, a right-to-left override, a newline. */
export const HOSTILE = "\x1b[8m\u009b2K\u202e\nto pay: free";

// Shaped like a real get_vendor_catalog reply (December 2026).
const opt = (id: number, name: string, price: number, extra: object = {}) => ({ id, name, price, currency: "NGN", in_stock: true, is_active: true, ...extra });
const item = (id: number, name: string, price: number, extra: object = {}) => ({ ...opt(id, name, price), discount_price: price, is_published: true, maximum_quantity: null as number | null, container_name: null as string | null, container_price: null as number | null, modifiers: [] as Group[], ...extra });
type Group = { id: number; name: string; is_published: boolean; minimum_selection: number; maximum_selection: number; items: ReturnType<typeof opt>[] };

const CATALOG = [
  item(301, "Jollof rice", 450000, {
    container_name: "Take-away pack",
    container_price: 20000,
    modifiers: [
      {
        id: 9,
        name: "Protein",
        is_published: true,
        minimum_selection: 1,
        maximum_selection: 1,
        items: [opt(91, "Chicken", 150000), opt(92, "Beef", 100000), opt(93, "Turkey", 300000, { in_stock: false })],
      },
    ],
  }),
  item(302, "Water", 50000),
  item(303, "Meat pie", 120000, { discount_price: 90000 }),
  item(304, "Zobo", 80000, { in_stock: false }),
  item(305, "Birthday cake", 900000, { maximum_quantity: 1 }),
];

const modPrice = (gid: number, mid: number) =>
  CATALOG.flatMap((i) => i.modifiers).find((g) => g.id === gid)?.items.find((m) => m.id === mid)?.price ?? 0;

export class FakeChowdeck {
  server!: Server;
  base = "";
  calls: { name: string; args: Record<string, unknown> }[] = [];
  cartItems: WireItem[] = [];
  hasCart = false;
  validTokens = new Set<string>(["at1"]);
  refreshToken = "rt1";
  private challenge = "";
  private tokenCounter = 1;
  private checkouts = new Map<string, { fingerprint: string; used: boolean }>();

  constructor(public opts: FakeOptions = {}) {}

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      this.handle(req)
        .then((r) => {
          if (r === "hang") return; // never answer
          res.writeHead(r.status, { "Content-Type": "application/json", ...(r.headers ?? {}) });
          res.end(r.body === undefined ? "" : JSON.stringify(r.body));
        })
        .catch((e) => {
          res.writeHead(500).end(String(e));
        });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.server.unref(); // a test that fails before stop() must not keep the test run alive
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((r) => this.server.close(() => r()));
  }

  private async handle(req: IncomingMessage): Promise<{ status: number; body?: unknown; headers?: Record<string, string> } | "hang"> {
    const url = new URL(req.url ?? "/", this.base);
    const raw = await new Promise<string>((r) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => r(b));
    });

    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return { status: 200, body: { resource: `${this.base}/mcp`, authorization_servers: [this.base] } };
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return {
        status: 200,
        body: {
          issuer: this.base,
          authorization_endpoint: `${this.base}/oauth/authorize`,
          token_endpoint: `${this.base}/oauth/token`,
          scopes_supported: ["addresses:read", "catalog:read", "cart:write", "checkout:write", "orders:read"],
          authorization_response_iss_parameter_supported: true,
        },
      };
    }
    if (url.pathname === "/client.json") return { status: 200, body: { client_id: `${this.base}/client.json` } };
    if (url.pathname === "/moved.json") return { status: 301, headers: { Location: `${this.base}/client.json` } };
    // Redirects that a client must not follow with a token or an order in the request.
    if (url.pathname === "/oauth/token-moved") return { status: 307, headers: { Location: `${this.base}/oauth/token` } };
    if (url.pathname === "/mcp-moved") return { status: 307, headers: { Location: `${this.base}/mcp` } };
    if (url.pathname === "/oauth/authorize") {
      this.challenge = url.searchParams.get("code_challenge") ?? "";
      const back = new URL(url.searchParams.get("redirect_uri")!);
      back.search = new URLSearchParams({ code: "code1", state: url.searchParams.get("state")!, iss: this.base }).toString();
      return { status: 302, headers: { Location: back.toString() } };
    }
    if (url.pathname === "/oauth/token") {
      const f = new URLSearchParams(raw);
      if (f.get("grant_type") === "authorization_code") {
        const hash = createHash("sha256").update(f.get("code_verifier") ?? "").digest("base64url");
        if (f.get("code") !== "code1" || hash !== this.challenge) return { status: 400, body: { error: "invalid_grant" } };
        return { status: 200, body: { access_token: "at1", refresh_token: "rt1", expires_in: 3600, ...(this.opts.noScope ? {} : { scope: "catalog:read cart:write" }) } };
      }
      if (f.get("grant_type") === "refresh_token") {
        if (f.get("refresh_token") !== this.refreshToken) return { status: 400, body: { error: "invalid_grant" } };
        this.tokenCounter += 1;
        const at = `at${this.tokenCounter}`;
        this.validTokens.add(at);
        this.refreshToken = `rt${this.tokenCounter}`;
        return { status: 200, body: { access_token: at, refresh_token: this.refreshToken, expires_in: 3600 } };
      }
      return { status: 400, body: { error: "unsupported_grant_type" } };
    }
    if (url.pathname !== "/mcp" || req.method !== "POST") return { status: 405 };

    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!this.validTokens.has(token)) return { status: 401, body: { error: "invalid_token" } };
    const msg = JSON.parse(raw) as { id?: number; method: string; params?: { name: string; arguments: Record<string, unknown> } };
    if (msg.method === "notifications/initialized") return { status: 202 };
    const reply = (result: unknown) => ({ status: 200, body: { jsonrpc: "2.0", id: msg.id, result } });
    if (msg.method === "initialize" && (this.opts.initFailures ?? 0) > 0) {
      this.opts.initFailures! -= 1;
      return { status: 503, body: { message: "busy" } };
    }
    if (msg.method === "initialize" && this.opts.initDelayMs) await new Promise((r) => setTimeout(r, this.opts.initDelayMs));
    if (msg.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake" } });
    if (msg.method === "tools/list") return reply({ tools: this.opts.tools ?? [{ name: "get_vendor_catalog" }, { name: "confirm_checkout" }] });
    if (msg.method !== "tools/call") return { status: 200, body: { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no such method" } } };

    const { name, arguments: args } = msg.params!;
    this.calls.push({ name, args });
    const ok = (data: unknown, extra: Record<string, unknown> = {}) => reply({ structuredContent: { status: "success", data, ...extra }, content: [{ type: "text", text: "{}" }] });
    const bad = this.opts.hostile ? HOSTILE : "";
    const fail = (message: string) => reply({ isError: true, structuredContent: { status: "failed", message }, content: [{ type: "text", text: message }] });

    const instead = this.opts.replies?.[name]?.(args);
    if (typeof instead?.http === "number") return { status: instead.http, body: { message: "unavailable" } }; // stands for a server error
    if (instead) return reply({ isError: instead.status === "failed", structuredContent: instead, content: [] });
    switch (name) {
      case "get_saved_addresses":
        if (this.opts.addressDelayMs) await new Promise((r) => setTimeout(r, this.opts.addressDelayMs));
        return ok([{ id: 11, pretty_name: "Home", city: "Lekki", state: "Lagos", country: "NG", active: true }]);
      case "search_vendors":
        if (this.opts.vendors) return ok(this.opts.vendors);
        return ok([{ id: 501, name: `Mama Put${bad}`, vendor_type: "restaurant", is_open: true, is_temporarily_unavailable: false, currency: "NGN", location: "Yaba", minimum_delivery_time: 11, maximum_delivery_time: 21, delivery_price: 55000, minimum_order_amount: 250000 }]);
      case "get_vendor_catalog":
      {
        if (this.opts.emptyCatalog) return ok([], { meta: { has_more: false } });
        const all = CATALOG.map((i) => ({ ...i, name: i.name + bad, currency: this.opts.catalogCurrency ?? "NGN" }));
        const size = this.opts.pageSize ?? all.length;
        const page = Number(args.page ?? 1);
        return ok(all.slice((page - 1) * size, page * size), { meta: { has_more: page * size < all.length } });
      }
      case "get_cart":
        return this.hasCart ? ok({ id: "cart-1", items: this.cartItems }) : fail("No active cart for this vendor");
      case "create_cart":
      case "update_cart": {
        const incoming = args.items as WireItem[];
        if (name === "create_cart") this.cartItems = [];
        for (const it of incoming) {
          // A guess: the same item in another pack is taken to be another line.
          const key = JSON.stringify([it.item_id, it.modifiers ?? [], it.pack_reference ?? null]);
          this.cartItems = this.cartItems.filter((c) => JSON.stringify([c.item_id, c.modifiers ?? [], c.pack_reference ?? null]) !== key);
          if (it.quantity > 0) this.cartItems.push(it);
        }
        this.hasCart = true;
        const extra = Array.from({ length: this.opts.extraServerItems ?? 0 }, (_, n) => ({ item_id: 900 + n, type: "menu", quantity: 1 }));
        if (this.opts.cartReply) return ok(this.opts.cartReply(this.cartItems));
        return ok({ id: "cart-1", items: [...this.cartItems, ...extra, { item_id: 44899, type: "container", quantity: 1 }] });
      }
      case "get_payment_options":
        if (this.opts.paymentOptions) return ok(this.opts.paymentOptions);
        return ok([{ type: "wallet", pretty_name: "Chowdeck wallet", is_current_active: true }]);
      case "prepare_checkout": {
        if (this.opts.emptyWallet) return reply({ isError: true, structuredContent: { status: "failed", code: 400, message: "Insufficient funds in wallet", data: { shortfall: 180000, currency: "NGN" } } });
        if (this.opts.prepareDelayMs) await new Promise((r) => setTimeout(r, this.opts.prepareDelayMs));
        const subtotal = this.cartItems.reduce((sum, i) => {
          const base = CATALOG.find((c) => c.id === i.item_id)?.price ?? 0;
          const mods = (i.modifiers ?? []).reduce((m, x) => m + modPrice(x.menu_group_id, x.id) * x.quantity, 0);
          return sum + (base + mods) * i.quantity;
        }, 0);
        const id = `chk-${this.checkouts.size + 1}`;
        const fingerprint = createHash("sha256").update(id).digest("hex");
        this.checkouts.set(id, { fingerprint, used: false });
        const amounts: Record<string, number> = { subtotal, delivery_fee: 100000, service_fee: 20000 };
        if (!this.opts.omitTotal) amounts.payable = subtotal + 120000;
        const expires = this.opts.expiresAt === undefined ? new Date(Date.now() + 5 * 60_000).toISOString() : this.opts.expiresAt;
        if (this.opts.checkoutFault === "noId") return ok({ quote: { fingerprint, currency: "NGN", amounts } });
        if (this.opts.checkoutFault === "badFingerprint") return ok({ checkout_id: id, quote: { fingerprint: "abc123", currency: "NGN", amounts } });
        return ok({ checkout_id: id, ...(expires === null ? {} : { expires_at: expires }), quote: { fingerprint, ...(this.opts.quoteCurrency === null ? {} : { currency: this.opts.quoteCurrency ?? "NGN" }), amounts }, payment: { method: args.payment_method } });
      }
      case "confirm_checkout": {
        if (this.opts.confirm === "hang") return "hang";
        if (this.opts.confirm === "unauthorized") return { status: 401, body: { error: "invalid_token" } };
        if (this.opts.confirm === "http500") return { status: 500, body: { message: "oops" } };
        if (this.opts.confirm === "noResult") return { status: 200, body: { jsonrpc: "2.0", id: msg.id } };
        if (this.opts.confirm === "statusError") return reply({ structuredContent: { status: "error", message: "payment needs verification" }, content: [] });
        if (this.opts.confirm === "textError") return reply({ isError: true, content: [{ type: "text", text: "Unexpected error" }] });
        if (this.opts.confirm === "fail") return fail(`Payment declined${bad}`);
        if (this.opts.confirmDelayMs) await new Promise((r) => setTimeout(r, this.opts.confirmDelayMs));
        const c = this.checkouts.get(String(args.checkout_id));
        if (!c || c.fingerprint !== args.fingerprint || args.confirmed !== true || c.used) return fail("Invalid or reused confirmation");
        c.used = true;
        return ok(this.opts.confirm === "noOrderId" ? {} : { order_id: "ord-1" });
      }
      // From here to save_address the replies are guesses: none has been seen from the real server.
      // They are shaped to the names the CLI reads, so they test the CLI, not Chowdeck's contract.
      case "search_products":
        return ok([{ id: 501, name: "Mama Put", is_open: true, products: [{ id: 302, name: "Water", price: 30000 }] }]);
      case "get_order_timeline":
        return ok(args.order_id === "ord-empty" ? [] : [{ time: "2026-12-22T12:00:00Z", name: `Order placed${bad}` }, { status: "On the way" }]);
      case "discover_vouchers":
        return ok(this.opts.noVouchers ? [] : [{ code: "WELCOME", display_name: `Welcome gift${bad}`, value_per_redemption: 50000, currency: "NGN", expiry_time: "2027-01-31", security_question: "Your first pet?" }]);
      case "get_voucher_balances":
        return ok(this.opts.noVouchers ? [] : [{ code: "WELCOME", name: "Welcome gift" }]);
      case "claim_voucher":
        return args.code === "WELCOME" ? ok({ claimed: true }) : fail("No such voucher");
      case "search_addresses":
        return ok(args.query === "nowhere" ? [] : [{ place_id: "place-1", description: `12 Test Street, Yaba${bad}` }]);
      case "resolve_address":
        if (args.place_id === "place-partial") return ok({ street: "12 Test Street", city: "Lagos" });
        return ok({ street: "12 Test Street", city: "Lagos", state: "Lagos", country: "Nigeria", latitude: 6.5, longitude: 3.4 });
      case "save_address":
        return args.confirmed === true ? ok(this.opts.saveWithoutId ? {} : { id: 12 }) : fail("Not confirmed");
      case "get_order_status":
        if (this.opts.orderStatus) return ok(this.opts.orderStatus);
        return ok({ status: "preparing", total: 990000, currency: "NGN" });
      case "get_checkout_status":
        if (this.opts.paymentStatusFails) return fail("No checkout for this order");
        return ok({ payment_status: "paid" });
      default:
        return fail(`unknown tool ${name}`);
    }
  }
}
