import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, parse, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { shardKey, tokenize } from "../src/pack-format.ts";


const PACK_SCHEMA = 1;
const GRAPH_SCHEMA = 1;
const MAX_ASSET_BYTES = 25 * 1024 * 1024;
const MAX_ASSET_COUNT = 20_000;
const MAX_RUNTIME_ASSET_BYTES = 1024 * 1024;
const GOD_NODE_COUNT = 100;
const MAX_SEARCH_TOKEN_LENGTH = 128;
const MAX_SEARCH_POSTINGS = 1000;

type JsonObject = Record<string, unknown>;
type Release = { tag: string; commit: string };
type AssetInfo = { path: string; sha256: string; bytes: number };

type GraphNode = JsonObject & {
  id: string;
  label?: string;
  community?: number;
};

type GraphLink = JsonObject & {
  source: string;
  target: string;
};

type GraphifyGraph = {
  graph: { schema_version?: number; graphify_version?: string };
  nodes: GraphNode[];
  links: GraphLink[];
};


function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as JsonObject)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, stableValue(child)]),
    );
  }
  return value;
}

function stableJson(value: unknown): string {
  return `${JSON.stringify(stableValue(value))}\n`;
}

function normalized(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

function searchTokens(node: GraphNode): string[] {
  const metadata = node.metadata && typeof node.metadata === "object" ? node.metadata : {};
  const text = [
    node.id,
    node.label,
    node.norm_label,
    node.source_file,
    node.repo,
    ...(Object.values(metadata as JsonObject).filter((value) => typeof value === "string")),
  ]
    .filter(Boolean)
    .join(" ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
  return tokenize(text);
}

function addToMap<K, T>(map: Map<K, T[]>, key: K, value: T): void {
  const values = map.get(key) ?? [];
  values.push(value);
  map.set(key, values);
}

function validateGraph(value: unknown): GraphifyGraph {
  if (!value || typeof value !== "object") throw new Error("Graph must be a JSON object");
  const graph = value as Partial<GraphifyGraph>;
  if (graph.graph?.schema_version !== GRAPH_SCHEMA) {
    throw new Error(`Unsupported Graphify schema: ${String(graph.graph?.schema_version)}`);
  }
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.links)) {
    throw new Error("Graph must contain nodes and links arrays");
  }

  const ids = new Set<string>();
  for (const node of graph.nodes) {
    if (!node || typeof node.id !== "string" || !node.id) {
      throw new Error("Every node needs a non-empty string id");
    }
    if (ids.has(node.id)) throw new Error(`Duplicate node id: ${node.id}`);
    ids.add(node.id);
  }
  for (const link of graph.links) {
    if (!link || typeof link.source !== "string" || typeof link.target !== "string") {
      throw new Error("Every link needs string source and target ids");
    }
    if (!ids.has(link.source)) throw new Error(`Dangling link source: ${link.source}`);
    if (!ids.has(link.target)) throw new Error(`Dangling link target: ${link.target}`);
  }
  return graph as GraphifyGraph;
}

function compareLinks(left: GraphLink, right: GraphLink): number {
  return ["source", "target", "relation", "source_file", "source_location"]
    .map((key) => normalized(left[key]).localeCompare(normalized(right[key])))
    .find((result) => result !== 0) ?? 0;
}

async function safeReset(outputDirectory: string): Promise<string> {
  const output = resolve(outputDirectory);
  if (output === parse(output).root || output === resolve(".")) {
    throw new Error(`Refusing to replace unsafe output directory: ${output}`);
  }
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  return output;
}

export async function packGraph(
  graphPath: string,
  outputDirectory: string,
  release?: Release,
): Promise<void> {
  const graphBytes = await readFile(graphPath);
  const graph = validateGraph(JSON.parse(graphBytes.toString("utf8")));
  const nodes = [...graph.nodes].sort((left, right) => left.id.localeCompare(right.id));
  const links = [...graph.links].sort(compareLinks);
  const output = await safeReset(outputDirectory);
  const assets: Record<string, AssetInfo | Record<string, AssetInfo>> = {};
  const assetCatalog: AssetInfo[] = [];
  let assetCount = 0;
  let largestAssetBytes = 0;

  async function writeAsset(relativePath: string, value: unknown): Promise<AssetInfo> {
    const content = stableJson(value);
    const bytes = Buffer.byteLength(content);
    if (bytes > MAX_ASSET_BYTES) {
      throw new Error(`Asset exceeds ${MAX_ASSET_BYTES} bytes: ${relativePath}`);
    }
    assetCount += 1;
    if (assetCount > MAX_ASSET_COUNT) throw new Error(`Pack exceeds ${MAX_ASSET_COUNT} assets`);
    largestAssetBytes = Math.max(largestAssetBytes, bytes);
    const path = join(output, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
    const info = { path: relativePath, sha256: sha256(content), bytes };
    assetCatalog.push(info);
    return info;
  }

  const nodesByBucket = new Map<string, GraphNode[]>();
  const adjacency = new Map<string, { out: GraphLink[]; in: GraphLink[] }>();
  const lookup = new Map<string, Map<string, string[]>>();
  const search = new Map<string, Map<string, string[]>>();
  const communities = new Map<number, string[]>();
  const degrees = new Map(nodes.map((node) => [node.id, 0]));

  for (const node of nodes) {
    addToMap(nodesByBucket, shardKey(node.id), node);
    adjacency.set(node.id, { out: [], in: [] });
    if (Number.isInteger(node.community)) addToMap(communities, node.community as number, node.id);

    for (const term of new Set([normalized(node.id), normalized(node.label), normalized(node.norm_label)])) {
      if (!term) continue;
      const index = lookup.get(shardKey(term)) ?? new Map<string, string[]>();
      addToMap(index, term, node.id);
      lookup.set(shardKey(term), index);
    }
    for (const token of searchTokens(node)) {
      if (token.length > MAX_SEARCH_TOKEN_LENGTH) continue;
      const index = search.get(shardKey(token)) ?? new Map<string, string[]>();
      addToMap(index, token, node.id);
      search.set(shardKey(token), index);
    }
  }

  for (const link of links) {
    adjacency.get(link.source)!.out.push(link);
    adjacency.get(link.target)!.in.push(link);
    degrees.set(link.source, degrees.get(link.source)! + 1);
    degrees.set(link.target, degrees.get(link.target)! + 1);
  }

  const nodeAssets: Record<string, AssetInfo> = {};
  for (const [name, values] of [...nodesByBucket].sort()) {
    nodeAssets[name] = await writeAsset(`nodes/${name}.json`,
      Object.fromEntries(values.map((node) => [node.id, node])));
  }
  assets.nodes = nodeAssets;

  const adjacencyByBucket = new Map<string, Record<string, { out: GraphLink[]; in: GraphLink[] }>>();
  for (const [id, edges] of [...adjacency].sort(([left], [right]) => left.localeCompare(right))) {
    edges.out.sort(compareLinks);
    edges.in.sort(compareLinks);
    const name = shardKey(id);
    const shard = adjacencyByBucket.get(name) ?? {};
    shard[id] = edges;
    adjacencyByBucket.set(name, shard);
  }
  const adjacencyAssets: Record<string, AssetInfo> = {};
  for (const [name, values] of [...adjacencyByBucket].sort()) {
    adjacencyAssets[name] = await writeAsset(`adjacency/${name}.json`, values);
  }
  assets.adjacency = adjacencyAssets;

  async function writeStringIndex(
    directory: string,
    indexes: Map<string, Map<string, string[]>>,
  ): Promise<Record<string, AssetInfo>> {
    const result: Record<string, AssetInfo> = {};
    for (const [name, index] of [...indexes].sort()) {
      const values = Object.fromEntries(
        [...index].sort(([left], [right]) => left.localeCompare(right)).map(([key, ids]) => [key, [...new Set(ids)].sort()]),
      );
      result[name] = await writeAsset(`${directory}/${name}.json`, values);
    }
    return result;
  }
  assets.lookup = await writeStringIndex("lookup", lookup);
  for (const index of search.values()) {
    for (const [token, ids] of index) {
      if (ids.length > MAX_SEARCH_POSTINGS) index.delete(token);
    }
  }
  assets.search = await writeStringIndex("search", search);

  const communityAssets: Record<string, AssetInfo> = {};
  for (const [community, ids] of [...communities].sort(([left], [right]) => left - right)) {
    communityAssets[String(community)] = await writeAsset(
      `communities/${community}.json`,
      [...ids].sort(),
    );
  }
  assets.communities = communityAssets;

  const confidenceCounts = Object.fromEntries(
    ["EXTRACTED", "INFERRED", "AMBIGUOUS"].map((confidence) => [
      confidence,
      links.filter((link) => link.confidence === confidence).length,
    ]),
  );
  const godNodes = nodes
    .map((node) => ({ id: node.id, label: String(node.label ?? node.id), degree: degrees.get(node.id)! }))
    .sort((left, right) => right.degree - left.degree || left.label.localeCompare(right.label) || left.id.localeCompare(right.id))
    .slice(0, GOD_NODE_COUNT);
  const sortedDegrees = [...degrees.values()].sort((left, right) => left - right);
  const degreePercentiles = Array.from({ length: 101 }, (_, percentile) =>
    sortedDegrees[Math.floor((sortedDegrees.length - 1) * percentile / 100)] ?? 0);
  assets.summaries = await writeAsset("summaries.json", {
    stats: {
      nodes: nodes.length,
      edges: links.length,
      communities: communities.size,
      confidence: confidenceCounts,
    },
    god_nodes: godNodes,
    degree_percentiles: degreePercentiles,
  });

  const manifest = {
    pack_schema: PACK_SCHEMA,
    graph_schema: GRAPH_SCHEMA,
    graphify_version: graph.graph.graphify_version ?? "unknown",
    graph_sha256: sha256(graphBytes),
    pack_sha256: sha256(stableJson(assetCatalog)),
    release: release ?? null,
    counts: { nodes: nodes.length, edges: links.length, communities: communities.size },
    limits: {
      max_asset_bytes: MAX_ASSET_BYTES,
      max_asset_count: MAX_ASSET_COUNT,
      max_runtime_asset_bytes: MAX_RUNTIME_ASSET_BYTES,
      asset_count: assetCount + 1,
      largest_asset_bytes: largestAssetBytes,
    },
    assets: { summaries: assets.summaries },
  };
  await writeAsset("manifest.json", manifest);
  if (largestAssetBytes > MAX_RUNTIME_ASSET_BYTES) {
    throw new Error(
      `Pack contains an asset larger than the runtime decode budget (${MAX_RUNTIME_ASSET_BYTES} bytes)`,
    );
  }
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const graph = option("--graph");
  const output = option("--out");
  if (!graph || !output) {
    throw new Error("Usage: npm run pack:graph -- --graph <graph.json> --out <assets> [--tag <tag> --commit <sha>]");
  }
  const tag = option("--tag");
  const commit = option("--commit");
  if (Boolean(tag) !== Boolean(commit)) throw new Error("--tag and --commit must be supplied together");
  await packGraph(graph, output, tag && commit ? { tag, commit } : undefined);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
