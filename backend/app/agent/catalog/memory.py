# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=memory — the agent's long-term memory, persisted per user.

Semantic/episodic/procedural memories with importance + decay —
recall reinforces, disuse sinks. The agent writes facts it should
remember across sessions (`remember`), reads them back with
relevance scoring (`recall`).
"""

from __future__ import annotations

from typing import Any

from .. import memory as _mem


def remember(ctx: Any, content: str = "", type: str = "semantic",
             importance: str = "medium",
             tags: list[str] | None = None) -> dict[str, Any]:
    if not content:
        raise ValueError("remember needs content")
    return _mem.remember(ctx.store, content, mtype=type,
                         importance=importance, tags=tags,
                         session_id=ctx.session_id)


def recall(ctx: Any, query: str = "", type: str | None = None,
           limit: int = 10) -> list[dict[str, Any]]:
    return _mem.recall(ctx.store, query or None, mtype=type,
                       limit=limit)


def get(ctx: Any, memory_id: str = "") -> dict[str, Any]:
    m = _mem.get(ctx.store, memory_id)
    if m is None:
        raise KeyError(f"memory not found: {memory_id}")
    return m


def list(ctx: Any, type: str | None = None,
         limit: int = 50) -> list[dict[str, Any]]:
    return _mem.recall(ctx.store, None, mtype=type, limit=limit)


def forget(ctx: Any, memory_id: str = "") -> dict[str, Any]:
    return {"forgotten": _mem.forget(ctx.store, memory_id)}


def stats(ctx: Any) -> dict[str, Any]:
    return _mem.stats(ctx.store)


OPS = {
    "remember": remember, "recall": recall, "get": get,
    "list": list, "stats": stats,
    "forget": forget,
}
