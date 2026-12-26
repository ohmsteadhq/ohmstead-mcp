// The MCP's version, from the npm package so there is one place to bump, and the client name it sends
// to Supabase. The request logs show X-Client-Info, so they tell which MCP versions are still in use.
import { version } from "../package.json";

export const VERSION: string = version;

/** supabase-js `global.headers`: replaces its own X-Client-Info ("supabase-js/2.x; runtime=node; …"). */
export const clientHeaders = (transport: "stdio" | "hosted"): Record<string, string> => ({
  "X-Client-Info": [
    `ohmstead-mcp/${VERSION}`,
    `transport=${transport}`,
    ...(transport === "stdio" ? ["runtime=node", `runtime-version=${process.versions.node}`] : []),
  ].join("; "),
});
