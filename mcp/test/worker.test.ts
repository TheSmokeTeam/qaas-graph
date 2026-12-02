import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { packGraph } from "../scripts/pack-graph.ts";
import worker, { type Env } from "../src/index.ts";


class DirectoryAssets {
  constructor(private readonly directory: string) {}

  async fetch(input: RequestInfo | URL): Promise<Response> {
    const request = new Request(input);
    try {
      return new Response(await readFile(join(this.directory, new URL(request.url).pathname), "utf8"));
    } catch {
      return new Response("not found", { status: 404 });
    }
  }
}

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext;
let output: string;
let env: Env;

async function call(body: Record<string, unknown>): Promise<Response> {
  return worker.fetch(new Request("https://mcp.qaas.online/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      host: "mcp.qaas.online",
    },
    body: JSON.stringify(body),
  }), env, ctx);
}

async function responseJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
    if (!data) throw new Error(`Missing SSE data: ${text}`);
    return JSON.parse(data) as T;
  }
  return JSON.parse(text) as T;
}

beforeAll(async () => {
  output = await mkdtemp(join(tmpdir(), "qaas-worker-test-"));
  await packGraph(resolve("test/fixtures/tiny-graph.json"), output, {
    tag: "1.0.0",
    commit: "abc123",
  });
  env = { ASSETS: new DirectoryAssets(output) };
});

afterAll(async () => {
  await rm(output, { recursive: true });
});

describe("public MCP Worker boundary", () => {
  it("rejects every browser Origin and every foreign hostname", async () => {
    const origin = await worker.fetch(new Request("https://mcp.qaas.online/mcp", {
      headers: { origin: "https://mcp.qaas.online" },
    }), env, ctx);
    const host = await worker.fetch(new Request("https://other.example/mcp"), env, ctx);

    expect(origin.status).toBe(403);
    expect(host.status).toBe(403);
  });

  it("accepts only the alpha Worker preview hostname", async () => {
    const preview = await worker.fetch(new Request(
      "https://alpha-qaas-graph-mcp.example.workers.dev/mcp",
      {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          host: "alpha-qaas-graph-mcp.example.workers.dev",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
        }),
      },
    ), env, ctx);
    const foreignPreview = await worker.fetch(
      new Request("https://other.example.workers.dev/mcp"),
      env,
      ctx,
    );

    expect(preview.status).toBe(200);
    expect(foreignPreview.status).toBe(403);
  });

  it("serves only the exact /mcp route and never exposes packed assets", async () => {
    const root = await worker.fetch(new Request("https://mcp.qaas.online/"), env, ctx);
    const asset = await worker.fetch(
      new Request("https://mcp.qaas.online/manifest.json"),
      env,
      ctx,
    );

    expect(root.status).toBe(404);
    expect(asset.status).toBe(404);
  });

  it("speaks MCP and publishes exactly the seven Graphify tools", async () => {
    const initialized = await call({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      },
    });
    const listed = await call({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const stats = await call({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "graph_stats", arguments: {} },
    });

    expect(initialized.status).toBe(200);
    expect(listed.status).toBe(200);
    const body = await responseJson<{ result: { tools: Array<{ name: string }> } }>(listed);
    expect(body.result.tools.map((tool) => tool.name)).toEqual([
      "query_graph",
      "get_node",
      "get_neighbors",
      "get_community",
      "god_nodes",
      "graph_stats",
      "shortest_path",
    ]);
    const statsBody = await responseJson<{
      result: { structuredContent: { qaas: { release_tag: string } } };
    }>(stats);
    expect(statsBody.result.structuredContent.qaas.release_tag).toBe("1.0.0");
  });
});
