// Which Chowdeck MCP server the CLI talks to. Production and sandbox have separate
// accounts, tokens, addresses, carts and orders, so all local state is kept per environment.

export type EnvName = "production" | "sandbox";

const MCP_URLS: Record<EnvName, string> = {
  production: "https://api.chowdeck.com/mcp",
  sandbox: "https://console-api.chowdeck.com/mcp",
};

/** OAuth client ID: a Client ID Metadata Document served from the project's
 * GitHub Pages site. It must be the final URL: Chowdeck does not follow redirects, so if the
 * Pages domain changes, change it here and in docs/oauth/client.json. */
export const DEFAULT_CLIENT_ID = "https://chowdeck.godofshinobi.dev/oauth/client.json";
export const DEFAULT_REDIRECT_PORT = 53682;

export interface Env {
  name: EnvName;
  mcpUrl: string;
  clientId: string;
  redirectPort: number;
}

export function resolveEnv(sandboxFlag: boolean): Env {
  const raw = sandboxFlag ? "sandbox" : (process.env.CHOWDECK_ENV ?? "production");
  if (raw !== "production" && raw !== "sandbox") throw new Error(`CHOWDECK_ENV must be "production" or "sandbox", not "${raw}"`);
  const mcpUrl = process.env.CHOWDECK_MCP_URL || MCP_URLS[raw];
  const url = new URL(mcpUrl);
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new Error("CHOWDECK_MCP_URL must use https (plain http only for 127.0.0.1/localhost)");
  }
  return {
    name: raw,
    mcpUrl,
    clientId: process.env.CHOWDECK_CLIENT_ID || DEFAULT_CLIENT_ID,
    redirectPort: Number(process.env.CHOWDECK_REDIRECT_PORT) || DEFAULT_REDIRECT_PORT,
  };
}
