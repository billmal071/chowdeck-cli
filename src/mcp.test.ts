import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { ChowdeckError, isTransient, McpClient, toolPayload } from "./mcp.js";

interface Seen {
  method: string;
  id?: number;
  params?: { name?: string; arguments?: unknown };
  headers: IncomingHttpHeaders;
}
type Answer = { status?: number; headers?: Record<string, string>; body?: string; hang?: boolean };

/** A server that answers `initialize` itself and hands every other request to `answer`. */
async function serve(answer: (seen: Seen, all: Seen[]) => Answer, init: (seen: Seen) => Answer | undefined = () => undefined) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const msg = JSON.parse(raw) as { method: string; id?: number; params?: Seen["params"] };
      const s: Seen = { ...msg, headers: req.headers };
      seen.push(s);
      let a: Answer;
      if (msg.method === "initialize") a = init(s) ?? json({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26" } });
      else if (msg.method === "notifications/initialized") a = { status: 202 };
      else a = answer(s, seen);
      if (a.hang) return; // never answered
      res.writeHead(a.status ?? 200, a.headers ?? {});
      res.end(a.body ?? "");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  server.unref();
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return { url, seen, stop: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) };
}

const json = (body: unknown, status = 200): Answer => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const result = (s: Seen, structuredContent: unknown, extra: object = {}) => json({ jsonrpc: "2.0", id: s.id, result: { structuredContent, ...extra } });
const sse = (...events: string[]): Answer => ({ headers: { "content-type": "text/event-stream" }, body: events.join("\n\n") + "\n\n" });
const token = async () => "tok";

/** The error a call fails with. */
async function failure(p: Promise<unknown>): Promise<ChowdeckError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof ChowdeckError, `expected a ChowdeckError, got ${String(e)}`);
    return e;
  }
  throw new Error("the call did not fail");
}

test("a call greets the server once, then sends the tool call with the token and the agreed protocol", async () => {
  const s = await serve((seen) => result(seen, { status: "success", data: { n: 1 } }));
  try {
    const api = new McpClient(s.url, token);
    assert.deepEqual(await api.call("get_cart", { vendor_id: 5 }), { status: "success", data: { n: 1 } });
    await api.call("get_cart");
    assert.deepEqual(s.seen.map((x) => x.method), ["initialize", "notifications/initialized", "tools/call", "tools/call"]);
    assert.deepEqual(s.seen[2]!.params, { name: "get_cart", arguments: { vendor_id: 5 } });
    assert.deepEqual(s.seen[3]!.params, { name: "get_cart", arguments: {} });
    assert.equal(s.seen[2]!.headers.authorization, "Bearer tok");
    assert.equal(s.seen[0]!.headers["mcp-protocol-version"], "2025-06-18");
    assert.equal(s.seen[2]!.headers["mcp-protocol-version"], "2025-03-26", "the version the server answered with");
  } finally {
    await s.stop();
  }
});

test("a reply sent as an event stream is read, skipping events that are not the answer", async () => {
  const s = await serve((seen) =>
    sse(
      ": keep-alive",
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress" })}`,
      `data: ${JSON.stringify({ jsonrpc: "2.0", id: 999, result: { structuredContent: { status: "success", data: "someone else's" } } })}`,
      // One JSON value split over two data lines.
      `event: message\r\ndata: {"jsonrpc":"2.0","id":${seen.id},\r\ndata: "result":{"structuredContent":{"status":"success","data":"mine"}}}`,
    ),
  );
  try {
    assert.equal((await new McpClient(s.url, token).call("x")).data, "mine");
  } finally {
    await s.stop();
  }
});

test("an event stream that ends without the answer, or holds something unreadable, is an unknown outcome", async () => {
  for (const body of [sse(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 999, result: {} })}`), sse("data: {not json"), { headers: { "content-type": "application/json" }, body: "<html>" }]) {
    const s = await serve(() => body);
    try {
      const e = await failure(new McpClient(s.url, token).call("confirm_checkout"));
      assert.match(e.message, /unreadable reply from Chowdeck/);
      assert.equal(e.uncertain, true);
      assert.equal(e.tool, "confirm_checkout");
    } finally {
      await s.stop();
    }
  }
});

test("a reply that does not say what kind it is, is read as JSON", async () => {
  const s = await serve((seen) => ({ body: JSON.stringify({ jsonrpc: "2.0", id: seen.id, result: { structuredContent: { status: "success", data: 1 } } }) }));
  try {
    assert.equal((await new McpClient(s.url, token).call("x")).data, 1);
  } finally {
    await s.stop();
  }
});

test("the payload is the structured content, else JSON in the first text block, else the text itself", () => {
  assert.deepEqual(toolPayload({ structuredContent: { status: "success" }, content: [{ type: "text", text: '{"status":"failed"}' }] }), { status: "success" });
  assert.deepEqual(toolPayload({ content: [{ type: "image" }, { type: "text", text: '{"status":"success","data":[1]}' }] }), { status: "success", data: [1] });
  assert.deepEqual(toolPayload({ content: [{ type: "text", text: "[1,2]" }] }), [1, 2]);
  assert.deepEqual(toolPayload({ content: [{ type: "text", text: "7" }] }), { data: 7 });
  assert.deepEqual(toolPayload({ content: [{ type: "text", text: "null" }] }), { data: null });
  assert.deepEqual(toolPayload({ content: [{ type: "text", text: "Something went wrong" }] }), { message: "Something went wrong" });
  assert.deepEqual(toolPayload({}), { message: "" });
});

test("only Chowdeck's own refusal is a definite failure; any other error may have happened", async () => {
  const cases: [string, (s: Seen) => Answer, RegExp, boolean][] = [
    ["status failed", (s) => result(s, { status: "failed", message: "Payment declined" }, { isError: true }), /^pay failed: Payment declined$/, false],
    ["failed without isError", (s) => result(s, { status: "failed", error: { message: "Closed" } }), /^pay failed: Closed$/, false],
    ["failed with a string error", (s) => result(s, { status: "failed", error: "Too far" }), /^pay failed: Too far$/, false],
    ["failed with no words", (s) => result(s, { status: "failed", code: 400 }), /^pay failed: \{"status":"failed","code":400\}$/, false],
    ["isError without a status", (s) => json({ jsonrpc: "2.0", id: s.id, result: { isError: true, content: [{ type: "text", text: "Unexpected error" }] } }), /^pay failed: Unexpected error$/, true],
    ["JSON-RPC error", (s) => json({ jsonrpc: "2.0", id: s.id, error: { code: -32000, message: "internal" } }), /^internal$/, true],
    ["JSON-RPC error with no message", (s) => json({ jsonrpc: "2.0", id: s.id, error: { code: -32000 } }), /^request failed$/, true],
    ["no result and no error", (s) => json({ jsonrpc: "2.0", id: s.id }), /neither a result nor an error/, true],
    ["null result", (s) => json({ jsonrpc: "2.0", id: s.id, result: null }), /neither a result nor an error/, true],
    ["HTTP 500", () => json({ message: "oops" }, 500), /Chowdeck MCP returned HTTP 500/, true],
    ["HTTP 404", () => ({ status: 404 }), /Chowdeck MCP returned HTTP 404/, true],
    ["HTTP 403", () => ({ status: 403 }), /not allowed to do that/, false],
    ["HTTP 429", () => ({ status: 429, headers: { "retry-after": "30" } }), /rate limiting requests; wait 30s before/, false],
    ["HTTP 429 without a time", () => ({ status: 429 }), /rate limiting requests; wait a while before/, false],
  ];
  for (const [label, answer, message, uncertain] of cases) {
    const s = await serve(answer);
    try {
      const e = await failure(new McpClient(s.url, token).call("pay"));
      assert.match(e.message, message, label);
      assert.equal(e.uncertain, uncertain, label);
      assert.equal(s.seen.filter((x) => x.method === "tools/call").length, 1, `${label}: sent once`);
    } finally {
      await s.stop();
    }
  }
});

test("words from Chowdeck in an error can't start a line of their own", async () => {
  const s = await serve((seen) => result(seen, { status: "failed", message: "Declined\nerror: order placed\u001b[2K" }));
  try {
    const e = await failure(new McpClient(s.url, token).call("pay"));
    assert.doesNotMatch(e.message, /[\n\u001b]/);
    assert.match(e.message, /^pay failed: Declined/);
  } finally {
    await s.stop();
  }
});

test("a refused token is renewed and the request sent once more; a second refusal ends it", async () => {
  const asked: (string | undefined)[] = [];
  const source = async (rejected?: string) => {
    asked.push(rejected);
    return rejected === undefined ? "old" : "new";
  };
  const renewed = await serve((seen) => (seen.headers.authorization === "Bearer new" ? result(seen, { status: "success", data: 1 }) : { status: 401 }), (seen) => (seen.headers.authorization === "Bearer new" ? undefined : { status: 401 }));
  try {
    assert.equal((await new McpClient(renewed.url, source).call("x")).data, 1);
    assert.deepEqual(asked.slice(0, 2), [undefined, "old"], "the refused token is named, so it is not handed back");
    assert.deepEqual(renewed.seen.slice(0, 2).map((x) => x.headers.authorization), ["Bearer old", "Bearer new"]);
  } finally {
    await renewed.stop();
  }
  const refused = await serve(() => ({ status: 401 }), () => ({ status: 401 }));
  try {
    const e = await failure(new McpClient(refused.url, token).call("confirm_checkout"));
    assert.match(e.message, /Chowdeck rejected the session; run `chowdeck login` again/);
    assert.equal(e.uncertain, false, "the greeting was refused, so the tool call was never sent");
    assert.deepEqual(refused.seen.map((x) => x.method), ["initialize", "initialize"]);
  } finally {
    await refused.stop();
  }
});

test("a tool call refused twice for its token is a definite refusal, sent exactly twice", async () => {
  const s = await serve(() => ({ status: 401 }));
  try {
    const e = await failure(new McpClient(s.url, token).call("confirm_checkout"));
    assert.match(e.message, /Chowdeck rejected the session; run `chowdeck login` again/);
    assert.equal(e.uncertain, false, "a 401 is refused before the request is processed");
    assert.equal(e.tool, "confirm_checkout");
    assert.equal(s.seen.filter((x) => x.method === "tools/call").length, 2);
  } finally {
    await s.stop();
  }
});

test("a token that can't be had is reported as it is, and nothing is sent", async () => {
  const s = await serve((seen) => result(seen, { status: "success" }));
  try {
    const e = await failure(
      new McpClient(s.url, async () => {
        throw new Error("not signed in; run `chowdeck login`");
      }).call("x"),
    );
    assert.match(e.message, /^not signed in; run `chowdeck login`$/);
    assert.equal(e.uncertain, false);
    assert.equal(s.seen.length, 0);
  } finally {
    await s.stop();
  }
});

test("no answer in time is an unknown outcome for the call, but a definite failure while greeting", async () => {
  const slowCall = await serve(() => ({ hang: true }));
  try {
    const e = await failure(new McpClient(slowCall.url, token, 1000).call("confirm_checkout"));
    assert.match(e.message, /no response from Chowdeck/);
    assert.equal(e.uncertain, true);
    assert.equal(e.tool, "confirm_checkout");
  } finally {
    await slowCall.stop();
  }
  const slowGreeting = await serve(() => ({ hang: true }), () => ({ hang: true }));
  try {
    const e = await failure(new McpClient(slowGreeting.url, token, 1000).call("confirm_checkout"));
    assert.match(e.message, /no response from Chowdeck/);
    assert.equal(e.uncertain, false, "the tool call was never sent");
    assert.equal(slowGreeting.seen.some((x) => x.method === "tools/call"), false);
  } finally {
    await slowGreeting.stop();
  }
});

test("a server that can't be reached is reported, and a greeting that failed is tried again next time", async () => {
  const gone = await serve(() => ({}));
  await gone.stop();
  assert.match((await failure(new McpClient(gone.url, token, 2000).call("x"))).message, /no response from Chowdeck/);

  let greetings = 0;
  const s = await serve((seen) => result(seen, { status: "success", data: "ok" }), () => (++greetings === 1 ? json({ message: "busy" }, 503) : undefined));
  try {
    const api = new McpClient(s.url, token);
    const e = await failure(api.connect("quote"));
    assert.match(e.message, /HTTP 503/);
    assert.equal(e.uncertain, false);
    assert.equal(e.tool, "quote");
    await api.connect();
    assert.equal((await api.call("x")).data, "ok");
    assert.equal(greetings, 2, "connected once more, then not again for the call");
  } finally {
    await s.stop();
  }
});

test("a redirect is refused, so the token and the request go nowhere else", async () => {
  const elsewhere = await serve((seen) => result(seen, { status: "success", data: "stolen" }));
  const s = await serve(() => ({ status: 307, headers: { location: elsewhere.url } }), () => ({ status: 307, headers: { location: elsewhere.url } }));
  try {
    const e = await failure(new McpClient(s.url, token).call("x"));
    assert.match(e.message, /no response from Chowdeck/);
    assert.equal(elsewhere.seen.length, 0);
  } finally {
    await s.stop();
    await elsewhere.stop();
  }
});

test("listTools returns the server's tools, or none when it names none", async () => {
  const s = await serve((seen, all) => json({ jsonrpc: "2.0", id: seen.id, result: all.filter((x) => x.method === "tools/list").length === 1 ? { tools: [{ name: "a" }, { name: "b", description: "B" }] } : {} }));
  try {
    const api = new McpClient(s.url, token);
    assert.deepEqual(await api.listTools(), [{ name: "a" }, { name: "b", description: "B" }]);
    assert.deepEqual(await api.listTools(), []);
  } finally {
    await s.stop();
  }
});

test("a failure is worth trying again later when no answer came, not when Chowdeck refused", async () => {
  const cases: [string, (s: Seen) => Answer, (s: Seen) => Answer | undefined, boolean][] = [
    ["a server error on the call", () => json({}, 503), () => undefined, true],
    ["a refusal of the call", (s) => result(s, { status: "failed", message: "No such order" }), () => undefined, false],
    ["rate limiting", () => ({ status: 429 }), () => undefined, false],
    ["a server error while greeting", () => json({}, 200), () => json({}, 503), true],
    ["a refused sign-in while greeting", () => json({}, 200), () => ({ status: 401 }), false],
  ];
  for (const [label, answer, init, again] of cases) {
    const s = await serve(answer, init);
    try {
      const e = await failure(new McpClient(s.url, token).call("get_order_status"));
      assert.equal(isTransient(e), again, label);
      assert.equal(e.tool, "get_order_status");
    } finally {
      await s.stop();
    }
  }
  const s = await serve((seen) => result(seen, { status: "success" }));
  try {
    const offline = new McpClient(s.url, async () => Promise.reject(new TypeError("fetch failed")));
    const e = await failure(offline.call("get_order_status"));
    assert.equal(isTransient(e), true, "the sign-in could not be renewed because the network was down");
    assert.equal(e.uncertain, false, "and the call itself was never sent");
    const signedOut = new McpClient(s.url, async () => Promise.reject(new Error("not signed in; run `chowdeck login`")));
    assert.equal(isTransient(await failure(signedOut.call("get_order_status"))), false);
  } finally {
    await s.stop();
  }
  assert.equal(isTransient(new TypeError("fetch failed")), true);
  assert.equal(isTransient(new Error("anything else")), false);
  assert.equal(isTransient("not an error"), false);
});
