import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { packGraph } from "../scripts/pack-graph.ts";


const FIXTURE = resolve("test/fixtures/tiny-graph.json");
const created: string[] = [];

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "qaas-graph-pack-"));
  created.push(directory);
  return directory;
}

async function snapshot(directory: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function walk(current: string, prefix = ""): Promise<void> {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const path = join(current, entry.name);
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path, name);
      else result[name] = await readFile(path, "utf8");
    }
  }
  await walk(directory);
  return result;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((directory) => rm(directory, { recursive: true })));
});

describe("packGraph", () => {
  it("creates a deterministic, versioned, queryable pack", async () => {
    const first = await temporaryDirectory();
    const second = await temporaryDirectory();
    const release = { tag: "v1.2.3", commit: "abc123" };

    await packGraph(FIXTURE, first, release);
    await packGraph(FIXTURE, second, release);

    expect(await snapshot(first)).toEqual(await snapshot(second));
    const manifest = JSON.parse(await readFile(join(first, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({
      pack_schema: 1,
      graph_schema: 1,
      graphify_version: "0.9.90",
      release,
      counts: { nodes: 3, edges: 2, communities: 2 },
    });
    expect(manifest.graph_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.assets.summaries.path).toBe("summaries.json");
    expect(manifest.limits.largest_asset_bytes).toBeLessThanOrEqual(1024 * 1024);

    const summaries = JSON.parse(await readFile(join(first, "summaries.json"), "utf8"));
    expect(summaries.stats).toMatchObject({ nodes: 3, edges: 2, communities: 2 });
    expect(summaries.god_nodes[0]).toMatchObject({ id: "repo::beta", degree: 2 });

    for (const asset of Object.values(manifest.assets) as Array<{ path?: string; bytes?: number }>) {
      if (!asset.path) continue;
      expect((await stat(join(first, asset.path))).size).toBe(asset.bytes);
      expect(asset.bytes).toBeLessThan(25 * 1024 * 1024);
    }
  });

  it("rejects dangling links before writing a deployable pack", async () => {
    const directory = await temporaryDirectory();
    const graph = JSON.parse(await readFile(FIXTURE, "utf8"));
    graph.links[0].target = "missing";
    const invalid = join(directory, "invalid.json");
    await import("node:fs/promises").then(({ writeFile }) =>
      writeFile(invalid, JSON.stringify(graph)),
    );

    await expect(packGraph(invalid, join(directory, "out"))).rejects.toThrow(
      "Dangling link target: missing",
    );
  });

  it("rejects duplicate node ids and unsupported schemas", async () => {
    const directory = await temporaryDirectory();
    const graph = JSON.parse(await readFile(FIXTURE, "utf8"));
    graph.nodes.push({ ...graph.nodes[0] });
    const duplicate = join(directory, "duplicate.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(duplicate, JSON.stringify(graph));
    await expect(packGraph(duplicate, join(directory, "duplicate-out"))).rejects.toThrow(
      "Duplicate node id: repo::alpha",
    );

    graph.nodes.pop();
    graph.graph.schema_version = 2;
    const unsupported = join(directory, "unsupported.json");
    await writeFile(unsupported, JSON.stringify(graph));
    await expect(packGraph(unsupported, join(directory, "unsupported-out"))).rejects.toThrow(
      "Unsupported Graphify schema: 2",
    );
  });
});
