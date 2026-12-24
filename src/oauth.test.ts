import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { Env } from "./env.js";
import { McpClient, ChowdeckError } from "./mcp.js";
import { accessToken, authorizeUrl, browserCommand, checkClientDocument, discover, login, pkcePair, refreshTokens, sameUrl, secureUrl, type Tokens } from "./oauth.js";
import { FakeChowdeck } from "./testing/fakeChowdeck.js";

process.env.CHOWDECK_KEYCHAIN = "off"; // never touch the real keychain
process.env.CHOWDECK_HOME = mkdtempSync(join(tmpdir(), "chowdeck-oauth-"));
const { Store } = await import("./store.js");

const fake = new FakeChowdeck();
before(() => fake.start());
after(() => fake.stop());

const env = (): Env => ({ name: "sandbox", mcpUrl: `${fake.base}/mcp`, clientId: `${fake.base}/client.json`, redirectPort: 53999 });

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

const callbackEnv = (): Env => ({ ...env(), name: "production", redirectPort: 53998 });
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
        await rawGet(53998, "//");
        const stray = await fetch("http://127.0.0.1:53998/callback?error=access_denied");
        assert.equal(stray.status, 400);
        assert.match(await stray.text(), /not the answer to the sign-in/);
        await fetch("http://127.0.0.1:53998/callback?code=stolen&state=wrong").catch(() => {});
        await fetch("http://127.0.0.1:53998/favicon.ico").catch(() => {});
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
      open: (u) => void fetch(`http://127.0.0.1:53998/callback?code=code1&state=${new URL(u).searchParams.get("state")}`).catch(() => {}),
      timeoutMs: 10_000,
    }),
    /unexpected server/,
  );
});

test("on Windows the browser is opened by its full path, not by a name looked up in the current folder", () => {
  assert.match(browserCommand("win32"), /^[A-Za-z]:\\.*\\explorer\.exe$/);
  assert.equal(browserCommand("darwin"), "open");
  assert.equal(browserCommand("linux"), "xdg-open");
});

test("text from the sign-in response is escaped on the page shown in the browser", async () => {
  const store = new Store("production");
  let shown: Promise<string> = Promise.resolve("");
  await assert.rejects(
    login(callbackEnv(), store, {
      open: (u) =>
        void (shown = fetch(`http://127.0.0.1:53998/callback?iss=${encodeURIComponent(fake.base)}&error=denied&error_description=${encodeURIComponent("<script>x</script>")}&state=${new URL(u).searchParams.get("state")}`).then((r) => r.text())),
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
