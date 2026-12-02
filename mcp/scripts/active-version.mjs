#!/usr/bin/env node

function fail(message) {
  console.error(message);
  process.exit(1);
}

const status = Number(process.argv[2]);
if (!Number.isInteger(status)) fail("An HTTP status is required for deployment lookup");

let input = "";
for await (const chunk of process.stdin) input += chunk;
let payload;
try {
  payload = JSON.parse(input);
} catch {
  fail("Cloudflare deployment lookup returned invalid JSON");
}

if (status === 404) {
  process.stdout.write(JSON.stringify({ state: "none", version_id: "" }));
  process.exit(0);
}
if (status !== 200) fail(`Cloudflare deployment lookup failed with HTTP ${status}`);
if (payload?.success !== true || !Array.isArray(payload?.result?.deployments)) {
  fail("Cloudflare deployment lookup returned an unexpected response");
}

const deployments = [...payload.result.deployments].sort((left, right) =>
  String(right?.created_on ?? "").localeCompare(String(left?.created_on ?? "")),
);
if (deployments.length === 0) {
  process.stdout.write(JSON.stringify({ state: "none", version_id: "" }));
  process.exit(0);
}

const versions = deployments[0]?.versions;
if (!Array.isArray(versions) || versions.length !== 1 || Number(versions[0]?.percentage) !== 100) {
  fail("Refusing release because the active Worker uses split traffic or has no single 100% version");
}
const versionId = versions[0]?.version_id;
if (typeof versionId !== "string" || versionId.length === 0) {
  fail("Cloudflare deployment lookup did not return an active version ID");
}
process.stdout.write(JSON.stringify({ state: "active", version_id: versionId }));
