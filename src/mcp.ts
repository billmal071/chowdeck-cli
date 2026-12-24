// Minimal MCP client for Chowdeck's Streamable HTTP server: JSON-RPC over POST, no session ID.
// Tool results carry a business payload with `status` "success" or "failed" (isError: true).

import { clean } from "./fields.js";

const PROTOCOL_VERSION = "2025-06-18";

export class ChowdeckError extends Error {
  constructor(
    message: string,
    readonly tool?: string,
    readonly payload?: unknown,
    /**
     * True unless Chowdeck explicitly refused the request (status "failed", 401, 403, 429):
     * after a timeout, a 5xx or an unreadable reply, the action may still have happened.
     */
    readonly uncertain = false,
    /**
     * True when no answer came (a timeout, a 5xx, the network down), so the same request may
     * work later. Unlike `uncertain`, this is also true when the request was never sent.
     */
    readonly transient = uncertain,
  ) {
    super(message);
  }
}

/** True for a failure worth trying again later: no answer came, as opposed to a refusal. */
export const isTransient = (e: unknown): boolean => e instanceof TypeError || (e as { transient?: unknown } | null)?.transient === true; // fetch throws TypeError when the network is down

export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/** Returns a token; `rejected` is one the server just refused. */
type TokenSource = (rejected?: string) => Promise<string>;

export class McpClient {
  private nextId = 1;
  private protocol = PROTOCOL_VERSION;
  private ready?: Promise<void>;

  constructor(
    private readonly url: string,
    private readonly token: TokenSource,
    private readonly timeoutMs = 30_000,
  ) {}

  private async post(body: Record<string, unknown>, rejected?: string): Promise<Response> {
    const bearer = await this.token(rejected); // outside the try: "not signed in" is not a network failure
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": this.protocol,
          Authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify(body),
        redirect: "error", // a redirect would carry the request, and what is in it, to another address
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new ChowdeckError(`no response from Chowdeck (${(e as Error).message})`, undefined, undefined, true);
    }
    // A 401 is refused before the request is processed, so one retry with a fresh token is safe.
    if (res.status === 401 && rejected === undefined) return this.post(body, bearer);
    if (res.status === 401) throw new ChowdeckError("Chowdeck rejected the session; run `chowdeck login` again");
    if (res.status === 403) throw new ChowdeckError("this sign-in is not allowed to do that (missing scope?); run `chowdeck login` again");
    if (res.status === 429) {
      const after = res.headers.get("retry-after");
      throw new ChowdeckError(`Chowdeck is rate limiting requests; wait${after ? ` ${after}s` : " a while"} before trying again`);
    }
    return res;
  }

  private async request(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, params });
    if (!res.ok) throw new ChowdeckError(`Chowdeck MCP returned HTTP ${res.status}`, undefined, undefined, true);
    let msg: Record<string, unknown>;
    try {
      msg = await readMessage(res, id);
    } catch (e) {
      throw new ChowdeckError(`unreadable reply from Chowdeck (${(e as Error).message})`, undefined, undefined, true);
    }
    if (msg.error) {
      const e = msg.error as { message?: string };
      throw new ChowdeckError(typeof e.message === "string" ? clean(e.message) : "request failed", undefined, msg.error, true);
    }
    // No result and no error says nothing about what happened.
    if (msg.result === undefined || msg.result === null) throw new ChowdeckError("Chowdeck's reply had neither a result nor an error", undefined, msg, true);
    return msg.result as Record<string, unknown>;
  }

  private init(): Promise<void> {
    this.ready ??= (async () => {
      const r = await this.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "chowdeck-cli", version: "0.2.0" },
      });
      if (typeof r.protocolVersion === "string") this.protocol = r.protocolVersion;
      await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    })();
    return this.ready;
  }

  async listTools(): Promise<ToolInfo[]> {
    await this.init();
    return ((await this.request("tools/list", {})).tools ?? []) as ToolInfo[];
  }

  /** Signs in and greets the server, so that a call made next is sent without that wait. */
  async connect(tool?: string): Promise<void> {
    try {
      await this.init();
    } catch (e) {
      // No tool call was sent, so nothing about one is uncertain.
      this.ready = undefined;
      throw new ChowdeckError((e as Error).message, tool, undefined, false, isTransient(e));
    }
  }

  /** Calls a tool and returns its business payload; throws ChowdeckError when the tool failed. */
  async call(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    await this.connect(name);
    let result: Record<string, unknown>;
    try {
      result = await this.request("tools/call", { name, arguments: args });
    } catch (e) {
      if (e instanceof ChowdeckError) throw new ChowdeckError(e.message, name, e.payload, e.uncertain);
      throw e;
    }
    const payload = toolPayload(result);
    if (result.isError || payload.status === "failed") {
      throw new ChowdeckError(`${name} failed: ${failureMessage(payload)}`, name, payload, payload.status !== "failed");
    }
    return payload;
  }
}

/** Reads a JSON-RPC response from either a JSON body or an SSE stream. */
async function readMessage(res: Response, id: number): Promise<Record<string, unknown>> {
  const type = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (!type.includes("text/event-stream")) return JSON.parse(text) as Record<string, unknown>;
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    const msg = JSON.parse(data) as Record<string, unknown>;
    if (msg.id === id) return msg;
  }
  throw new ChowdeckError("the response stream ended without a reply");
}

/** The business payload: structuredContent when present, else JSON in the first text block. */
export function toolPayload(result: Record<string, unknown>): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as Record<string, unknown>;
  }
  const blocks = (result.content ?? []) as { type?: string; text?: string }[];
  const text = blocks.find((b) => b.type === "text")?.text ?? "";
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : { data: parsed };
  } catch {
    return { message: text };
  }
}

function failureMessage(payload: Record<string, unknown>): string {
  const err = payload.error as { message?: string } | string | undefined;
  // Chowdeck's words go into an error line, so they must not be able to start a line of their own.
  return clean(
    (typeof payload.message === "string" && payload.message) ||
      (typeof err === "string" ? err : typeof err?.message === "string" ? err.message : "") ||
      JSON.stringify(payload).slice(0, 300),
  );
}
