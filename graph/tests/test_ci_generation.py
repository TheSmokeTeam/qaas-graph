from __future__ import annotations

import re
import unittest
from pathlib import Path


ROOT = Path(__file__).parents[2]
GRAPH_DIR = ROOT / "graph"
UPDATE_WORKFLOW = ROOT / ".github" / "workflows" / "update-graphs.yml"
CI_WORKFLOW = ROOT / ".github" / "workflows" / "ci.yml"
RELEASE_WORKFLOW = ROOT / ".github" / "workflows" / "release.yml"


class CIContractTests(unittest.TestCase):
    def test_graph_tooling_is_separate_and_uses_short_requirements(self) -> None:
        self.assertTrue((GRAPH_DIR / "generate.sh").is_file())
        self.assertTrue((GRAPH_DIR / "generate_flowchart.py").is_file())
        self.assertTrue((GRAPH_DIR / "repositories.yml").is_file())

        requirements = (GRAPH_DIR / "requirements.txt").read_text(encoding="utf-8")
        self.assertEqual(requirements.splitlines(), ["graphifyy==0.9.90", "PyYAML==6.0.3"])
        self.assertFalse((ROOT / "pyproject.toml").exists())
        self.assertFalse((ROOT / "uv.lock").exists())

    def test_update_workflow_keeps_dispatch_and_pr_flow_without_deploying(self) -> None:
        workflow = UPDATE_WORKFLOW.read_text(encoding="utf-8")

        self.assertIn("repository_dispatch:", workflow)
        self.assertIn("types: [qaas-package-mirror-synced]", workflow)
        self.assertIn("workflow_dispatch:", workflow)
        self.assertIn("run: graph/generate.sh", workflow)
        self.assertIn("pip install -r graph/requirements.txt", workflow)
        self.assertIn('gh pr list --state open --head "$branch"', workflow)
        self.assertNotIn("deploy-pages", workflow)
        self.assertNotIn("wrangler deploy", workflow)

    def test_ci_validates_master_and_pull_requests_without_deploying(self) -> None:
        workflow = CI_WORKFLOW.read_text(encoding="utf-8")

        self.assertIn("pull_request:", workflow)
        self.assertRegex(workflow, re.compile(r"push:\s+branches: \[master\]"))
        self.assertIn("npm ci", workflow)
        self.assertIn("wrangler deploy --dry-run", workflow)
        self.assertNotIn("cloudflare/wrangler-action", workflow)
        self.assertNotIn("actions/deploy-pages", workflow)

    def test_release_is_strictly_tag_gated_and_smokes_before_pages(self) -> None:
        workflow = RELEASE_WORKFLOW.read_text(encoding="utf-8")

        self.assertIn('tags: ["*.*.*"]', workflow)
        self.assertIn('=~ ^[0-9]+\\.[0-9]+\\.[0-9]+$', workflow)
        self.assertIn('git fetch --no-tags origin master', workflow)
        self.assertIn('git merge-base --is-ancestor "$GITHUB_SHA" origin/master', workflow)
        self.assertIn("cloudflare/wrangler-action@v4", workflow)
        self.assertIn("secrets.CLOUDFLARE_API_TOKEN", workflow)
        self.assertIn("secrets.CLOUDFLARE_ACCOUNT_ID", workflow)
        self.assertIn("deploy --env alpha", workflow)
        self.assertIn("steps.alpha.outputs.deployment-url", workflow)
        self.assertIn("workers/scripts/qaas-graph-mcp-alpha/subdomain", workflow)
        self.assertIn("workers/scripts/qaas-graph-mcp-alpha", workflow)
        self.assertLess(workflow.index("Smoke test MCP"), workflow.index("Deploy to GitHub Pages"))
        self.assertIn("wrangler rollback", workflow)
        self.assertIn("No previous Worker version exists", workflow)

    def test_merge_triggered_pages_workflow_is_removed(self) -> None:
        self.assertFalse((ROOT / ".github" / "workflows" / "deploy-pages.yml").exists())


if __name__ == "__main__":
    unittest.main()
