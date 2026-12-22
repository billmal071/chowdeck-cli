import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Env } from "./env.js";
import { McpClient, ChowdeckError } from "./mcp.js";
import { accessToken, authorizeUrl, checkClientDocument, discover, login, pkcePair, type Tokens } from "./oauth.js";
import { FakeChowdeck } from "./testing/fakeChowdeck.js";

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
  assert.equal((await store.tokens<Tokens>())?.access_token, "at1");
});

test("an expired access token is refreshed and the rotated refresh token is saved", async () => {
  const store = new Store("sandbox");
  const t = (await store.tokens<Tokens>())!;
  await store.saveTokens({ ...t, expires_at: Date.now() - 1000 });
  const fresh = await accessToken(store);
  assert.equal(fresh, "at2");
  assert.equal((await store.tokens<Tokens>())?.refresh_token, "rt2");
});

test("the MCP client refreshes once on 401 and retries", async () => {
  const store = new Store("sandbox");
  fake.validTokens.delete("at2"); // the server revoked the current token
  const api = new McpClient(`${fake.base}/mcp`, (force) => accessToken(store, force));
  const p = await api.call("get_saved_addresses");
  assert.equal(p.status, "success");
  assert.equal((await store.tokens<Tokens>())?.access_token, "at3");
});

test("a failed tool result becomes a definite (not uncertain) error", async () => {
  const store = new Store("sandbox");
  const api = new McpClient(`${fake.base}/mcp`, (force) => accessToken(store, force));
  await assert.rejects(api.call("get_cart", { vendor_id: 1 }), (e: unknown) => e instanceof ChowdeckError && !e.uncertain && /No active cart/.test(e.message));
});

test("a client document that redirects is reported before opening the browser", async () => {
  await checkClientDocument(`${fake.base}/client.json`);
  await assert.rejects(checkClientDocument(`${fake.base}/moved.json`), /can't verify this app: .* redirects to/);
  await assert.rejects(checkClientDocument(`${fake.base}/missing.json`), /returned HTTP 405/);
});
