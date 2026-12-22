// A local stand-in for Chowdeck's OAuth + MCP server, used by the tests. Field names follow
// Chowdeck's documented contract where it names them (checkout_id, quote.fingerprint,
// quote.currency, status/isError); undocumented display fields use plausible names.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

type WireItem = { item_id: number; type: string; quantity: number; modifiers?: { id: number; menu_group_id: number; quantity: number }[] };

export interface FakeOptions {
  /** prepare_checkout omits every payable/total amount field. */
  omitTotal?: boolean;
  /** Menu item lines already in Chowdeck's cart that the CLI did not send. */
  extraServerItems?: number;
  /** How confirm_checkout behaves. */
  confirm?: "ok" | "fail" | "hang" | "http500" | "textError";
}

const CATALOG = [
  {
    id: 301,
    name: "Jollof rice",
    price: 450000,
    currency: "NGN",
    modifier_groups: [
      {
        id: 9,
        name: "Protein",
        required: true,
        min: 1,
        max: 1,
        modifiers: [
          { id: 91, name: "Chicken", price: 150000 },
          { id: 92, name: "Beef", price: 100000 },
        ],
      },
    ],
  },
  { id: 302, name: "Water", price: 50000, currency: "NGN" },
];

const modPrice = (gid: number, mid: number) =>
  CATALOG.flatMap((i) => i.modifier_groups ?? []).find((g) => g.id === gid)?.modifiers.find((m) => m.id === mid)?.price ?? 0;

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
        },
      };
    }
    if (url.pathname === "/client.json") return { status: 200, body: { client_id: `${this.base}/client.json` } };
    if (url.pathname === "/moved.json") return { status: 301, headers: { Location: `${this.base}/client.json` } };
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
        return { status: 200, body: { access_token: "at1", refresh_token: "rt1", expires_in: 3600, scope: "catalog:read cart:write" } };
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
    if (msg.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake" } });
    if (msg.method === "tools/list") return reply({ tools: [{ name: "get_vendor_catalog" }, { name: "confirm_checkout" }] });
    if (msg.method !== "tools/call") return { status: 200, body: { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no such method" } } };

    const { name, arguments: args } = msg.params!;
    this.calls.push({ name, args });
    const ok = (data: unknown, extra: Record<string, unknown> = {}) => reply({ structuredContent: { status: "success", data, ...extra }, content: [{ type: "text", text: "{}" }] });
    const fail = (message: string) => reply({ isError: true, structuredContent: { status: "failed", message }, content: [{ type: "text", text: message }] });

    switch (name) {
      case "get_saved_addresses":
        return ok([{ id: 11, pretty_name: "Home", city: "Lekki", state: "Lagos", country: "NG", active: true }]);
      case "search_vendors":
        return ok([{ id: 501, name: "Mama Put", vendor_type: "restaurant", is_open: true }]);
      case "get_vendor_catalog":
        return ok(CATALOG, { meta: { has_more: false } });
      case "get_cart":
        return this.hasCart ? ok({ id: "cart-1", items: this.cartItems }) : fail("No active cart for this vendor");
      case "create_cart":
      case "update_cart": {
        const incoming = args.items as WireItem[];
        if (name === "create_cart") this.cartItems = [];
        for (const it of incoming) {
          const key = JSON.stringify([it.item_id, it.modifiers ?? []]);
          this.cartItems = this.cartItems.filter((c) => JSON.stringify([c.item_id, c.modifiers ?? []]) !== key);
          if (it.quantity > 0) this.cartItems.push(it);
        }
        // Required option groups are enforced by the server, as on Chowdeck.
        if (this.cartItems.some((i) => i.item_id === 301 && !i.modifiers?.length)) return fail("Protein is required for Jollof rice");
        this.hasCart = true;
        const extra = Array.from({ length: this.opts.extraServerItems ?? 0 }, (_, n) => ({ item_id: 900 + n, type: "menu", quantity: 1 }));
        return ok({ id: "cart-1", items: [...this.cartItems, ...extra, { item_id: 44899, type: "container", quantity: 1 }] });
      }
      case "prepare_checkout": {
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
        return ok({ checkout_id: id, expires_at: new Date(Date.now() + 5 * 60_000).toISOString(), quote: { fingerprint, currency: "NGN", amounts }, payment: { method: args.payment_method } });
      }
      case "confirm_checkout": {
        if (this.opts.confirm === "hang") return "hang";
        if (this.opts.confirm === "http500") return { status: 500, body: { message: "oops" } };
        if (this.opts.confirm === "textError") return reply({ isError: true, content: [{ type: "text", text: "Unexpected error" }] });
        if (this.opts.confirm === "fail") return fail("Payment declined");
        const c = this.checkouts.get(String(args.checkout_id));
        if (!c || c.fingerprint !== args.fingerprint || args.confirmed !== true || c.used) return fail("Invalid or reused confirmation");
        c.used = true;
        return ok({ order_id: "ord-1" });
      }
      case "get_order_status":
        return ok({ status: "preparing", total: 990000, currency: "NGN" });
      case "get_checkout_status":
        return ok({ payment_status: "paid" });
      default:
        return fail(`unknown tool ${name}`);
    }
  }
}
