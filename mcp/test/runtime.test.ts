import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";


const worker = exports as unknown as {
  default: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
};

async function rpc(body: Record<string, unknown>) {
  const response = await worker.default.fetch(new Request("https://qaas-graph-mcp.smoketeam1502.workers.dev/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      host: "qaas-graph-mcp.smoketeam1502.workers.dev",
    },
    body: JSON.stringify(body),
  }));
  const text = await response.text();
  const data = response.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").find((line: string) => line.startsWith("data: "))?.slice(6)
    : text;
  return { response, body: data ? JSON.parse(data) : undefined };
}

describe("Cloudflare runtime", () => {
  it("serves the packed graph through the seven-tool MCP contract", async () => {
    const initialized = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "runtime-test", version: "1.0.0" },
      },
    });
    const listed = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const stats = await rpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "graph_stats", arguments: {} },
    });

    expect(initialized.response.status).toBe(200);
    expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "query_graph",
      "get_node",
      "get_neighbors",
      "get_community",
      "god_nodes",
      "graph_stats",
      "shortest_path",
    ]);
    expect(stats.body.result.structuredContent.qaas.release_tag).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
    expect(stats.body.result.content[0].text).toMatch(/Nodes: [1-9][0-9]*/);
  });

  it("keeps direct assets private in the Workers runtime", async () => {
    const response = await worker.default.fetch(
      "https://qaas-graph-mcp.smoketeam1502.workers.dev/manifest.json",
    );
    expect(response.status).toBe(404);
  });
});
