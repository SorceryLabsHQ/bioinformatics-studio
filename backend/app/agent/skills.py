# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Skill discovery — on-demand prompt fragments backed by real dirs.

A skill is a SKILL.md inside a named subdirectory, or a bare *.md, with
frontmatter fields `name` / `description` / `tags`. The suite index
only carries name + description; the body loads on invoke — context
budget belongs to the task, not the catalog.

Discovery merges three roots, later wins on name collision:

  1. prompts/suite/skills/      — shipped with the app
  2. <workspace>/.sorcery/skills/  — per-repo skills
  3. flags["agent.skills.dir"]  — user-configured extra dir

`flags["agent.skills.disabled"]` is a name list — disabled skills stay
on disk but leave the index.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .prompts import PROMPTS_DIR

_FRONTMATTER = re.compile(r"\A---\s*\n(.*?)\n---\s*\n", re.S)


@dataclass
class Skill:
    name: str
    description: str
    path: str
    content: str = ""
    tags: list[str] = field(default_factory=list)
    enabled: bool = True
    origin: str = "workspace"   # suite | workspace | extra

    def to_dict(self) -> dict[str, Any]:
        return {"name": self.name, "description": self.description,
                "path": self.path, "tags": self.tags,
                "enabled": self.enabled, "origin": self.origin}


def _frontmatter(text: str) -> tuple[dict[str, str], str]:
    """Split a leading `--- ... ---` block into raw key/value fields;
    returns ({}, text) when absent."""
    m = _FRONTMATTER.match(text)
    if not m:
        return {}, text
    fields = {}
    for line in m.group(1).splitlines():
        key, sep, val = line.partition(":")
        if sep:
            fields[key.strip().lower()] = val.strip().strip('"\'')
    return fields, text[m.end():]


def _load(path: Any, origin: str, parent_name: str = "") -> Skill | None:
    try:
        # read_bytes().decode() rather than read_text(errors=...) — the
        # importlib Traversable protocol (which is all Nuitka's resource
        # reader implements) has no errors= kwarg on read_text
        raw = path.read_bytes().decode("utf-8", "replace")
    except (OSError, AttributeError):
        return None
    fname = path.name
    stem = fname[:-3] if fname.endswith(".md") else fname
    name = parent_name if fname == "SKILL.md" else stem
    fields, body = _frontmatter(raw)
    desc = fields.get("description", "")
    if not desc:
        desc = next((ln.strip("# ") for ln in body.splitlines()
                     if ln.strip()), name)
    tags = [t.strip() for t in fields.get("tags", "").strip("[]").split(",")
            if t.strip()]
    return Skill(name=fields.get("name") or name, description=desc,
                 path=str(path), content=body.strip(), tags=tags,
                 origin=origin)


def _walk(node: Any):
    """Recursive (entry, parent) walk using only the importlib
    Traversable protocol (iterdir/is_dir/is_file/name) — Nuitka's
    resource reader is exactly that minimal object: no .rglob, no
    .parent, no .stem. pathlib.Path satisfies the same surface, so
    real directories (workspace roots, extra dirs) walk unchanged."""
    try:
        entries = sorted(node.iterdir(), key=lambda e: e.name)
    except (OSError, AttributeError):
        return
    for entry in entries:
        try:
            if entry.is_dir():
                yield from _walk(entry)
            elif entry.is_file():
                yield entry, node
        except (OSError, AttributeError):
            continue


def _collect(root: Any, origin: str) -> list[Skill]:
    try:
        if not root.is_dir():
            return []
    except (OSError, AttributeError):
        return []
    found = []
    for p, parent in _walk(root):
        if not p.name.endswith(".md"):
            continue
        if p.name.upper().startswith("README"):
            continue  # docs, not skills
        if p.name == "SKILL.md" or parent is root:
            s = _load(p, origin,
                      parent_name=parent.name if parent is not None else "")
            if s:
                found.append(s)
    return found


def _roots(ctx: Any, flags: dict[str, Any] | None):
    yield PROMPTS_DIR / "suite" / "skills", "suite"
    workspaces = getattr(ctx, "workspaces", None)
    if workspaces is not None:
        for folder in workspaces.list():
            yield Path(folder.path) / ".sorcery" / "skills", "workspace"
    extra = (flags or {}).get("agent.skills.dir")
    if extra:
        yield Path(str(extra)), "extra"


def discover(ctx: Any, flags: dict[str, Any] | None = None) -> list[Skill]:
    """All skills visible to the session — merged roots, flag-disabled
    names marked `enabled=False`."""
    by_name: dict[str, Skill] = {}
    for root, origin in _roots(ctx, flags):
        for s in _collect(root, origin):
            by_name[s.name] = s
    disabled = set((flags or {}).get("agent.skills.disabled") or [])
    for s in by_name.values():
        s.enabled = s.name not in disabled
    return sorted(by_name.values(), key=lambda s: s.name)


_WORD = re.compile(r"[a-z0-9]+")
_STOP = frozenset(
    "the and for with from this that into your you can please use run "
    "make how what need want".split())


def _words(text: str) -> set[str]:
    return {w for w in _WORD.findall(text.lower())
            if len(w) > 1 and w not in _STOP}


def rank(skills: list[Skill], query: str) -> list[Skill]:
    """Skills most relevant to `query`, best first — name hits beat tag
    hits beat description hits; a skill whose whole name appears in the
    query gets a boost. Zero-score skills are dropped. Lets a
    hundreds-of-skills catalog surface the right few instead of the
    first N alphabetically."""
    q = _words(query)
    if not q:
        return []
    ql = query.lower()
    scored: list[tuple[int, str, Skill]] = []
    for s in skills:
        score = 4 if s.name.lower() in ql else 0
        name_w, tag_w = _words(s.name), _words(" ".join(s.tags))
        desc_w = _words(s.description)
        for t in q:
            score += 3 * (t in name_w) + 2 * (t in tag_w) + (t in desc_w)
        if score:
            scored.append((score, s.name, s))
    scored.sort(key=lambda r: (-r[0], r[1]))
    return [s for _, _, s in scored]


def search(ctx: Any, query: str, flags: dict[str, Any] | None = None,
           limit: int = 10) -> list[Skill]:
    """Enabled skills ranked against `query` (see rank)."""
    pool = [s for s in discover(ctx, flags) if s.enabled]
    return rank(pool, query)[:limit]


def invoke(ctx: Any, name: str,
           flags: dict[str, Any] | None = None) -> Skill | None:
    for s in discover(ctx, flags):
        if s.name == name:
            return s
    return None
