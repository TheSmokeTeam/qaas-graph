import { queryTokens, shardKey } from "./pack-format.ts";


export interface AssetFetcher {
  fetch(input: RequestInfo | URL): Promise<Response>;
}

export const REQUEST_LIMITS = {
  assetFetches: 12,
  concurrentAssetFetches: 2,
  decodedAssetBytes: 1024 * 1024,
  visitedNodes: 500,
  resultNodes: 100,
  renderedBytes: 32 * 1024,
} as const;

export type RequestLimits = {
  assetFetches: number;
  concurrentAssetFetches: number;
  decodedAssetBytes: number;
  visitedNodes: number;
  resultNodes: number;
  renderedBytes: number;
};

export type BudgetReason =
  | "asset_fetches"
  | "concurrent_asset_fetches"
  | "decoded_asset_bytes"
  | "visited_nodes"
  | "result_nodes"
  | "rendered_bytes"
  | "token_budget";

export class BudgetExceeded extends Error {
  constructor(public readonly reason: BudgetReason) {
    super(`Request budget exhausted: ${reason}`);
    this.name = "BudgetExceeded";
  }
}

export type BudgetSnapshot = {
  asset_fetches: number;
  peak_concurrent_asset_fetches: number;
  decoded_asset_bytes: number;
  visited_nodes: number;
  result_nodes: number;
  rendered_bytes: number;
  truncated: boolean;
  exhausted_budget?: BudgetReason;
};

export class RequestBudget {
  private assetFetches = 0;
  private concurrentAssetFetches = 0;
  private peakConcurrentAssetFetches = 0;
  private decodedAssetBytes = 0;
  private visitedNodes = 0;
  private resultNodes = 0;
  private renderedBytes = 0;
  private truncated = false;
  private exhaustedBudget?: BudgetReason;

  constructor(private readonly limits: RequestLimits = REQUEST_LIMITS) {}

  private exhaust(reason: BudgetReason): never {
    this.truncated = true;
    this.exhaustedBudget ??= reason;
    throw new BudgetExceeded(reason);
  }

  startFetch(): void {
    if (this.assetFetches >= this.limits.assetFetches) this.exhaust("asset_fetches");
    if (this.concurrentAssetFetches >= this.limits.concurrentAssetFetches) {
      this.exhaust("concurrent_asset_fetches");
    }
    this.assetFetches += 1;
    this.concurrentAssetFetches += 1;
    this.peakConcurrentAssetFetches = Math.max(
      this.peakConcurrentAssetFetches,
      this.concurrentAssetFetches,
    );
  }

  finishFetch(): void {
    this.concurrentAssetFetches = Math.max(0, this.concurrentAssetFetches - 1);
  }

  addDecodedBytes(bytes: number): void {
    if (this.decodedAssetBytes + bytes > this.limits.decodedAssetBytes) {
      this.exhaust("decoded_asset_bytes");
    }
    this.decodedAssetBytes += bytes;
  }

  visitNode(): void {
    if (this.visitedNodes >= this.limits.visitedNodes) this.exhaust("visited_nodes");
    this.visitedNodes += 1;
  }

  addResult(): void {
    if (this.resultNodes >= this.limits.resultNodes) this.exhaust("result_nodes");
    this.resultNodes += 1;
  }

  markTruncated(reason: BudgetReason): void {
    this.truncated = true;
    this.exhaustedBudget ??= reason;
  }

  render(text: string, tokenBudget = 2000): string {
    const tokenBytes = Math.max(1, Math.floor(tokenBudget)) * 4;
    const maximum = Math.min(this.limits.renderedBytes, tokenBytes);
    const bytes = new TextEncoder().encode(text);
    if (bytes.length <= maximum) {
      this.renderedBytes = bytes.length;
      return text;
    }

    this.markTruncated(tokenBytes < this.limits.renderedBytes ? "token_budget" : "rendered_bytes");
    let end = maximum;
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
    const rendered = new TextDecoder().decode(bytes.slice(0, end));
    this.renderedBytes = new TextEncoder().encode(rendered).length;
    return rendered;
  }

  snapshot(): BudgetSnapshot {
    return {
      asset_fetches: this.assetFetches,
      peak_concurrent_asset_fetches: this.peakConcurrentAssetFetches,
      decoded_asset_bytes: this.decodedAssetBytes,
      visited_nodes: this.visitedNodes,
      result_nodes: this.resultNodes,
      rendered_bytes: this.renderedBytes,
      truncated: this.truncated,
      ...(this.exhaustedBudget ? { exhausted_budget: this.exhaustedBudget } : {}),
    };
  }
}

export type GraphNode = Record<string, unknown> & {
  id: string;
  label?: string;
  norm_label?: string;
  community?: number;
  community_name?: string;
  file_type?: string;
  source_file?: string;
  source_location?: string;
  repo?: string;
};

export type GraphLink = Record<string, unknown> & {
  source: string;
  target: string;
  relation?: string;
  context?: string;
  confidence?: string;
  source_file?: string;
  source_location?: string;
};

type AssetInfo = { path: string; sha256: string; bytes: number };

export type PackManifest = {
  pack_schema: number;
  graph_schema: number;
  graphify_version: string;
  graph_sha256: string;
  pack_sha256: string;
  release: { tag: string; commit: string } | null;
  counts: { nodes: number; edges: number; communities: number };
  assets: {
    summaries: AssetInfo;
  };
};

export type GraphSummaries = {
  stats: {
    nodes: number;
    edges: number;
    communities: number;
    confidence: Record<string, number>;
  };
  god_nodes: Array<{ id: string; label: string; degree: number }>;
  degree_percentiles: number[];
};

export class GraphStore {
  constructor(private readonly assets: AssetFetcher) {}

  request(limits: RequestLimits = REQUEST_LIMITS): GraphRequest {
    return new GraphRequest(this.assets, new RequestBudget(limits));
  }
}

export class GraphRequest {
  private readonly cache = new Map<string, unknown>();

  constructor(
    private readonly assets: AssetFetcher,
    readonly budget: RequestBudget,
  ) {}

  private async readJson<T>(path: string, missing?: () => T): Promise<T> {
    if (this.cache.has(path)) return this.cache.get(path) as T;
    this.budget.startFetch();
    try {
      const response = await this.assets.fetch(`https://graph-assets.internal/${path}`);
      if (response.status === 404 && missing) {
        const value = missing();
        this.cache.set(path, value);
        return value;
      }
      if (!response.ok) throw new Error(`Graph asset is unavailable: ${path} (${response.status})`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      this.budget.addDecodedBytes(bytes.byteLength);
      const value = JSON.parse(new TextDecoder().decode(bytes)) as T;
      this.cache.set(path, value);
      return value;
    } finally {
      this.budget.finishFetch();
    }
  }

  manifest(): Promise<PackManifest> {
    return this.readJson<PackManifest>("manifest.json");
  }

  async node(id: string): Promise<GraphNode | undefined> {
    const nodes = await this.readJson<Record<string, GraphNode>>(
      `nodes/${shardKey(id)}.json`,
      () => ({}),
    );
    return nodes[id];
  }

  async adjacency(id: string): Promise<{ out: GraphLink[]; in: GraphLink[] }> {
    const shard = await this.readJson<
      Record<string, { out: GraphLink[]; in: GraphLink[] }>
    >(`adjacency/${shardKey(id)}.json`, () => ({}));
    return shard[id] ?? { out: [], in: [] };
  }

  async resolve(value: string): Promise<GraphNode> {
    const term = value.trim().toLowerCase();
    if (!term) throw new Error("A node label or id is required");
    const exact = await this.readJson<Record<string, string[]>>(
      `lookup/${shardKey(term)}.json`,
      () => ({}),
    );
    const exactIds = exact[term] ?? [];
    if (exactIds.length > 1) {
      throw new Error(`Ambiguous node '${value}': ${exactIds.join(", ")}`);
    }
    if (exactIds.length === 1) {
      const node = await this.node(exactIds[0]);
      if (node) return node;
    }

    const candidates = await this.search(value);
    if (candidates.length === 0) throw new Error(`Node not found: ${value}`);
    const node = await this.node(candidates[0]);
    if (!node) throw new Error(`Node not found: ${value}`);
    return node;
  }

  async search(value: string): Promise<string[]> {
    const scores = new Map<string, number>();
    for (const token of queryTokens(value)) {
      const index = await this.readJson<Record<string, string[]>>(
        `search/${shardKey(token)}.json`,
        () => ({}),
      );
      const ids = index[token] ?? [];
      const weight = ids.length > 0 ? 1 / ids.length : 0;
      for (const id of ids) scores.set(id, (scores.get(id) ?? 0) + weight);
    }
    return [...scores]
      .sort(([leftId, leftScore], [rightId, rightScore]) =>
        rightScore - leftScore || leftId.localeCompare(rightId),
      )
      .map(([id]) => id);
  }

  community(id: number): Promise<string[]> {
    return this.readJson<string[]>(`communities/${id}.json`, () => []);
  }

  summaries(): Promise<GraphSummaries> {
    return this.readJson<GraphSummaries>("summaries.json");
  }
}
