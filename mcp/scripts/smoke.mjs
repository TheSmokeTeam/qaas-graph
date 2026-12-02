#!/usr/bin/env node

import { setTimeout as delay } from "node:timers/promises";

import { assertSmokeIdentity, isWorkerRoutePending } from "./smoke-checks.ts";

const endpoint = process.argv[2] ?? "https://mcp.qaas.online/mcp";
const expectedTag = process.argv[3];
const expectedGraphSha = process.argv[4];
const toolNames = [
  "query_graph",
  "get_node",
  "get_neighbors",
  "get_community",
  "god_nodes",
  "graph_stats",
  "shortest_path",
];

async function rpc(id, method, params) {
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const text = await response.text();
    if (!response.ok) {
      if (attempt < 10 && isWorkerRoutePending(response.status, text)) {
        await delay(2_000);
        continue;
      }
      throw new Error(`${method} failed with HTTP ${response.status}: ${text}`);
    }
    const data = response.headers.get("content-type")?.includes("text/event-stream")
      ? text.split("\n").find((line) => line.startsWith("data: "))?.slice(6)
      : text;
    if (!data) throw new Error(`${method} returned no MCP response`);
    const body = JSON.parse(data);
    if (body.error) throw new Error(`${method} failed: ${JSON.stringify(body.error)}`);
    return body.result;
  }
}

await rpc(1, "initialize", {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "qaas-release-smoke", version: "1.0.0" },
});
const listed = await rpc(2, "tools/list", {});
const actualNames = listed.tools.map((tool) => tool.name);
if (JSON.stringify(actualNames) !== JSON.stringify(toolNames)) {
  throw new Error(`Unexpected tools: ${actualNames.join(", ")}`);
}
const stats = await rpc(3, "tools/call", { name: "graph_stats", arguments: {} });
if (stats.isError) throw new Error(`graph_stats failed: ${JSON.stringify(stats.content)}`);
const { releaseTag, graphSha } = assertSmokeIdentity(stats, expectedTag, expectedGraphSha);
const text = stats.content?.find((item) => item.type === "text")?.text ?? "";
if (!text.includes("Graph statistics:")) throw new Error("graph_stats returned unexpected content");

console.log(`MCP smoke passed for ${endpoint} (${releaseTag ?? "unreleased"}, ${graphSha ?? "unknown SHA"})`);
