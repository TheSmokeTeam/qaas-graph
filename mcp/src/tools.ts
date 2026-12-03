import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";

import {
  BudgetExceeded,
  GraphLink,
  GraphNode,
  GraphRequest,
  GraphStore,
  PackManifest,
} from "./graph-store.ts";


export const TOOL_INPUT_SCHEMAS = {
  query_graph: {
    type: "object",
    properties: {
      question: { type: "string", description: "Natural language question or keyword search" },
      mode: {
        type: "string",
        enum: ["bfs", "dfs"],
        default: "bfs",
        description: "bfs=broad context, dfs=trace a specific path",
      },
      depth: { type: "integer", default: 3, description: "Traversal depth (1-6)" },
      token_budget: { type: "integer", default: 2000, description: "Max output tokens" },
      context_filter: {
        type: "array",
        items: { type: "string" },
        description: "Optional explicit edge-context filter, e.g. ['call', 'field']",
      },
    },
    required: ["question"],
  },
  get_node: {
    type: "object",
    properties: {
      label: { type: "string", description: "Node label or ID to look up" },
      node_id: { type: "string", description: "Alias for label (node id)" },
    },
  },
  get_neighbors: {
    type: "object",
    properties: {
      label: { type: "string" },
      node_id: { type: "string", description: "Alias for label (node id)" },
      relation_filter: { type: "string", description: "Optional: filter by relation type" },
      token_budget: { type: "integer", default: 2000, description: "Max output tokens" },
    },
  },
  get_community: {
    type: "object",
    properties: {
      community_id: { type: "integer", description: "Community ID (0-indexed by size)" },
      token_budget: { type: "integer", default: 2000, description: "Max output tokens" },
    },
    required: ["community_id"],
  },
  god_nodes: {
    type: "object",
    properties: {
      top_n: { type: "integer", default: 10 },
      exclude_hubs_percentile: {
        type: "number",
        description: "Suppress nodes whose degree exceeds this percentile (0-100) of the degree distribution, matching cluster()'s hub exclusion",
      },
    },
  },
  graph_stats: { type: "object", properties: {} },
  shortest_path: {
    type: "object",
    properties: {
      source: { type: "string", description: "Source concept label or keyword" },
      target: { type: "string", description: "Target concept label or keyword" },
      max_hops: { type: "integer", default: 8, description: "Maximum hops to consider" },
      undirected: {
        type: "boolean",
        default: false,
        description: "Ignore stored edge direction when searching",
      },
    },
    required: ["source", "target"],
  },
} as const;

type QueryGraphInput = {
  question: string;
  mode?: "bfs" | "dfs";
  depth?: number;
  token_budget?: number;
  context_filter?: string[];
};
type NodeInput = { label?: string; node_id?: string };
type NeighborInput = NodeInput & { relation_filter?: string; token_budget?: number };
type CommunityInput = { community_id: number; token_budget?: number };
type GodNodesInput = { top_n?: number; exclude_hubs_percentile?: number };
type ShortestPathInput = {
  source: string;
  target: string;
  max_hops?: number;
  undirected?: boolean;
};
type ToolOutput = { text: string; qaas: Record<string, unknown> };

function nodeName(node: GraphNode): string {
  return String(node.label ?? node.id);
}

function source(node: GraphNode | GraphLink): string {
  const file = String(node.source_file ?? "unknown");
  const location = String(node.source_location ?? "");
  return `${file}${location ? ` ${location}` : ""}`;
}

function selectedNode(input: NodeInput): string {
  const value = input.label ?? input.node_id;
  if (!value) throw new Error("label or node_id is required");
  return value;
}

function relationMatches(link: GraphLink, filter?: string): boolean {
  if (!filter) return true;
  const wanted = filter.toLowerCase();
  return String(link.relation ?? "").toLowerCase().includes(wanted);
}

function contextMatches(link: GraphLink, filters: string[]): boolean {
  if (filters.length === 0) return true;
  const values = [link.context, link.relation].map((value) => String(value ?? "").toLowerCase());
  return filters.some((filter) => values.some((value) => value.includes(filter.toLowerCase())));
}

function edgeKey(link: GraphLink): string {
  return [
    link.source,
    link.target,
    String(link.relation ?? ""),
    String(link.context ?? ""),
    String(link.confidence ?? ""),
    source(link),
  ].join("\u0000");
}

function edgeLine(link: GraphLink): string {
  return `EDGE ${link.source} -> ${link.target} [relation=${String(link.relation ?? "related")}; context=${String(link.context ?? "unknown")}; confidence=${String(link.confidence ?? "unknown")}; source=${source(link)}]`;
}

async function complete(
  request: GraphRequest,
  lines: string[],
  tokenBudget = 2000,
  manifest?: PackManifest,
): Promise<ToolOutput> {
  const pack = manifest ?? await request.manifest();
  const text = request.budget.render(lines.join("\n"), tokenBudget);
  return {
    text,
    qaas: {
      release_tag: pack.release?.tag ?? null,
      commit: pack.release?.commit ?? null,
      graph_sha256: pack.graph_sha256,
      graphify_version: pack.graphify_version,
      ...request.budget.snapshot(),
    },
  };
}

function noteExhaustion(lines: string[], error: BudgetExceeded): void {
  lines.push(`Results truncated: request budget exhausted (${error.reason}).`);
}

export function createToolHandlers(store: GraphStore) {
  return {
    async get_node(input: NodeInput): Promise<ToolOutput> {
      const request = store.request();
      const manifest = await request.manifest();
      try {
        const node = await request.resolve(selectedNode(input));
        request.budget.addResult();
        return complete(request, [
          `Node: ${nodeName(node)}`,
          `ID: ${node.id}`,
          `Source: ${source(node)}`,
          `Type: ${String(node.file_type ?? "unknown")}`,
          `Community: ${String(node.community ?? "unknown")}${node.community_name ? ` (${String(node.community_name)})` : ""}`,
        ], 2000, manifest);
      } catch (error) {
        if (!(error instanceof BudgetExceeded)) throw error;
        return complete(request, [
          `Node lookup truncated: request budget exhausted (${error.reason}).`,
        ], 2000, manifest);
      }
    },

    async get_neighbors(input: NeighborInput): Promise<ToolOutput> {
      const request = store.request();
      const manifest = await request.manifest();
      const lines = ["Neighbor lookup:"];
      try {
        const node = await request.resolve(selectedNode(input));
        lines[0] = `Neighbors of ${nodeName(node)} (${node.id}):`;
        const edges = await request.adjacency(node.id);
        for (const [direction, links] of [["out", edges.out], ["in", edges.in]] as const) {
          for (const link of links) {
            if (!relationMatches(link, input.relation_filter)) continue;
            const neighbor = await request.node(direction === "out" ? link.target : link.source);
            if (!neighbor) continue;
            request.budget.addResult();
            lines.push(
              `${direction === "out" ? "-->" : "<--"} ${nodeName(neighbor)} [${String(link.relation ?? "related")}] at=${source(link)}`,
            );
          }
        }
      } catch (error) {
        if (!(error instanceof BudgetExceeded)) throw error;
        noteExhaustion(lines, error);
      }
      if (lines.length === 1) lines.push("No matching neighbors found.");
      return complete(request, lines, input.token_budget, manifest);
    },

    async get_community(input: CommunityInput): Promise<ToolOutput> {
      const request = store.request();
      const manifest = await request.manifest();
      const lines = [`Community ${input.community_id}:`];
      try {
        const ids = await request.community(input.community_id);
        lines[0] = `Community ${input.community_id} (${ids.length} nodes):`;
        for (const id of ids) {
          const node = await request.node(id);
          if (!node) continue;
          request.budget.addResult();
          lines.push(`- ${nodeName(node)} [${String(node.source_file ?? "unknown")}] (${node.id})`);
        }
      } catch (error) {
        if (!(error instanceof BudgetExceeded)) throw error;
        noteExhaustion(lines, error);
      }
      return complete(request, lines, input.token_budget, manifest);
    },

    async god_nodes(input: GodNodesInput): Promise<ToolOutput> {
      const request = store.request();
      const manifest = await request.manifest();
      const lines = ["God nodes (highest degree):"];
      try {
        const summaries = await request.summaries();
        const topN = Math.max(1, Math.min(100, Math.floor(input.top_n ?? 10)));
        let nodes = summaries.god_nodes;
        if (input.exclude_hubs_percentile !== undefined) {
          const percentile = Math.max(0, Math.min(100, input.exclude_hubs_percentile));
          const cutoff = summaries.degree_percentiles[Math.floor(percentile)] ?? Infinity;
          nodes = nodes.filter((node) => node.degree <= cutoff);
        }
        for (const [index, node] of nodes.slice(0, topN).entries()) {
          request.budget.addResult();
          lines.push(`${index + 1}. ${node.label} - ${node.degree} edges (${node.id})`);
        }
      } catch (error) {
        if (!(error instanceof BudgetExceeded)) throw error;
        noteExhaustion(lines, error);
      }
      return complete(request, lines, 2000, manifest);
    },

    async graph_stats(_input: Record<string, never>): Promise<ToolOutput> {
      const request = store.request();
      const manifest = await request.manifest();
      try {
        const summaries = await request.summaries();
        const confidence = Object.entries(summaries.stats.confidence)
          .map(([name, count]) => `${name}: ${count}`)
          .join(", ");
        return complete(request, [
          "Graph statistics:",
          `Nodes: ${summaries.stats.nodes}`,
          `Edges: ${summaries.stats.edges}`,
          `Communities: ${summaries.stats.communities}`,
          `Confidence: ${confidence}`,
          `Built from release: ${manifest.release?.tag ?? "unreleased"} (${manifest.release?.commit ?? "unknown"})`,
          `Graph SHA-256: ${manifest.graph_sha256}`,
        ], 2000, manifest);
      } catch (error) {
        if (!(error instanceof BudgetExceeded)) throw error;
        return complete(request, [
          `Graph statistics truncated: request budget exhausted (${error.reason}).`,
        ], 2000, manifest);
      }
    },

    async shortest_path(input: ShortestPathInput): Promise<ToolOutput> {
      const maxHops = input.max_hops ?? 8;
      if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > 8) {
        throw new Error("max_hops must be between 1 and 8");
      }
      const request = store.request();
      const manifest = await request.manifest();
      let start: GraphNode;
      let target: GraphNode;
      try {
        start = await request.resolve(input.source);
        target = await request.resolve(input.target);
      } catch (error) {
        if (!(error instanceof BudgetExceeded)) throw error;
        return complete(request, [
          `Path search truncated; a path may exist (request budget exhausted: ${error.reason}).`,
        ], 2000, manifest);
      }
      const queue: Array<{ id: string; path: string[]; hops: number }> = [
        { id: start.id, path: [start.id], hops: 0 },
      ];
      const seen = new Set([start.id]);
      let found: string[] | undefined;
      let indeterminate = false;
      try {
        while (queue.length > 0) {
          const current = queue.shift()!;
          request.budget.visitNode();
          if (current.id === target.id) {
            found = current.path;
            break;
          }
          if (current.hops >= maxHops) continue;
          const edges = await request.adjacency(current.id);
          const ids = [
            ...edges.out.map((link) => link.target),
            ...(input.undirected ? edges.in.map((link) => link.source) : []),
          ].sort();
          for (const id of ids) {
            if (seen.has(id)) continue;
            seen.add(id);
            queue.push({ id, path: [...current.path, id], hops: current.hops + 1 });
          }
        }
      } catch (error) {
        if (!(error instanceof BudgetExceeded)) throw error;
        indeterminate = true;
      }

      const direction = input.undirected ? "undirected" : "directed";
      const lines: string[] = [];
      if (found) {
        const names: string[] = [];
        let displayError: BudgetExceeded | undefined;
        try {
          for (const id of found) {
            const node = await request.node(id);
            request.budget.addResult();
            names.push(node ? nodeName(node) : id);
          }
        } catch (error) {
          if (!(error instanceof BudgetExceeded)) throw error;
          displayError = error;
        }
        if (displayError) {
          lines.push(
            `Path found, but display was truncated (request budget exhausted: ${displayError.reason}).`,
            `Path IDs: ${found.join(" -> ")}`,
          );
        } else {
          lines.push(`${direction[0].toUpperCase()}${direction.slice(1)} shortest path: ${names.join(" -> ")}`);
        }
      } else if (indeterminate) {
        lines.push(`Path search truncated; a ${direction} path may exist.`);
      } else {
        lines.push(`No ${direction} path found within ${maxHops} hops.`);
      }
      return complete(request, lines, 2000, manifest);
    },

    async query_graph(input: QueryGraphInput): Promise<ToolOutput> {
      const depth = input.depth ?? 3;
      if (!Number.isInteger(depth) || depth < 1 || depth > 6) {
        throw new Error("depth must be between 1 and 6");
      }
      const mode = input.mode ?? "bfs";
      if (mode !== "bfs" && mode !== "dfs") throw new Error("mode must be bfs or dfs");
      const request = store.request();
      const manifest = await request.manifest();
      let roots: string[];
      try {
        roots = await request.search(input.question);
      } catch (error) {
        if (!(error instanceof BudgetExceeded)) throw error;
        return complete(request, [
          `Query truncated before seed selection (request budget exhausted: ${error.reason}).`,
        ], input.token_budget, manifest);
      }
      if (roots.length === 0) {
        try {
          roots.push((await request.resolve(input.question)).id);
        } catch (error) {
          if (error instanceof BudgetExceeded) {
            return complete(request, ["Query truncated before a matching node could be resolved."], input.token_budget, manifest);
          }
          throw error;
        }
      }
      const frontier = roots.slice(0, 10).map((id) => ({ id, depth: 0 }));
      const seen = new Set<string>();
      const seenEdges = new Set<string>();
      const lines = [`Graph query: ${input.question}`, `Mode: ${mode}, depth: ${depth}`];
      const filters = input.context_filter ?? [];
      try {
        while (frontier.length > 0) {
          const current = mode === "bfs" ? frontier.shift()! : frontier.pop()!;
          if (seen.has(current.id)) continue;
          seen.add(current.id);
          request.budget.visitNode();
          const node = await request.node(current.id);
          if (!node) continue;
          request.budget.addResult();
          lines.push(`${"  ".repeat(current.depth)}- ${nodeName(node)} (${node.id}) [${source(node)}]`);
          if (current.depth >= depth) continue;
          const edges = await request.adjacency(current.id);
          const links = [...edges.out, ...edges.in]
            .filter((link) => contextMatches(link, filters))
            .sort((left, right) => edgeKey(left).localeCompare(edgeKey(right)));
          const next = new Set<string>();
          for (const link of links) {
            const key = edgeKey(link);
            if (!seenEdges.has(key)) {
              request.budget.addResult();
              seenEdges.add(key);
              lines.push(edgeLine(link));
            }
            next.add(link.source === current.id ? link.target : link.source);
          }
          const orderedNext = [...next].sort();
          for (const id of mode === "dfs" ? orderedNext.reverse() : orderedNext) {
            if (!seen.has(id)) frontier.push({ id, depth: current.depth + 1 });
          }
        }
      } catch (error) {
        if (!(error instanceof BudgetExceeded)) throw error;
        noteExhaustion(lines, error);
      }
      return complete(request, lines, input.token_budget, manifest);
    },
  };
}

export function registerGraphTools(server: McpServer, store: GraphStore): void {
  const handlers = createToolHandlers(store);
  const descriptions: Record<keyof typeof TOOL_INPUT_SCHEMAS, string> = {
    query_graph: "Search the knowledge graph using BFS or DFS. Returns relevant nodes and edges as text context.",
    get_node: "Get full details for a specific node by label or ID.",
    get_neighbors: "Get all direct neighbors of a node with edge details.",
    get_community: "Get all nodes in a community by community ID.",
    god_nodes: "Return the most connected nodes - the core abstractions of the knowledge graph.",
    graph_stats: "Return summary statistics: node count, edge count, communities, confidence breakdown.",
    shortest_path: "Find the shortest path between two concepts in the knowledge graph. Follows stored edge direction by default; set undirected=true to ignore it.",
  };

  for (const name of Object.keys(TOOL_INPUT_SCHEMAS) as Array<keyof typeof TOOL_INPUT_SCHEMAS>) {
    server.registerTool(
      name,
      {
        description: descriptions[name],
        inputSchema: fromJsonSchema(TOOL_INPUT_SCHEMAS[name]),
      },
      async (input: unknown) => {
        try {
          const output = await (handlers[name] as (value: never) => Promise<ToolOutput>)(input as never);
          return {
            content: [{ type: "text" as const, text: output.text }],
            structuredContent: { qaas: output.qaas },
          };
        } catch (error) {
          return {
            isError: true,
            content: [{
              type: "text" as const,
              text: error instanceof Error ? error.message : "Graph query failed",
            }],
          };
        }
      },
    );
  }
}
