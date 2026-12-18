# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=knowledge — curated knowledge entries + instruction files.

The knowledge base holds project/domain/procedural facts the team or
agent curates; `instructions` surfaces the AGENTS.md-style files found
in workspace roots — the repo-authored rules already live in the
system prompt, this op lets the model re-list them.
"""

from __future__ import annotations

from typing import Any

from .. import knowledge as _k


def add(ctx: Any, content: str = "", category: str = "project",
        title: str | None = None,
        tags: list[str] | None = None) -> dict[str, Any]:
    if not content:
        raise ValueError("knowledge.add needs content")
    return _k.add(ctx.store, content, category=category, title=title,
                  tags=tags)


def search(ctx: Any, query: str = "", category: str | None = None,
           limit: int = 10) -> list[dict[str, Any]]:
    return _k.search(ctx.store, query, category=category, limit=limit)


def get(ctx: Any, entry_id: str = "") -> dict[str, Any]:
    e = _k.get(ctx.store, entry_id)
    if e is None:
        raise KeyError(f"knowledge entry not found: {entry_id}")
    return e


def list(ctx: Any, category: str | None = None,
         limit: int = 50) -> list[dict[str, Any]]:
    return _k.list_entries(ctx.store, category=category, limit=limit)


def instructions(ctx: Any) -> list[dict[str, Any]]:
    return [{k: v for k, v in f.items() if k != "content"}
            for f in _k.instruction_files(ctx)]


def remove(ctx: Any, entry_id: str = "") -> dict[str, Any]:
    return {"removed": _k.remove(ctx.store, entry_id)}


OPS = {
    "add": add, "search": search, "get": get, "list": list,
    "instructions": instructions,
    "remove": remove,
}
