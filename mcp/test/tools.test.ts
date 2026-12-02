import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { packGraph } from "../scripts/pack-graph.ts";
import {
  BudgetExceeded,
  GraphRequest,
  GraphStore,
  REQUEST_LIMITS,
  RequestBudget,
  type RequestLimits,
} from "../src/graph-store.ts";
import { TOOL_INPUT_SCHEMAS, createToolHandlers } from "../src/tools.ts";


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

class LimitedGraphStore extends GraphStore {
  constructor(
    private readonly fetcher: DirectoryAssets,
    private readonly limits: RequestLimits,
  ) {
    super(fetcher);
  }

  override request(): GraphRequest {
    return new GraphRequest(this.fetcher, new RequestBudget(this.limits));
  }
}

let output: string;
let handlers: ReturnType<typeof createToolHandlers>;

beforeAll(async () => {
  output = await mkdtemp(join(tmpdir(), "qaas-graph-tools-"));
  await packGraph(resolve("test/fixtures/tiny-graph.json"), output, {
    tag: "v1.2.3",
    commit: "abc123",
  });
  handlers = createToolHandlers(new GraphStore(new DirectoryAssets(output)));
});

afterAll(async () => {
  await rm(output, { recursive: true });
});

describe("Graphify tool contract", () => {
  it("freezes exactly the seven remote input schemas without project_path", () => {
    expect(Object.keys(TOOL_INPUT_SCHEMAS)).toEqual([
      "query_graph",
      "get_node",
      "get_neighbors",
      "get_community",
      "god_nodes",
      "graph_stats",
      "shortest_path",
    ]);
    expect(TOOL_INPUT_SCHEMAS.query_graph.properties).toHaveProperty("question");
    expect(TOOL_INPUT_SCHEMAS.query_graph.properties).not.toHaveProperty("project_path");
    expect(TOOL_INPUT_SCHEMAS.get_neighbors.properties).toEqual({
      label: { type: "string" },
      node_id: { type: "string", description: "Alias for label (node id)" },
      relation_filter: { type: "string", description: "Optional: filter by relation type" },
      token_budget: { type: "integer", default: 2000, description: "Max output tokens" },
    });
  });

  it("returns node details with source provenance", async () => {
    const result = await handlers.get_node({ label: "AlphaService" });

    expect(result.text).toContain("Node: AlphaService");
    expect(result.text).toContain("Source: src/alpha.ts L10");
    expect(result.qaas).toMatchObject({ release_tag: "v1.2.3", commit: "abc123", truncated: false });
  });

  it("returns both outgoing and incoming neighbors and filters relations", async () => {
    const both = await handlers.get_neighbors({ label: "BetaClient" });
    const filtered = await handlers.get_neighbors({ label: "BetaClient", relation_filter: "call" });

    expect(both.text).toContain("<-- AlphaService [calls]");
    expect(both.text).toContain("--> GammaConfig [references]");
    expect(filtered.text).toContain("AlphaService");
    expect(filtered.text).not.toContain("GammaConfig");
  });

  it("serves communities, god nodes, and graph statistics from summaries", async () => {
    const community = await handlers.get_community({ community_id: 0 });
    const gods = await handlers.god_nodes({ top_n: 1 });
    const stats = await handlers.graph_stats({});

    expect(community.text).toContain("Community 0 (2 nodes)");
    expect(community.text).toContain("AlphaService [src/alpha.ts]");
    expect(gods.text).toContain("1. BetaClient - 2 edges");
    expect(stats.text).toContain("Nodes: 3");
    expect(stats.text).toContain("Edges: 2");
    expect(stats.text).toContain("Built from release: v1.2.3 (abc123)");
  });

  it("finds directed and undirected shortest paths without false no-path results", async () => {
    const forward = await handlers.shortest_path({ source: "AlphaService", target: "GammaConfig" });
    const reverse = await handlers.shortest_path({ source: "GammaConfig", target: "AlphaService" });
    const undirected = await handlers.shortest_path({
      source: "GammaConfig",
      target: "AlphaService",
      undirected: true,
    });

    expect(forward.text).toContain("AlphaService -> BetaClient -> GammaConfig");
    expect(reverse.text).toContain("No directed path found");
    expect(undirected.text).toContain("GammaConfig -> BetaClient -> AlphaService");
  });

  it("queries with BFS or DFS and enforces documented depth", async () => {
    const bfs = await handlers.query_graph({ question: "AlphaService", mode: "bfs", depth: 2 });
    const dfs = await handlers.query_graph({ question: "AlphaService", mode: "dfs", depth: 2 });
    const natural = await handlers.query_graph({
      question: "How does AlphaService work?",
      depth: 2,
    });

    expect(bfs.text).toContain("AlphaService");
    expect(bfs.text).toContain("GammaConfig");
    expect(bfs.text).toContain(
      "EDGE repo::alpha -> repo::beta [relation=calls; context=call; confidence=EXTRACTED; source=src/alpha.ts L14]",
    );
    expect(dfs.text).toContain("AlphaService");
    expect(natural.text).toContain("GammaConfig");
    await expect(handlers.query_graph({ question: "alpha", depth: 0 })).rejects.toThrow(
      "depth must be between 1 and 6",
    );
  });
});

describe("request budgets", () => {
  it("uses the approved fixed production limits", () => {
    expect(REQUEST_LIMITS).toEqual({
      assetFetches: 12,
      concurrentAssetFetches: 2,
      decodedAssetBytes: 1024 * 1024,
      visitedNodes: 500,
      resultNodes: 100,
      renderedBytes: 32 * 1024,
    });
  });

  it.each([
    ["asset_fetches", (budget: RequestBudget) => budget.startFetch()],
    ["decoded_asset_bytes", (budget: RequestBudget) => budget.addDecodedBytes(2)],
    ["visited_nodes", (budget: RequestBudget) => budget.visitNode()],
    ["result_nodes", (budget: RequestBudget) => budget.addResult()],
  ])("reports deterministic %s exhaustion", (reason, exhaust) => {
    const budget = new RequestBudget({
      assetFetches: 0,
      concurrentAssetFetches: 2,
      decodedAssetBytes: 1,
      visitedNodes: 0,
      resultNodes: 0,
      renderedBytes: 1,
    });
    expect(() => exhaust(budget)).toThrowError(BudgetExceeded);
    try {
      exhaust(budget);
    } catch (error) {
      expect((error as BudgetExceeded).reason).toBe(reason);
    }
  });

  it("never permits more than the concurrent asset limit", () => {
    const budget = new RequestBudget({ ...REQUEST_LIMITS, concurrentAssetFetches: 2 });
    budget.startFetch();
    budget.startFetch();
    expect(() => budget.startFetch()).toThrowError(/concurrent_asset_fetches/);
    budget.finishFetch();
    budget.startFetch();
    expect(budget.snapshot().peak_concurrent_asset_fetches).toBe(2);
  });

  it("truncates rendered UTF-8 output and records the exhausted budget", () => {
    const budget = new RequestBudget({ ...REQUEST_LIMITS, renderedBytes: 8 });
    expect(budget.render("1234567890", 2000)).toBe("12345678");
    expect(budget.snapshot()).toMatchObject({ truncated: true, exhausted_budget: "rendered_bytes" });
  });

  it("returns deterministic truncation metadata when a tool exhausts asset fetches", async () => {
    const result = await handlers.query_graph({
      question: "one two three four five six seven eight nine ten eleven twelve thirteen fourteen",
    });

    expect(result.text).toContain("Query truncated before seed selection");
    expect(result.qaas).toMatchObject({
      truncated: true,
      exhausted_budget: "asset_fetches",
      asset_fetches: 12,
    });
  });

  it("never labels a partially rendered path as a complete shortest path", async () => {
    const limited = createToolHandlers(new LimitedGraphStore(new DirectoryAssets(output), {
      ...REQUEST_LIMITS,
      assetFetches: 7,
    }));

    const result = await limited.shortest_path({
      source: "AlphaService",
      target: "GammaConfig",
    });

    expect(result.qaas).toMatchObject({ truncated: true, exhausted_budget: "asset_fetches" });
    expect(result.text).not.toContain("Directed shortest path:");
    expect(result.text).toContain("Path found, but display was truncated");
    expect(result.text).toContain("repo::alpha -> repo::beta -> repo::gamma");
  });
});
