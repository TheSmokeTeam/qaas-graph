type SmokeStats = {
  structuredContent?: {
    qaas?: {
      release_tag?: unknown;
      graph_sha256?: unknown;
    };
  };
};

export function isWorkerRoutePending(status: number, body: string): boolean {
  if (status !== 404) return false;
  try {
    return (JSON.parse(body) as { error_code?: unknown }).error_code === 1042;
  } catch {
    return false;
  }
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
