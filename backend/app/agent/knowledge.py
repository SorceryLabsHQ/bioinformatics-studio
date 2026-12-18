# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Knowledge base — curated entries + repo-authored instructions.

Two jobs:

1. A searchable store of curated knowledge entries — categorized notes
   (project / domain / procedural / user) persisted per user under the
   `agent.knowledge` setting row.
2. Instruction-file discovery — AGENTS.md-style files at workspace
   roots are inlined into the system prompt so rules authored inside a
   repo reach the model automatically. Discovery is bounded to declared
   workspace roots and read through FileService (ignore rules honored).

Search is overlap-ranked over title+content+tags — the corpus is small
enough that set intersection beats maintaining an index. Writes go
through update_setting_json so concurrent adds can't clobber.
"""

from __future__ import annotations

import re
import time
import uuid
from typing import Any

KEY = "agent.knowledge"
CATEGORIES = {"project", "domain", "procedural", "user",
              "tool_pattern"}
_CAP = 300

# instruction files discovered per workspace root, in precedence order
INSTRUCTION_FILES = ("AGENTS.md", ".sorcery/AGENT.md", "CLAUDE.md",
                     ".agents.md")
_MAX_INSTRUCTION_CHARS = 8_000

_WORDS = re.compile(r"[a-z0-9_]+")


def _entries(store: Any) -> list[dict[str, Any]]:
    v = store.get_setting(KEY)
    return list(v) if isinstance(v, list) else []


def add(store: Any, content: str, *, category: str = "project",
        title: str | None = None, tags: list[str] | None = None) -> dict:
    if category not in CATEGORIES:
        raise ValueError(
            f"unknown category '{category}' — {sorted(CATEGORIES)}")
    entry = {
        "id": f"k-{uuid.uuid4().hex[:12]}",
        "category": category,
        "title": title or content.split("\n", 1)[0][:80],
        "content": content,
        "tags": list(tags or []),
        "created_at": time.time(),
    }
    out: dict[str, Any] = {}

    def apply(current: list | None) -> list:
        rows = list(current or [])
        rows.append(entry)
        out["entry"] = entry
        # machine-learned tool patterns are expendable — they go first
        # so they can never push curated entries out of the cap
        while len(rows) > _CAP:
            i = next((i for i, r in enumerate(rows)
                      if r.get("category") == "tool_pattern"), 0)
            rows.pop(i)
        return rows

    store.update_setting_json(KEY, apply)
    return out["entry"]


def search(store: Any, query: str, *, category: str | None = None,
           limit: int = 10) -> list[dict]:
    """Query terms vs entry terms — hits ranked by coverage of the
    query, with title matches worth double."""
    wanted = set(_WORDS.findall(query.lower()))
    if not wanted:
        return []
    scored = []
    for e in _entries(store):
        if category and e["category"] != category:
            continue
        if not category and e["category"] == "tool_pattern":
            continue   # surfaced via db help, not injected as recall
        body = set(_WORDS.findall((e["content"] + " " +
                                   " ".join(e["tags"])).lower()))
        title = set(_WORDS.findall(e["title"].lower()))
        cover = len(wanted & body) + 2 * len(wanted & title)
        if cover:
            scored.append((cover / len(wanted), e))
    scored.sort(key=lambda s: s[0], reverse=True)
    return [{**e, "relevance": round(s, 3)} for s, e in scored[:limit]]


def list_entries(store: Any, *, category: str | None = None,
                 limit: int = 50) -> list[dict]:
    rows = _entries(store)
    rows = ([e for e in rows if e["category"] == category] if category
            else [e for e in rows if e["category"] != "tool_pattern"])
    return rows[-limit:]


def get(store: Any, entry_id: str) -> dict | None:
    for e in _entries(store):
        if e["id"] == entry_id:
            return e
    return None


def remove(store: Any, entry_id: str) -> bool:
    out: dict[str, Any] = {}

    def apply(current: list | None) -> list:
        rows = list(current or [])
        kept = [e for e in rows if e["id"] != entry_id]
        out["removed"] = len(kept) != len(rows)
        return kept

    store.update_setting_json(KEY, apply)
    return bool(out.get("removed"))


def instruction_files(ctx: Any) -> list[dict[str, str]]:
    """AGENTS.md-style files across workspace roots, read through
    FileService — repo-authored rules the model must see."""
    found: list[dict[str, str]] = []
    files = getattr(ctx, "files", None)
    workspaces = getattr(ctx, "workspaces", None)
    if files is None or workspaces is None:
        return found
    for folder in workspaces.list():
        for rel in INSTRUCTION_FILES:
            try:
                doc = files.read(files.resolve(folder.id, rel))
            except Exception:
                continue
            if doc.get("encoding") != "utf-8":
                continue
            found.append({"ws": folder.id, "path": rel,
                          "content": doc["content"][:_MAX_INSTRUCTION_CHARS]})
    return found
