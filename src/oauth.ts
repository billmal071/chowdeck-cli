// OAuth 2.0 authorization code flow with PKCE (S256) against Chowdeck's MCP authorization
// server. The CLI is a public native client identified by a Client ID Metadata Document;
// the customer signs in and consents on Chowdeck's own page, so the CLI never sees a
// password or OTP. Endpoints come from the server's published metadata, not hard-coded.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import type { Env } from "./env.js";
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

/** Finds the authorization server for an MCP URL via its protected-resource metadata. */
export async function discover(mcpUrl: string): Promise<{ resource: string; meta: AuthServerMetadata }> {
  const u = new URL(mcpUrl);
  const prm = await getJson(`${u.origin}/.well-known/oauth-protected-resource${u.pathname}`);
  const resource = String(prm.resource ?? mcpUrl);
  const servers = prm.authorization_servers as string[] | undefined;
  if (!servers?.[0]) throw new Error("the MCP server did not name an authorization server");
  const meta = (await getJson(`${servers[0].replace(/\/$/, "")}/.well-known/oauth-authorization-server`)) as unknown as AuthServerMetadata;
  if (!meta.authorization_endpoint || !meta.token_endpoint) throw new Error("authorization server metadata is incomplete");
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
  const res = await fetch(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.access_token !== "string") {
    const why = [body.error, body.error_description].filter(Boolean).join(": ") || `HTTP ${res.status}`;
    throw new Error(`token request failed (${why})`);
  }
  return body;
}

function toTokens(body: Record<string, unknown>, base: Omit<Tokens, "access_token" | "expires_at" | "refresh_token" | "scope">, previousRefresh?: string): Tokens {
  return {
    ...base,
    access_token: body.access_token as string,
    // Refresh tokens rotate: keep the new one; fall back to the old one only if none was returned.
    refresh_token: (body.refresh_token as string | undefined) ?? previousRefresh,
    expires_at: Date.now() + Number(body.expires_in ?? 3600) * 1000,
    scope: body.scope as string | undefined,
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
  return toTokens(body, base, t.refresh_token);
}

function openBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
  try {
    spawn(cmd, [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // The URL is printed as well, so a missing opener is not fatal.
  }
}

const page = (title: string, text: string) =>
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
  opts: { open?: (url: string) => void; timeoutMs?: number } = {},
): Promise<Tokens> {
  const { open = openBrowser, timeoutMs = 5 * 60_000 } = opts;
  await checkClientDocument(env.clientId);
  const { resource, meta } = await discover(env.mcpUrl);
  const redirectUri = `http://127.0.0.1:${env.redirectPort}/callback`;
  const { verifier, challenge } = pkcePair();
  const state = base64url(randomBytes(16));
  const url = authorizeUrl(meta, { clientId: env.clientId, redirectUri, scope: scopesFor(meta), state, challenge, resource });

  const code = await new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      const q = new URL(req.url ?? "/", redirectUri).searchParams;
      if (!req.url?.startsWith("/callback")) {
        res.writeHead(404).end();
        return;
      }
      const fail = (why: string) => {
        res.writeHead(400, { "Content-Type": "text/html" }).end(page("Sign-in failed", why));
        finish(new Error(why));
      };
      if (q.get("state") !== state) return fail("The sign-in response did not match this request.");
      const iss = q.get("iss");
      if (iss && iss !== meta.issuer) return fail("The sign-in response came from an unexpected server.");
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
      if (err) reject(err);
      else resolve(value!);
    }
    server.on("error", (e) => finish(new Error(`could not listen on ${redirectUri}: ${e.message}`)));
    server.listen(env.redirectPort, "127.0.0.1", () => {
      console.error(`Opening Chowdeck sign-in (${env.name}). If no browser opens, visit:\n\n${url}\n`);
      open(url);
    });
  });

  const tokens = await exchangeCode(meta, { clientId: env.clientId, redirectUri, code, verifier, resource });
  const plain = await store.session.locked(() => store.session.save(tokens));
  if (plain) console.error(`warning: the sign-in is saved unencrypted, readable only by your user account (${plain})`);
  return tokens;
}

/**
 * A valid access token, renewed when it is about to expire or when Chowdeck rejected it
 * (`rejected`). Renewal is locked, and re-reads the session first: another command may have
 * just renewed it, and its refresh token would no longer work.
 */
export async function accessToken(store: Store, rejected?: string): Promise<string> {
  if (process.env.CHOWDECK_ACCESS_TOKEN) return process.env.CHOWDECK_ACCESS_TOKEN;
  const usable = async () => {
    const t = await store.session.load<Tokens>();
    if (!t) throw new Error("not signed in; run `chowdeck login`");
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
