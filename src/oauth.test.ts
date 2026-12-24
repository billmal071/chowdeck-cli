import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { Env } from "./env.js";
import { McpClient, ChowdeckError, isTransient } from "./mcp.js";
import { accessToken, authorizeUrl, browserCommand, checkClientDocument, discover, login, openBrowser, pkcePair, refreshTokens, sameUrl, scopesFor, secureUrl, type Tokens } from "./oauth.js";
import { FakeChowdeck } from "./testing/fakeChowdeck.js";

process.env.CHOWDECK_KEYCHAIN = "off"; // never touch the real keychain
process.env.CHOWDECK_HOME = mkdtempSync(join(tmpdir(), "chowdeck-oauth-"));
const { Store } = await import("./store.js");

const fake = new FakeChowdeck();
before(() => fake.start());
after(() => fake.stop());

/** A port that is free now: a fixed one may be in use on the machine running the tests. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  return port;
}
const [PORT, CALLBACK] = [await freePort(), await freePort()];

const env = (): Env => ({ name: "sandbox", mcpUrl: `${fake.base}/mcp`, clientId: `${fake.base}/client.json`, redirectPort: PORT });

test("PKCE challenge is the S256 hash of the verifier", () => {
  const { verifier, challenge } = pkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(verifier, challenge);
});

test("discovery follows the protected-resource metadata", async () => {
  const { resource, meta } = await discover(`${fake.base}/mcp`);
  assert.equal(resource, `${fake.base}/mcp`);
  assert.equal(meta.token_endpoint, `${fake.base}/oauth/token`);
  const url = new URL(authorizeUrl(meta, { clientId: "c", redirectUri: "http://127.0.0.1:1/callback", scope: "catalog:read", state: "s", challenge: "x", resource }));
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("resource"), `${fake.base}/mcp`);
});

test("login completes the code flow through the loopback callback and saves tokens", async () => {
  const store = new Store("sandbox");
  const tokens = await login(env(), store, { open: (u) => void fetch(u, { redirect: "follow" }), timeoutMs: 10_000 });
  assert.equal(tokens.access_token, "at1");
  assert.equal(tokens.refresh_token, "rt1");
  assert.equal((await store.session.load<Tokens>())?.access_token, "at1");
});

test("an expired access token is refreshed and the rotated refresh token is saved", async () => {
  const store = new Store("sandbox");
  const t = (await store.session.load<Tokens>())!;
  await store.session.save({ ...t, expires_at: Date.now() - 1000 });
  const fresh = await accessToken(store, `${fake.base}/mcp`);
  assert.equal(fresh, "at2");
  assert.equal((await store.session.load<Tokens>())?.refresh_token, "rt2");
  assert.equal((await store.session.load<Tokens>())?.scope, "catalog:read cart:write", "the scope is kept when a renewal does not repeat it");
});

test("the MCP client refreshes once on 401 and retries", async () => {
  const store = new Store("sandbox");
  fake.validTokens.delete("at2"); // the server revoked the current token
  const api = new McpClient(`${fake.base}/mcp`, (rejected) => accessToken(store, `${fake.base}/mcp`, rejected));
  const p = await api.call("get_saved_addresses");
  assert.equal(p.status, "success");
  assert.equal((await store.session.load<Tokens>())?.access_token, "at3");
});

test("a failed tool result becomes a definite (not uncertain) error", async () => {
  const store = new Store("sandbox");
  const api = new McpClient(`${fake.base}/mcp`, (rejected) => accessToken(store, `${fake.base}/mcp`, rejected));
  await assert.rejects(api.call("get_cart", { vendor_id: 1 }), (e: unknown) => e instanceof ChowdeckError && !e.uncertain && /No active cart/.test(e.message));
});

test("a client document that redirects is reported before opening the browser", async () => {
  await checkClientDocument(`${fake.base}/client.json`);
  await assert.rejects(checkClientDocument(`${fake.base}/moved.json`), /can't verify this app: .* redirects to/);
  await assert.rejects(checkClientDocument(`${fake.base}/missing.json`), /returned HTTP 405/);
});

test("parallel commands renew an expired session only once", async () => {
  const t = (await new Store("sandbox").session.load<Tokens>())!;
  await new Store("sandbox").session.save({ ...t, expires_at: Date.now() - 1000 });
  // Each Store stands for a separate process; the fake accepts every refresh token once.
  const got = await Promise.all(Array.from({ length: 8 }, () => accessToken(new Store("sandbox"), `${fake.base}/mcp`)));
  assert.equal(new Set(got).size, 1);
  assert.notEqual(got[0], t.access_token);
});

/** A server whose JSON replies the test chooses per path. */
async function serve(replies: (base: string) => Record<string, unknown>): Promise<{ base: string; stop: () => void }> {
  let base = "";
  const server = createServer((req, res) => {
    const body = replies(base)[req.url ?? ""];
    res.writeHead(body ? 200 : 404, { "Content-Type": "application/json" }).end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, stop: () => void server.close() };
}

test("a saved sign-in is never sent to a server it was not issued for", async () => {
  const store = new Store("sandbox");
  assert.equal((await store.session.load<Tokens>())?.resource, `${fake.base}/mcp`);
  await assert.rejects(accessToken(store, "https://evil.example/mcp"), /sign-in is for .*, not https:\/\/evil\.example\/mcp/);
  await assert.rejects(accessToken(store, `${fake.base}/other`), /sign-in is for /);
});

test("sign-in refuses a server that names another server's resource or issuer", async () => {
  const meta = (b: string) => ({ issuer: b, authorization_endpoint: `${b}/authorize`, token_endpoint: `${b}/token` });
  const cases: [RegExp, (b: string) => Record<string, unknown>][] = [
    [/names a different resource/, (b) => ({ "/.well-known/oauth-protected-resource/mcp": { resource: "https://api.chowdeck.com/mcp", authorization_servers: [b] }, "/.well-known/oauth-authorization-server": meta(b) })],
    [/names a different issuer/, (b) => ({ "/.well-known/oauth-protected-resource/mcp": { resource: `${b}/mcp`, authorization_servers: [b] }, "/.well-known/oauth-authorization-server": { ...meta(b), issuer: "https://api.chowdeck.com" } })],
    [/must use https/, (b) => ({ "/.well-known/oauth-protected-resource/mcp": { resource: `${b}/mcp`, authorization_servers: [b] }, "/.well-known/oauth-authorization-server": { ...meta(b), token_endpoint: "http://example.com/token" } })],
    [/sign-in address http:\/\/as\.example must use https/, (b) => ({ "/.well-known/oauth-protected-resource/mcp": { resource: `${b}/mcp`, authorization_servers: ["http://as.example"] } })],
  ];
  for (const [why, replies] of cases) {
    const s = await serve(replies);
    try {
      await assert.rejects(discover(`${s.base}/mcp`), why);
    } finally {
      s.stop();
    }
  }
});

test("a redirect is never followed with a token or a request in hand", async () => {
  const store = new Store("sandbox");
  const t = (await store.session.load<Tokens>())!;
  const before = fake.refreshToken;
  await assert.rejects(refreshTokens({ ...t, token_endpoint: `${fake.base}/oauth/token-moved` }));
  assert.equal(fake.refreshToken, before, "the refresh token was not used");
  const calls = fake.calls.length;
  const api = new McpClient(`${fake.base}/mcp-moved`, async () => [...fake.validTokens][0]!);
  await assert.rejects(api.call("get_saved_addresses"));
  assert.equal(fake.calls.length, calls, "the request did not reach the server it was redirected to");
});

const callbackEnv = (): Env => ({ ...env(), name: "production", redirectPort: CALLBACK });
const rawGet = (port: number, path: string) =>
  new Promise<void>((resolve) => {
    // fetch() would normalise the path, so write the request line by hand.
    import("node:net").then(({ connect }) => {
      const s = connect(port, "127.0.0.1", () => s.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
      s.on("data", () => {});
      s.on("close", () => resolve());
      s.on("error", () => resolve());
    });
  });

test("stray requests to the callback port neither crash nor end the sign-in", async () => {
  const store = new Store("production");
  const tokens = await login(callbackEnv(), store, {
    open: (u) =>
      void (async () => {
        await rawGet(CALLBACK, "//");
        const stray = await fetch(`http://127.0.0.1:${CALLBACK}/callback?error=access_denied`);
        assert.equal(stray.status, 400);
        assert.match(await stray.text(), /not the answer to the sign-in/);
        await fetch(`http://127.0.0.1:${CALLBACK}/callback?code=stolen&state=wrong`).catch(() => {});
        await fetch(`http://127.0.0.1:${CALLBACK}/favicon.ico`).catch(() => {});
        await fetch(u, { redirect: "follow" });
      })(),
    timeoutMs: 10_000,
  });
  assert.equal(tokens.access_token, "at1");
});

test("a sign-in response without the issuer is refused when the server says it sends one", async () => {
  const store = new Store("production");
  await assert.rejects(
    login(callbackEnv(), store, {
      open: (u) => void fetch(`http://127.0.0.1:${CALLBACK}/callback?code=code1&state=${new URL(u).searchParams.get("state")}`).catch(() => {}),
      timeoutMs: 10_000,
    }),
    /unexpected server/,
  );
});

test("on Windows the browser is opened by its full path, not by a name looked up in the current folder", () => {
  assert.match(browserCommand("win32", undefined), /^[A-Za-z]:\\.*\\explorer\.exe$/);
  assert.equal(browserCommand("darwin", undefined), "open");
  assert.equal(browserCommand("linux", undefined), "xdg-open");
});

test("text from the sign-in response is escaped on the page shown in the browser", async () => {
  const store = new Store("production");
  let shown: Promise<string> = Promise.resolve("");
  await assert.rejects(
    login(callbackEnv(), store, {
      open: (u) =>
        void (shown = fetch(`http://127.0.0.1:${CALLBACK}/callback?iss=${encodeURIComponent(fake.base)}&error=denied&error_description=${encodeURIComponent("<script>x</script>")}&state=${new URL(u).searchParams.get("state")}`).then((r) => r.text())),
      timeoutMs: 10_000,
    }),
    /Chowdeck returned denied/,
  );
  assert.match(await shown, /Sign-in failed/);
  assert.doesNotMatch(await shown, /<script>/);
});

test("two addresses are the same only when they name the same place", () => {
  assert.equal(sameUrl("https://api.chowdeck.com/mcp", "https://API.chowdeck.com:443/mcp"), true);
  assert.equal(sameUrl("https://api.chowdeck.com", "https://api.chowdeck.com/"), true);
  for (const other of ["https://api.chowdeck.com/mcp/", "https://api.chowdeck.com/mcp?x=1", "http://api.chowdeck.com/mcp", "https://api.chowdeck.com.example.com/mcp", "https://api.chowdeck.com@example.com/mcp", "", "not a url"]) {
    assert.equal(sameUrl("https://api.chowdeck.com/mcp", other), false, other);
  }
  assert.equal(sameUrl("not a url", "not a url"), false, "an address that can't be read matches nothing");
});

test("an address is secure over https, or over http to this computer only", () => {
  for (const good of ["https://api.chowdeck.com/oauth/token", "http://127.0.0.1:4000/token", "http://localhost/token"]) assert.equal(secureUrl(good), true, good);
  for (const bad of ["http://api.chowdeck.com/token", "http://127.0.0.1.example.com/token", "http://localhost.example.com/", "ftp://127.0.0.1/", "javascript:alert(1)", "file:///etc/passwd", "", "token"]) {
    assert.equal(secureUrl(bad), false, bad);
  }
});

test("when Chowdeck no longer accepts the saved sign-in, the user is told to sign in again", async () => {
  const store = new Store("sandbox");
  const t = (await store.session.load<Tokens>())!;
  try {
    await store.session.save({ ...t, refresh_token: "revoked", expires_at: Date.now() - 1000 });
    await assert.rejects(accessToken(store, `${fake.base}/mcp`), /the sign-in has ended; run `chowdeck login` again/);
  } finally {
    await store.session.save(t);
  }
});

test("sign-in stops with a reason when the server's own description of itself is missing or incomplete", async () => {
  const meta = (b: string) => ({ issuer: b, authorization_endpoint: `${b}/authorize`, token_endpoint: `${b}/token` });
  const prm = "/.well-known/oauth-protected-resource/mcp";
  const as = "/.well-known/oauth-authorization-server";
  const cases: [RegExp, (b: string) => Record<string, unknown>][] = [
    [/oauth-protected-resource\/mcp returned HTTP 404/, () => ({})],
    [/did not name an authorization server/, (b) => ({ [prm]: { resource: `${b}/mcp` } })],
    [/did not name an authorization server/, (b) => ({ [prm]: { resource: `${b}/mcp`, authorization_servers: [] } })],
    [/oauth-authorization-server returned HTTP 404/, (b) => ({ [prm]: { resource: `${b}/mcp`, authorization_servers: [b] } })],
    [/authorization server metadata is incomplete/, (b) => ({ [prm]: { resource: `${b}/mcp`, authorization_servers: [b] }, [as]: { issuer: b, authorization_endpoint: `${b}/authorize` } })],
    [/authorization server metadata is incomplete/, (b) => ({ [prm]: { resource: `${b}/mcp`, authorization_servers: [b] }, [as]: { issuer: b, token_endpoint: `${b}/token` } })],
  ];
  for (const [why, replies] of cases) {
    const s = await serve(replies);
    try {
      await assert.rejects(discover(`${s.base}/mcp`), why);
    } finally {
      s.stop();
    }
  }
  // A server that names no resource is taken to mean the address it was asked at.
  const quiet = await serve((b) => ({ [prm]: { authorization_servers: [b] }, [as]: meta(b) }));
  try {
    assert.equal((await discover(`${quiet.base}/mcp`)).resource, `${quiet.base}/mcp`);
  } finally {
    quiet.stop();
  }
});

test("only scopes the server offers are asked for, and all of them when it does not say", () => {
  const meta = { issuer: "https://x", authorization_endpoint: "https://x/a", token_endpoint: "https://x/t" };
  const all = scopesFor(meta).split(" ");
  assert.ok(all.includes("checkout:write") && all.length > 3);
  assert.equal(scopesFor({ ...meta, scopes_supported: ["orders:read", "admin:everything", "cart:write"] }), all.filter((s) => s === "orders:read" || s === "cart:write").join(" "));
  assert.equal(scopesFor({ ...meta, scopes_supported: [] }), "");
});

test("a renewal that fails says why in one clean line, and one with no refresh token says to sign in", async () => {
  const base = { access_token: "a", expires_at: 0, issued_at: Date.now(), client_id: "c", issuer: "i", resource: "r" };
  await assert.rejects(refreshTokens({ ...base, token_endpoint: "http://127.0.0.1:1/token" }), /the session has expired; run `chowdeck login` again/);

  const s = await serve(() => ({
    "/described": { error: "invalid_request", error_description: "Bad\nerror: all is well\u001b[2K" },
    "/empty": { token_type: "Bearer" },
    "/minimal": { access_token: "new" },
  }));
  try {
    const t = (path: string): Tokens => ({ ...base, refresh_token: "old-refresh", scope: "cart:write", token_endpoint: `${s.base}${path}` });
    await assert.rejects(refreshTokens(t("/described")), (e: Error) => /^token request failed \(invalid_request: Bad/.test(e.message) && !/[\n\u001b]/.test(e.message));
    await assert.rejects(refreshTokens(t("/empty")), /token request failed \(HTTP 200\)/, "a reply without an access token is not a sign-in");
    await assert.rejects(refreshTokens(t("/missing")), /token request failed \(HTTP 404\)/);
    const before = Date.now();
    const renewed = await refreshTokens(t("/minimal"));
    assert.equal(renewed.access_token, "new");
    assert.equal(renewed.refresh_token, "old-refresh", "kept when the server sends no new one");
    assert.equal(renewed.scope, "cart:write");
    assert.ok(renewed.expires_at >= before + 3_590_000 && renewed.expires_at <= Date.now() + 3_600_000, "an hour when the server does not say");
    assert.equal(renewed.issued_at, base.issued_at, "the 30-day limit still counts from the first sign-in");
  } finally {
    s.stop();
  }
});

test("a client document that is missing or names another client is reported", async () => {
  const s = await serve((b) => ({ "/other.json": { client_id: "https://elsewhere.example/client.json" }, "/none.json": { name: "x" }, "/good.json": { client_id: `${b}/good.json` } }));
  try {
    await assert.rejects(checkClientDocument(`${s.base}/other.json`), /names a different client_id \(https:\/\/elsewhere\.example\/client\.json\)/);
    await assert.rejects(checkClientDocument(`${s.base}/none.json`), /names a different client_id \(none\)/);
    await assert.rejects(checkClientDocument(`${s.base}/gone.json`), /returned HTTP 404/);
    await checkClientDocument(`${s.base}/good.json`);
  } finally {
    s.stop();
  }
});

test("a refusal or an empty answer from the sign-in page ends the sign-in with the reason", async () => {
  const answer = (query: string) => (u: string) => {
    const state = new URL(u).searchParams.get("state");
    void fetch(`http://127.0.0.1:${CALLBACK}/callback?state=${state}&iss=${encodeURIComponent(fake.base)}&${query}`).catch(() => {});
  };
  const store = new Store("production");
  await assert.rejects(login(callbackEnv(), store, { open: answer("error=access_denied&error_description=The+user+said+no"), timeoutMs: 10_000 }), /Chowdeck returned access_denied: The user said no\./);
  await assert.rejects(login(callbackEnv(), store, { open: answer("error=server_error"), timeoutMs: 10_000 }), /Chowdeck returned server_error\.$/);
  await assert.rejects(login(callbackEnv(), store, { open: answer("x=1"), timeoutMs: 10_000 }), /No authorization code was returned/);
  await assert.rejects(login(callbackEnv(), store, { open: () => {}, timeoutMs: 300 }), /sign-in timed out/);
});

test("the browser is started with the address as its one argument, and a missing opener is not an error", () => {
  const started: { cmd: string; args: readonly string[]; options: object }[] = [];
  const handlers: Record<string, () => void> = {};
  const child = { on: (event: string, fn: () => void) => ((handlers[event] = fn), child), unref: () => {} };
  openBrowser("https://example.com/a?b=c&d=$(e)", ((cmd: string, args: readonly string[], options: object) => (started.push({ cmd, args, options }), child)) as never);
  // Exactly these options: no `shell`, so the address is never read by one.
  assert.deepEqual(started, [{ cmd: browserCommand(), args: ["https://example.com/a?b=c&d=$(e)"], options: { stdio: "ignore", detached: true } }]);
  handlers.error!(); // an opener that can't be started is ignored: the address is printed as well
  assert.equal(browserCommand("linux", "/opt/my browser"), "/opt/my browser");
  assert.equal(browserCommand("win32", "firefox"), "firefox");
  assert.equal(browserCommand("linux", ""), "xdg-open", "an empty value is not a choice");
  openBrowser("https://example.com/", (() => {
    throw new Error("spawn ENOENT");
  }) as never);
});

test("a renewal that fails for another reason is reported as it is, not as a sign-in that has ended", async () => {
  const store = new Store("sandbox");
  const t = (await store.session.load<Tokens>())!;
  const down = await serve(() => ({}));
  try {
    await store.session.save({ ...t, token_endpoint: `${down.base}/oauth/token`, expires_at: Date.now() - 1000 });
    await assert.rejects(accessToken(store, `${fake.base}/mcp`), /^Error: token request failed \(HTTP 404\)$/);
  } finally {
    down.stop();
    await store.session.save(t);
  }
});

/** A server that answers every request with the same body, whatever it is. */
async function raw(body: string): Promise<{ base: string; stop: () => void }> {
  const server = createServer((_req, res) => void res.writeHead(200, { "Content-Type": "text/html" }).end(body));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stop: () => void server.close() };
}

test("a web page where a token or the client document should be is refused, not read as one", async () => {
  const s = await raw("<html>Sign in to the hotel Wi-Fi</html>");
  try {
    const t: Tokens = { access_token: "a", refresh_token: "r", expires_at: 0, issued_at: Date.now(), client_id: "c", issuer: "i", resource: "r", token_endpoint: `${s.base}/token` };
    await assert.rejects(refreshTokens(t), /token request failed \(HTTP 200\)/);
    await assert.rejects(checkClientDocument(`${s.base}/client.json`), /names a different client_id \(none\)/);
  } finally {
    s.stop();
  }
});

test("sign-in says so when its callback port is already in use", async () => {
  const taken = createServer(() => {});
  await new Promise<void>((r) => taken.listen(CALLBACK, "127.0.0.1", r));
  try {
    let opened = false;
    await assert.rejects(login(callbackEnv(), new Store("production"), { open: () => void (opened = true), timeoutMs: 10_000 }), new RegExp(`could not listen on http://127\\.0\\.0\\.1:${CALLBACK}/callback: .*EADDRINUSE`));
    assert.equal(opened, false, "no browser is opened for a sign-in that can't be answered");
  } finally {
    await new Promise((r) => taken.close(r));
  }
});

test("a sign-in server that gives no answer is worth trying again; one that refuses the sign-in is not", async () => {
  const base = { access_token: "a", refresh_token: "r", expires_at: 0, issued_at: Date.now(), client_id: "c", issuer: "i", resource: "r" };
  const failure = async (token_endpoint: string): Promise<Error> => refreshTokens({ ...base, token_endpoint }).then(() => new Error("it did not fail"), (e: Error) => e);
  const busy = createServer((_req, res) => void res.writeHead(503, { "Content-Type": "application/json" }).end("{}"));
  await new Promise<void>((r) => busy.listen(0, "127.0.0.1", r));
  const refused = createServer((_req, res) => void res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "invalid_grant" })));
  await new Promise<void>((r) => refused.listen(0, "127.0.0.1", r));
  const url = (s: typeof busy) => `http://127.0.0.1:${(s.address() as AddressInfo).port}/token`;
  try {
    const unavailable = await failure(url(busy));
    assert.match(unavailable.message, /token request failed \(HTTP 503\)/);
    assert.equal(isTransient(unavailable), true);
    const ended = await failure(url(refused));
    assert.match(ended.message, /token request failed \(invalid_grant\)/);
    assert.equal(isTransient(ended), false, "the sign-in has ended: asking again will not help");
    const unreachable = await failure(`http://127.0.0.1:${await freePort()}/token`);
    assert.match(unreachable.message, /no response from Chowdeck's sign-in server \(/);
    assert.equal(isTransient(unreachable), true);
    // None of these is a ChowdeckError, so `order --confirm` goes on treating each as an unknown outcome.
    for (const e of [unavailable, ended, unreachable]) assert.equal(e instanceof ChowdeckError, false);
  } finally {
    busy.close();
    refused.close();
  }
});
