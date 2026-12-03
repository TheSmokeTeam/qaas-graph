# QaaS ecosystem graph

This repository builds and publishes the architecture graph for the QaaS
ecosystem. Query the current graph through the public, read-only MCP endpoint:

[MCP endpoint](https://qaas-graph-mcp.smoketeam1502.workers.dev/mcp)

The interactive HTML view is published at
[thesmoketeam.github.io/qaas-graph](https://thesmoketeam.github.io/qaas-graph/).
Both surfaces are released from the same tagged `graphify-out/graph.json`.

## Connect an MCP client

Use Streamable HTTP with no authentication. A typical client configuration is:

```json
{
  "mcpServers": {
    "qaas-graph": {
      "url": "https://qaas-graph-mcp.smoketeam1502.workers.dev/mcp"
    }
  }
}
```

The server exposes exactly the seven Graphify graph tools:

| Tool | Purpose |
| --- | --- |
| `query_graph` | Traverse relevant code relationships with bounded BFS or DFS |
| `get_node` | Resolve a label or node ID and return its source provenance |
| `get_neighbors` | Return both incoming and outgoing relationships |
| `get_community` | List nodes in a detected graph community |
| `god_nodes` | Return the highest-degree nodes |
| `graph_stats` | Return counts, graph checksum, and release provenance |
| `shortest_path` | Find a bounded directed or undirected path |

The endpoint is public and deliberately rejects browser `Origin` requests. MCP
clients normally send no `Origin` header. Requests are bounded by fixed asset,
decoded-byte, traversal, result, and output limits so the service can run on the
Cloudflare Workers free tier. Truncated results identify the exhausted budget;
a truncated path search never claims that no path exists.

## Release flow

Graph creation and publication are separate on purpose:

1. A successful `QaaS.PackageMirror` sync dispatches
   `qaas-package-mirror-synced` to this repository.
2. `Update ecosystem graphs` checks out all registered QaaS repositories,
   discovers repository dependencies from their `.csproj` files, rebuilds the
   merged Graphify graph, and opens or refreshes
   `automation/update-graphs` when artifacts changed.
3. A maintainer reviews and manually merges that pull request.
4. Merging runs validation only. It does not publish HTML or MCP.
5. A maintainer creates a strict semantic-version tag such as `1.0.0` on a
   commit contained in `master`.
6. `Release graph` validates and packs that tagged graph once, deploys the MCP
   Worker and its private static-asset graph pack, smoke-tests the public MCP
   endpoint against the expected release tag and graph checksum, and only then
   deploys the tagged HTML to GitHub Pages.

If a later release step fails, CI rolls the Worker back to the version that was
active before the release. On the first release there is no rollback target; CI
reports that explicitly, and recovery is a fixed patch tag or manually disabling
the `qaas-graph-mcp` workers.dev route. The release fails before deployment if
Cloudflare cannot prove the prior state or if the Worker is serving split
traffic. Cloudflare Workers and GitHub Pages are separate providers, so the
workflow does not claim transactional cross-provider deployment.

Two PackageMirror modes do not dispatch a graph update: push validation, and
`docs_drift_check_only: true` runs. The PackageMirror dispatch token needs
`Contents: write` permission for this repository. Private source checkouts use
the optional `QAAS_GRAPH_TOKEN` repository secret.

## Repository dependency view

`graph/repositories.yml` contains only the source-repository registry. Dependency
edges are not maintained in YAML. During CI,
`graph/generate_flowchart.py` scans each registered repository's `.csproj` files
and derives in-registry edges from `PackageReference` and `ProjectReference`.
External package references are ignored.

Arrows point from a consuming repository to the repository that provides its
dependency.

<!-- repository-graph:start -->
```mermaid
flowchart LR
    R0["QaaS.Common.Assertions"]
    R1["QaaS.Common.Generators"]
    R2["QaaS.Common.Probes"]
    R3["QaaS.Common.Processors"]
    R4["QaaS.Framework"]
    R5["QaaS.Mocker"]
    R6["QaaS.Mocker.CommunicationObjects"]
    R7["QaaS.Runner"]
    R0 -->|"PackageReference"| R4
    R1 -->|"PackageReference"| R4
    R2 -->|"PackageReference"| R4
    R3 -->|"PackageReference"| R4
    R5 -->|"PackageReference"| R4
    R5 -->|"PackageReference"| R6
    R6 -->|"PackageReference"| R4
    R7 -->|"PackageReference"| R4
    R7 -->|"PackageReference"| R6
```
<!-- repository-graph:end -->

The Mermaid block and `graphs/repositories.mmd` are generated together. Update
the repository registry when a source repository is added, removed, renamed, or
moved; change dependencies in the owning `.csproj`, not in this repository.

## Repository layout

| Path | Purpose |
| --- | --- |
| `graph/` | Python graph generation, registry, requirements, and tests |
| `graphify-out/graph.json` | Canonical merged Graphify graph committed by the update PR |
| `graphify-out/graph.html` | Interactive view committed by the update PR |
| `graphs/repositories.mmd` | Generated repository dependency flowchart |
| `mcp/` | TypeScript Cloudflare Worker, deterministic packer, and MCP tests |
| `.github/workflows/update-graphs.yml` | Mirror-triggered graph PR automation |
| `.github/workflows/ci.yml` | Pull-request and `master` validation; never deploys |
| `.github/workflows/release.yml` | Strict tag-only MCP and HTML publication |

`mcp/.generated/`, `mcp/node_modules/`, and `.graphify-cache/` are disposable and
ignored. The generated MCP asset pack is never committed; release CI produces it
from the tagged canonical graph.

## Local validation

Graph artifact generation remains CI-only because it requires all source
repositories. The Python helper tests can run locally with Python 3.12:

```bash
python -m pip install -r graph/requirements.txt
python -m unittest discover -s graph/tests -v
```

The MCP package requires Node.js 24:

```bash
cd mcp
npm ci
npm run typecheck
npm test
npm run pack:graph -- --graph ../graphify-out/graph.json --out .generated/assets
npx wrangler deploy --dry-run
```

Linux CI also runs `npm run test:runtime` inside Cloudflare's native local
Workers runtime after packing the graph. That runtime requires macOS 13.5 or
newer when run on a Mac.

The project uses `graph/requirements.txt` and `mcp/package-lock.json`; it does not
use uv, `pyproject.toml`, or `uv.lock`.

## One-time deployment setup

Before the first release tag:

- Enable GitHub Pages with GitHub Actions as its source.
- Keep the account's `smoketeam1502.workers.dev` subdomain enabled.
- Add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as GitHub **Actions
  repository secrets**. Dependabot secrets are not visible to the release job.

No D1, R2, KV, Durable Object, paid plan, or runtime database is required.
