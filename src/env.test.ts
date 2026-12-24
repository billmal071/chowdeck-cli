import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CLIENT_ID, DEFAULT_REDIRECT_PORT, resolveEnv } from "./env.js";

const NAMES = ["CHOWDECK_ENV", "CHOWDECK_MCP_URL", "CHOWDECK_CLIENT_ID", "CHOWDECK_REDIRECT_PORT"];

/** Runs `fn` with only these CHOWDECK_ variables set, then puts the real ones back. */
function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const before = NAMES.map((n) => [n, process.env[n]] as const);
  for (const n of NAMES) delete process.env[n];
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [n, value] of before) {
      if (value === undefined) delete process.env[n];
      else process.env[n] = value;
    }
  }
}

test("production is the default, with Chowdeck's own server and this project's client", () => {
  assert.deepEqual(withEnv({}, () => resolveEnv(false)), { name: "production", mcpUrl: "https://api.chowdeck.com/mcp", clientId: DEFAULT_CLIENT_ID, redirectPort: DEFAULT_REDIRECT_PORT });
});

test("--sandbox wins over CHOWDECK_ENV, and sandbox has its own server", () => {
  assert.equal(withEnv({ CHOWDECK_ENV: "production" }, () => resolveEnv(true)).mcpUrl, "https://console-api.chowdeck.com/mcp");
  assert.equal(withEnv({ CHOWDECK_ENV: "sandbox" }, () => resolveEnv(false)).name, "sandbox");
});

test("an environment that is neither production nor sandbox is refused", () => {
  assert.throws(() => withEnv({ CHOWDECK_ENV: "staging" }, () => resolveEnv(false)), /CHOWDECK_ENV must be "production" or "sandbox", not "staging"/);
  assert.throws(() => withEnv({ CHOWDECK_ENV: "" }, () => resolveEnv(false)), /CHOWDECK_ENV must be/);
});

test("another server must use https, except on this computer", () => {
  for (const url of ["http://example.com/mcp", "http://127.0.0.1.example.com/mcp", "http://localhost.example.com/mcp", "ftp://127.0.0.1/mcp", "ws://localhost/mcp"]) {
    assert.throws(() => withEnv({ CHOWDECK_MCP_URL: url }, () => resolveEnv(false)), /must use https/, url);
  }
  for (const url of ["http://127.0.0.1:4000/mcp", "http://localhost:4000/mcp", "https://example.com/mcp"]) {
    assert.equal(withEnv({ CHOWDECK_MCP_URL: url }, () => resolveEnv(false)).mcpUrl, url);
  }
  assert.throws(() => withEnv({ CHOWDECK_MCP_URL: "not a url" }, () => resolveEnv(false)));
});

test("the client id and redirect port can be replaced, and a port that is not a number is ignored", () => {
  const env = withEnv({ CHOWDECK_CLIENT_ID: "https://example.com/client.json", CHOWDECK_REDIRECT_PORT: "6000" }, () => resolveEnv(false));
  assert.equal(env.clientId, "https://example.com/client.json");
  assert.equal(env.redirectPort, 6000);
  assert.equal(withEnv({ CHOWDECK_REDIRECT_PORT: "abc", CHOWDECK_CLIENT_ID: "" }, () => resolveEnv(false)).redirectPort, DEFAULT_REDIRECT_PORT);
  assert.equal(withEnv({ CHOWDECK_CLIENT_ID: "" }, () => resolveEnv(false)).clientId, DEFAULT_CLIENT_ID);
});
