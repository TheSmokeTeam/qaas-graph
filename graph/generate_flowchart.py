#!/usr/bin/env python3
"""Generate the QaaS repository flowchart from registered repos and .csproj references."""

from __future__ import annotations

import argparse
import re
import sys
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path

import yaml


@dataclass(frozen=True)
class RepositorySpec:
    name: str
    path: Path
    url: str


@dataclass(frozen=True)
class DependencySpec:
    source: str
    target: str
    label: str


def load_registry(path: Path) -> list[RepositorySpec]:
    registry_path = path.resolve()
    raw = yaml.safe_load(registry_path.read_text(encoding="utf-8")) or {}
    if raw.get("version") != 1:
        raise ValueError("repositories.yml must declare version: 1")
    if "dependencies" in raw:
        raise ValueError("YAML dependencies are not allowed; dependencies are discovered from .csproj files")

    repositories: list[RepositorySpec] = []
    seen_names: set[str] = set()
    seen_paths: set[Path] = set()
    for item in raw.get("repositories", []):
        name = str(item.get("name", "")).strip()
        configured_path = str(item.get("path", "")).strip()
        url = str(item.get("url", "")).strip()
        if not name or not configured_path:
            raise ValueError("Every repository needs non-empty name and path values")
        resolved_path = (registry_path.parent / configured_path).resolve()
        if name.casefold() in seen_names:
            raise ValueError(f"Duplicate repository name: {name}")
        if resolved_path in seen_paths:
            raise ValueError(f"Duplicate repository path: {configured_path}")
        seen_names.add(name.casefold())
        seen_paths.add(resolved_path)
        repositories.append(RepositorySpec(name, resolved_path, url))

    if not repositories:
        raise ValueError("repositories.yml does not contain any repositories")

    repositories.sort(key=lambda item: item.name.casefold())
    return repositories


def _element_name(element: ET.Element) -> str:
    return element.tag.rsplit("}", 1)[-1]


def _projects(repository: RepositorySpec) -> list[Path]:
    if not repository.path.is_dir():
        raise FileNotFoundError(f"Repository path does not exist: {repository.path}")
    return sorted(
        path
        for path in repository.path.rglob("*.csproj")
        if not {"bin", "obj"}.intersection(path.relative_to(repository.path).parts)
    )


def discover_dependencies(
    repositories: list[RepositorySpec],
) -> list[DependencySpec]:
    """Infer in-registry repository edges from PackageReference/ProjectReference."""
    project_trees: dict[str, list[tuple[Path, ET.Element]]] = {}
    identifiers: dict[str, set[str]] = {}

    def register_identifier(identifier: str, repository_name: str) -> None:
        value = identifier.strip()
        if value:
            identifiers.setdefault(value.casefold(), set()).add(repository_name)

    for repository in repositories:
        register_identifier(repository.name, repository.name)
        parsed: list[tuple[Path, ET.Element]] = []
        for project in _projects(repository):
            try:
                root = ET.parse(project).getroot()
            except ET.ParseError as error:
                raise ValueError(f"Invalid project XML in {project}: {error}") from error
            parsed.append((project, root))
            register_identifier(project.stem, repository.name)
            for element in root.iter():
                if _element_name(element) in {"PackageId", "AssemblyName"} and element.text:
                    register_identifier(element.text, repository.name)
        project_trees[repository.name] = parsed

    dependencies: set[DependencySpec] = set()

    def add(source: RepositorySpec, target_name: str, label: str) -> None:
        if source.name != target_name:
            dependencies.add(DependencySpec(source.name, target_name, label))

    for source in repositories:
        for project_path, root in project_trees[source.name]:
            for element in root.iter():
                element_name = _element_name(element)
                include = (element.get("Include") or element.get("Update") or "").strip()
                if not include:
                    continue
                if element_name == "PackageReference":
                    matches = identifiers.get(include.casefold(), set())
                    if len(matches) > 1:
                        raise ValueError(
                            f"Ambiguous local PackageReference {include} in {project_path}: "
                            f"{', '.join(sorted(matches))}"
                        )
                    if matches:
                        add(source, next(iter(matches)), "PackageReference")
                elif element_name == "ProjectReference":
                    referenced_path = (project_path.parent / include.replace("\\", "/")).resolve()
                    matches = [
                        repository.name
                        for repository in repositories
                        if referenced_path.is_relative_to(repository.path)
                    ]
                    if len(matches) > 1:
                        raise ValueError(
                            f"Ambiguous local ProjectReference {include} in {project_path}: "
                            f"{', '.join(sorted(matches))}"
                        )
                    if matches:
                        add(source, matches[0], "ProjectReference")

    return sorted(
        dependencies,
        key=lambda item: (
            item.source.casefold(),
            item.target.casefold(),
            item.label.casefold(),
        ),
    )


def mermaid_text(
    repositories: list[RepositorySpec], dependencies: list[DependencySpec]
) -> str:
    repositories = sorted(repositories, key=lambda item: item.name.casefold())
    dependencies = sorted(
        dependencies,
        key=lambda item: (
            item.source.casefold(),
            item.target.casefold(),
            item.label.casefold(),
        ),
    )
    identifiers = {
        repository.name: f"R{index}" for index, repository in enumerate(repositories)
    }
    lines = ["flowchart LR"]
    for repository in repositories:
        label = repository.name.replace('"', "&quot;")
        lines.append(f'    {identifiers[repository.name]}["{label}"]')
    for dependency in dependencies:
        label = dependency.label.replace('"', "&quot;")
        lines.append(
            f'    {identifiers[dependency.source]} -->|"{label}"| '
            f'{identifiers[dependency.target]}'
        )
    return "\n".join(lines) + "\n"


def update_readme(path: Path, mermaid: str) -> None:
    start = "<!-- repository-graph:start -->"
    end = "<!-- repository-graph:end -->"
    content = path.read_text(encoding="utf-8")
    replacement = f"{start}\n```mermaid\n{mermaid}```\n{end}"
    pattern = re.compile(re.escape(start) + r".*?" + re.escape(end), re.DOTALL)
    if not pattern.search(content):
        raise ValueError(f"{path} is missing repository graph markers")
    path.write_text(pattern.sub(lambda _: replacement, content), encoding="utf-8")


def write_outputs(
    repositories: list[RepositorySpec],
    dependencies: list[DependencySpec],
    output_dir: Path,
    readme: Path | None,
) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    mermaid = mermaid_text(repositories, dependencies)
    (output_dir / "repositories.mmd").write_text(mermaid, encoding="utf-8")
    if readme:
        update_readme(readme, mermaid)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--registry", type=Path, default=Path(__file__).with_name("repositories.yml")
    )
    parser.add_argument("--output-dir", type=Path, default=Path("graphs"))
    parser.add_argument("--readme", type=Path)
    parser.add_argument(
        "--list-repositories",
        action="store_true",
        help="Print name and absolute path as tab-separated rows, then exit",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    try:
        repositories = load_registry(args.registry)
        if args.list_repositories:
            for repository in repositories:
                print(f"{repository.name}\t{repository.path}")
            return 0
        dependencies = discover_dependencies(repositories)
        write_outputs(repositories, dependencies, args.output_dir, args.readme)
        print(
            f"Generated Mermaid flowchart for {len(repositories)} repositories and "
            f"{len(dependencies)} dependencies"
        )
        return 0
    except (FileNotFoundError, ValueError, yaml.YAMLError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
