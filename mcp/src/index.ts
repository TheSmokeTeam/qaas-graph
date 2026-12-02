import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";

import type { AssetFetcher } from "./graph-store.ts";
import { GraphStore } from "./graph-store.ts";
import { registerGraphTools } from "./tools.ts";


const MCP_HOST = "mcp.qaas.online";
const MCP_ALPHA_HOST = /^qaas-graph-mcp-alpha\.[a-z0-9-]+\.workers\.dev$/;
const MCP_ROUTE = "/mcp";

export interface Env {
  ASSETS: AssetFetcher;
}

export function createGraphServer(assets: AssetFetcher): McpServer {
  const server = new McpServer({ name: "qaas-graph", version: "1.0.0" });
  registerGraphTools(server, new GraphStore(assets));
  return server;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname !== MCP_HOST && !MCP_ALPHA_HOST.test(url.hostname)) {
      return new Response("Forbidden", { status: 403 });
    }
    if (request.headers.has("origin")) return new Response("Forbidden", { status: 403 });
    if (url.pathname !== MCP_ROUTE) return new Response("Not found", { status: 404 });

    const handler = createMcpHandler(
      () => createGraphServer(env.ASSETS),
      {
        route: MCP_ROUTE,
        allowedHostnames: [url.hostname],
        allowedOriginHostnames: [],
        corsOptions: false,
      },
    );
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
