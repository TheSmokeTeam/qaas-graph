import { setTimeout as delay } from "node:timers/promises";


type SmokeStats = {
  structuredContent?: {
    qaas?: {
      release_tag?: unknown;
      graph_sha256?: unknown;
    };
  };
};

export async function fetchWorkerRoute(
  request: () => Promise<Response>,
  wait: (milliseconds: number) => Promise<unknown> = delay,
): Promise<{ response: Response; text: string }> {
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const response = await request();
    const text = await response.text();
    if (response.status === 404 && attempt < 10) {
      try {
        if ((JSON.parse(text) as { error_code?: unknown }).error_code === 1042) {
          await wait(2_000);
          continue;
        }
      } catch {
        // A non-JSON 404 is a real smoke failure, not a pending Worker route.
      }
    }
    return { response, text };
  }
  throw new Error("Worker readiness attempts exhausted");
}

export function assertSmokeIdentity(
  stats: SmokeStats,
  expectedTag?: string,
  expectedGraphSha?: string,
): { releaseTag: unknown; graphSha: unknown } {
  const qaas = stats?.structuredContent?.qaas;
  const releaseTag = qaas?.release_tag;
  if (expectedTag && releaseTag !== expectedTag) {
    throw new Error(`Expected graph release ${expectedTag}, received ${String(releaseTag)}`);
  }
  const graphSha = qaas?.graph_sha256;
  if (expectedGraphSha && graphSha !== expectedGraphSha) {
    throw new Error(`Expected graph SHA-256 ${expectedGraphSha}, received ${String(graphSha)}`);
  }
  return { releaseTag, graphSha };
}
