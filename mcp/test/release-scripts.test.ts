import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";


const script = resolve("scripts/active-version.mjs");

function capture(status: number, payload: unknown) {
  return spawnSync(process.execPath, [script, String(status)], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
}

describe("release helpers", () => {
  it("extracts the single version serving the latest deployment", () => {
    const result = capture(200, {
      success: true,
      result: {
        deployments: [
          {
            created_on: "2026-12-02T10:00:00Z",
            versions: [{ version_id: "version-before-release", percentage: 100 }],
          },
          {
            created_on: "2026-12-01T10:00:00Z",
            versions: [{ version_id: "older-version", percentage: 100 }],
          },
        ],
      },
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      state: "active",
      version_id: "version-before-release",
    });
  });

  it("positively identifies a missing Worker or an empty deployment list", () => {
    const missing = capture(404, { success: false, errors: [{ code: 10090 }] });
    const empty = capture(200, { success: true, result: { deployments: [] } });

    expect(missing.status).toBe(0);
    expect(JSON.parse(missing.stdout)).toEqual({ state: "none", version_id: "" });
    expect(empty.status).toBe(0);
    expect(JSON.parse(empty.stdout)).toEqual({ state: "none", version_id: "" });
  });

  it("fails closed on Cloudflare API errors", () => {
    const result = capture(500, { success: false, errors: [{ message: "temporary failure" }] });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Cloudflare deployment lookup failed with HTTP 500");
  });

  it("fails closed for split traffic", () => {
    const result = capture(200, {
      success: true,
      result: {
        deployments: [{
          created_on: "2026-12-02T10:00:00Z",
          versions: [
            { version_id: "blue", percentage: 50 },
            { version_id: "green", percentage: 50 },
          ],
        }],
      },
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("split traffic");
  });

  it("requires the live MCP graph checksum to match the tagged pack", async () => {
    const { assertSmokeIdentity } = await import("../scripts/smoke-checks.ts");
    const stats = {
      structuredContent: {
        qaas: { release_tag: "1.0.0", graph_sha256: "deployed-sha" },
      },
    };

    expect(() => assertSmokeIdentity(stats, "1.0.0", "expected-sha")).toThrow(
      "Expected graph SHA-256 expected-sha, received deployed-sha",
    );
  });

  it("waits for a newly deployed workers.dev route without hiding real errors", async () => {
    const { fetchWorkerRoute } = await import("../scripts/smoke-checks.ts");
    const pending = new Response(JSON.stringify({ error_code: 1042 }), { status: 404 });
    const ready = new Response("ready", { status: 200 });
    const responses = [pending, ready];
    const waits: number[] = [];

    const result = await fetchWorkerRoute(
      async () => responses.shift()!,
      async (milliseconds) => { waits.push(milliseconds); },
    );

    expect(result.response).toBe(ready);
    expect(result.text).toBe("ready");
    expect(waits).toEqual([2_000]);

    let attempts = 0;
    const realError = new Response(JSON.stringify({ error_code: 10007 }), { status: 404 });
    const failed = await fetchWorkerRoute(async () => {
      attempts += 1;
      return realError;
    }, async () => {});

    expect(failed.response).toBe(realError);
    expect(attempts).toBe(1);
  });

});
