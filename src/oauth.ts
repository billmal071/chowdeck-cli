// OAuth 2.0 authorization code flow with PKCE (S256) against Chowdeck's MCP authorization
// server. The CLI is a public native client identified by a Client ID Metadata Document;
// the customer signs in and consents on Chowdeck's own page, so the CLI never sees a
// password or OTP. Endpoints come from the server's published metadata, not hard-coded.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import type { Env } from "./env.js";
import { clean } from "./fields.js";
import { windowsTool } from "./keychain.js";
import type { Store } from "./store.js";

export const WANTED_SCOPES = [
  "addresses:read",
  "addresses:write",
  "catalog:read",
  "cart:write",
  "checkout:write",
  "orders:read",
  "identity:read",
];

export interface AuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  scopes_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
}

export interface Tokens {
  access_token: string;
  refresh_token?: string;
  /** Epoch milliseconds. */
  expires_at: number;
  /** When the refresh-token chain started; refresh tokens live at most 30 days from here. */
  issued_at: number;
  scope?: string;
  client_id: string;
  issuer: string;
  token_endpoint: string;
  resource: string;
}

const base64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) };
}

async function getJson(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${url} returned HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

/** True when two URLs are the same address, however they were written. */
export function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

/** https, or plain http to this computer only. */
export function secureUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost"));
  } catch {
    return false;
  }
}

/** Finds the authorization server for an MCP URL via its protected-resource metadata. */
export async function discover(mcpUrl: string): Promise<{ resource: string; meta: AuthServerMetadata }> {
  const u = new URL(mcpUrl);
  const prm = await getJson(`${u.origin}/.well-known/oauth-protected-resource${u.pathname}`);
  const resource = String(prm.resource ?? mcpUrl);
  // A server may only describe itself. Otherwise a look-alike could name Chowdeck's resource and
  // sign-in server, and be handed a token that works on the real one.
  if (!sameUrl(resource, mcpUrl)) throw new Error(`${u.origin} names a different resource (${resource}) from the one asked for (${mcpUrl})`);
  const servers = prm.authorization_servers as string[] | undefined;
  if (!servers?.[0]) throw new Error("the MCP server did not name an authorization server");
  if (!secureUrl(servers[0])) throw new Error(`the sign-in address ${servers[0]} must use https`);
  const meta = (await getJson(`${servers[0].replace(/\/$/, "")}/.well-known/oauth-authorization-server`)) as unknown as AuthServerMetadata;
  if (!meta.authorization_endpoint || !meta.token_endpoint) throw new Error("authorization server metadata is incomplete");
  if (!sameUrl(String(meta.issuer), servers[0])) throw new Error(`${servers[0]} names a different issuer (${String(meta.issuer)})`);
  for (const endpoint of [meta.authorization_endpoint, meta.token_endpoint]) {
    if (!secureUrl(endpoint)) throw new Error(`the sign-in address ${endpoint} must use https`);
  }
  return { resource, meta };
}

export function scopesFor(meta: AuthServerMetadata): string {
  const supported = meta.scopes_supported;
  return (supported ? WANTED_SCOPES.filter((s) => supported.includes(s)) : WANTED_SCOPES).join(" ");
}

export function authorizeUrl(
  meta: AuthServerMetadata,
  p: { clientId: string; redirectUri: string; scope: string; state: string; challenge: string; resource: string },
): string {
  const url = new URL(meta.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    scope: p.scope,
    state: p.state,
    code_challenge: p.challenge,
    code_challenge_method: "S256",
    resource: p.resource,
  }).toString();
  return url.toString();
}

async function tokenRequest(tokenEndpoint: string, form: Record<string, string>): Promise<Record<string, unknown>> {
  // `transient` marks a failure where no answer came, so that asking again later may work
  // (see isTransient in mcp.ts). These stay plain Errors: to `order --confirm` a sign-in that
  // could not be renewed is still an unknown outcome.
  const res = await fetch(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    redirect: "error", // a redirect would carry the code or refresh token to another address
    signal: AbortSignal.timeout(30_000),
  }).catch((e: Error) => {
    throw Object.assign(new Error(`no response from Chowdeck's sign-in server (${e.message})`), { transient: true });
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.access_token !== "string") {
    const why = clean([body.error, body.error_description].filter(Boolean).map(String).join(": ")) || `HTTP ${res.status}`;
    throw Object.assign(new Error(`token request failed (${why})`), { transient: res.status >= 500 });
  }
  return body;
}

function toTokens(body: Record<string, unknown>, base: Omit<Tokens, "access_token" | "expires_at" | "refresh_token" | "scope">, previousRefresh?: string, previousScope?: string): Tokens {
  return {
    ...base,
    access_token: body.access_token as string,
    // Refresh tokens rotate: keep the new one; fall back to the old one only if none was returned.
    refresh_token: (body.refresh_token as string | undefined) ?? previousRefresh,
    expires_at: Date.now() + Number(body.expires_in ?? 3600) * 1000,
    scope: (body.scope as string | undefined) ?? previousScope, // a renewal need not repeat it
  };
}

export async function exchangeCode(
  meta: AuthServerMetadata,
  p: { clientId: string; redirectUri: string; code: string; verifier: string; resource: string },
): Promise<Tokens> {
  const body = await tokenRequest(meta.token_endpoint, {
    grant_type: "authorization_code",
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    resource: p.resource,
    code: p.code,
    code_verifier: p.verifier,
  });
  return toTokens(body, {
    client_id: p.clientId,
    issuer: meta.issuer,
    token_endpoint: meta.token_endpoint,
    resource: p.resource,
    issued_at: Date.now(),
  });
}

export async function refreshTokens(t: Tokens): Promise<Tokens> {
  if (!t.refresh_token) throw new Error("the session has expired; run `chowdeck login` again");
  const body = await tokenRequest(t.token_endpoint, {
    grant_type: "refresh_token",
    refresh_token: t.refresh_token,
    client_id: t.client_id,
    resource: t.resource,
  });
  const { access_token: _a, expires_at: _e, refresh_token: _r, scope: _s, ...base } = t;
  return toTokens(body, base, t.refresh_token, t.scope);
}

/** The program that opens a URL in the user's browser: CHOWDECK_BROWSER if set, else the system's own. */
export function browserCommand(platform: string = process.platform, chosen: string | undefined = process.env.CHOWDECK_BROWSER): string {
  if (chosen) return chosen;
  return platform === "darwin" ? "open" : platform === "win32" ? windowsTool("explorer.exe") : "xdg-open";
}

/** Starts the system's browser opener on `url`. `start` is replaced in tests, which must not open one. */
export function openBrowser(url: string, start: typeof spawn = spawn): void {
  const cmd = browserCommand();
  try {
    start(cmd, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // The URL is printed as well, so a missing opener is not fatal.
  }
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (title: string, raw: string, text = escapeHtml(raw)) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;padding:3rem"><h1>${title}</h1><p>${text}</p></body>`;

/** Checks the client document the way Chowdeck does, so a moved or broken one fails with a clear reason. */
export async function checkClientDocument(clientId: string): Promise<void> {
  const why = "Chowdeck can't verify this app";
  const res = await fetch(clientId, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
  if (res.status >= 300 && res.status < 400) throw new Error(`${why}: ${clientId} redirects to ${res.headers.get("location")}`);
  if (!res.ok) throw new Error(`${why}: ${clientId} returned HTTP ${res.status}`);
  const doc = (await res.json().catch(() => ({}))) as { client_id?: string };
  if (doc.client_id !== clientId) throw new Error(`${why}: ${clientId} names a different client_id (${doc.client_id ?? "none"})`);
}

/**
 * Runs the browser sign-in: listens on a loopback callback, opens Chowdeck's consent page,
 * checks state (and iss when the server sends it), and exchanges the code for tokens.
 */
export async function login(
  env: Env,
  store: Store,
  opts: { open?: ((url: string) => void) | null; timeoutMs?: number } = {},
): Promise<Tokens> {
  // `open: null` opens nothing: the address is printed for the user to open themselves.
  const { open = openBrowser, timeoutMs = 5 * 60_000 } = opts;
  await checkClientDocument(env.clientId);
  const { resource, meta } = await discover(env.mcpUrl);
  const redirectUri = `http://127.0.0.1:${env.redirectPort}/callback`;
  const { verifier, challenge } = pkcePair();
  const state = base64url(randomBytes(16));
  const url = authorizeUrl(meta, { clientId: env.clientId, redirectUri, scope: scopesFor(meta), state, challenge, resource });

  const code = await new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      // Other programs and web pages can reach this port. Only Chowdeck's answer to this
      // sign-in, which carries its state, may end it; everything else is turned away.
      res.setHeader("Connection", "close"); // or a kept-alive connection would outlive this sign-in
      let u: URL;
      try {
        u = new URL(req.url!, redirectUri); // a request always has one
      } catch {
        res.writeHead(400).end();
        return;
      }
      const q = u.searchParams;
      if (u.pathname !== "/callback" || q.get("state") !== state) {
        if (u.pathname !== "/callback") res.writeHead(404).end();
        else res.writeHead(400, { "Content-Type": "text/html" }).end(page("Not this sign-in", "This is not the answer to the sign-in that chowdeck is waiting for. Go back to the terminal and run `chowdeck login` again if it does not finish."));
        return;
      }
      const fail = (why: string) => {
        res.writeHead(400, { "Content-Type": "text/html" }).end(page("Sign-in failed", why));
        finish(new Error(why));
      };
      const iss = q.get("iss");
      if (iss ? iss !== meta.issuer : meta.authorization_response_iss_parameter_supported) return fail("The sign-in response came from an unexpected server.");
      if (q.get("error")) return fail(`Chowdeck returned ${q.get("error")}${q.get("error_description") ? `: ${q.get("error_description")}` : ""}.`);
      const c = q.get("code");
      if (!c) return fail("No authorization code was returned.");
      res.writeHead(200, { "Content-Type": "text/html" }).end(page("Signed in", "You can close this tab and go back to the terminal."));
      finish(null, c);
    });
    const timer = setTimeout(() => finish(new Error("sign-in timed out")), timeoutMs);
    function finish(err: Error | null, value?: string) {
      clearTimeout(timer);
      server.close();
      server.closeIdleConnections();
      if (err) reject(err);
      else resolve(value!);
    }
    server.on("error", (e) => finish(new Error(`could not listen on ${redirectUri}: ${e.message}`)));
    server.listen(env.redirectPort, "127.0.0.1", () => {
      console.error(open ? `Opening Chowdeck sign-in (${env.name}). If no browser opens, visit:\n\n${url}\n` : `Open this address in a browser to sign in to Chowdeck (${env.name}):\n\n${url}\n`);
      open?.(url);
    });
  });

  const tokens = await exchangeCode(meta, { clientId: env.clientId, redirectUri, code, verifier, resource });
  const plain = await store.session.locked(() => store.session.save(tokens));
  if (plain) console.error(`warning: the sign-in is saved unencrypted, readable only by your user account (${plain})`);
  return tokens;
}

/**
 * A valid access token for the server at `mcpUrl`, renewed when it is about to expire or when Chowdeck rejected it
 * (`rejected`). Renewal is locked, and re-reads the session first: another command may have
 * just renewed it, and its refresh token would no longer work.
 */
export async function accessToken(store: Store, mcpUrl: string, rejected?: string): Promise<string> {
  if (process.env.CHOWDECK_ACCESS_TOKEN) return process.env.CHOWDECK_ACCESS_TOKEN;
  const usable = async () => {
    const t = await store.session.load<Tokens>();
    if (!t) throw new Error("not signed in; run `chowdeck login`");
    // A token goes only to the server it was issued for, whatever CHOWDECK_MCP_URL says.
    if (!sameUrl(t.resource, mcpUrl)) throw new Error(`the saved sign-in is for ${t.resource}, not ${mcpUrl}; nothing was sent. Unset CHOWDECK_MCP_URL, or run \`chowdeck login\` to sign in to that server`);
    return { t, ok: t.access_token !== rejected && t.expires_at - Date.now() > 60_000 };
  };
  const now = await usable();
  if (now.ok) return now.t.access_token;
  return store.session.locked(async () => {
    const { t, ok } = await usable();
    if (ok) return t.access_token;
    const next = await refreshTokens(t).catch((e: Error) => {
      throw /invalid_grant/.test(e.message) ? new Error("the sign-in has ended; run `chowdeck login` again") : e;
    });
    await store.session.save(next);
    return next.access_token;
  });
}
