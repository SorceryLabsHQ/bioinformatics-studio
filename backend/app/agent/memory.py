# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Long-term memory for the agent — per-user, persisted in the Store.

Five memory classes model what the agent should retain:

  semantic    — facts and concepts ("the reference build is hg38")
  episodic    — dated events ("run r-42 OOM-killed")
  procedural  — practices and how-tos ("this lab normalizes with DESeq2")
  profile     — user and lab preferences
  contextual  — session-scoped working context

Ranking: effective weight = importance · e^(−λ·age), where age is days
since last access; a query adds a term-overlap multiplier. Recalling a
memory refreshes its access timestamp, so frequently used knowledge
ages slowly while disused entries sink. Everything lives in one
settings row (`agent.memories`), hard-capped at MAX_ENTRIES; every
mutation funnels through update_setting_json so concurrent writers
serialize on the store lock.
"""

from __future__ import annotations

import math
import re
import time
import uuid
from typing import Any

KEY = "agent.memories"

TYPES = {"semantic", "episodic", "procedural", "profile", "contextual"}
IMPORTANCE = {"critical": 5, "high": 4, "medium": 3, "low": 2, "trivial": 1}

MAX_ENTRIES = 500          # forget the weakest beyond this
_LN2 = math.log(2)
_DECAY_PER_DAY = _LN2 / 30.0   # λ: importance halves every ~30 idle days

_TOKEN_RE = re.compile(r"[a-z0-9_]+")


def _entries(store: Any) -> list[dict[str, Any]]:
    v = store.get_setting(KEY)
    return list(v) if isinstance(v, list) else []


def _tokens(*parts: str) -> set[str]:
    return set(_TOKEN_RE.findall(" ".join(parts).lower()))


def _normalized(text: str) -> str:
    return " ".join(text.lower().split())


def _weight(m: dict[str, Any]) -> float:
    """importance decayed by idle time since last access."""
    base = float(m.get("importance", IMPORTANCE["medium"]))
    age_days = max(
        0.0,
        (time.time() - float(m.get("accessed_at", m.get("created_at", 0))))
        / 86400,
    )
    return base * math.exp(-_DECAY_PER_DAY * age_days)


def _mark_accessed(m: dict[str, Any]) -> None:
    m["accessed_at"] = time.time()
    m["access_count"] = int(m.get("access_count", 0)) + 1


def _out(m: dict[str, Any], **extra: Any) -> dict[str, Any]:
    row = {k: v for k, v in m.items() if k != "normalized"}  # older stored field
    row.update(extra)
    return row


def _transact(store: Any, step) -> Any:
    """Read-modify-write under the store lock; `step` returns the new
    list and may set out['result'] for the caller-facing value. Over
    MAX_ENTRIES the WEAKEST entries (importance decayed by idle time)
    are dropped — not merely the oldest inserted."""
    out: dict[str, Any] = {}

    def apply(current: list | None) -> list:
        kept = step(list(current or []), out)
        if len(kept) > MAX_ENTRIES:
            kept = sorted(kept, key=_weight, reverse=True)[:MAX_ENTRIES]
        return kept

    store.update_setting_json(KEY, apply)
    return out.get("result")


def remember(store: Any, content: str, *, mtype: str = "semantic",
             importance: str = "medium",
             tags: list[str] | None = None,
             session_id: str | None = None) -> dict[str, Any]:
    """Persist a memory. Re-remembering the same content reinforces the
    existing entry (importance bump + fresh access) instead of duping."""
    if mtype not in TYPES:
        raise ValueError(f"unknown memory type '{mtype}' — {sorted(TYPES)}")
    norm = _normalized(content)
    now = time.time()

    def step(memories: list, out: dict) -> list:
        for m in memories:
            if _normalized(m["content"]) == norm:
                m["importance"] = min(5.0, float(m["importance"]) + 0.5)
                _mark_accessed(m)
                out["result"] = _out(m)
                return memories
        entry = {
            "id": f"mem-{uuid.uuid4().hex[:12]}",
            "type": mtype,
            "content": content,
            "importance": float(IMPORTANCE.get(importance, IMPORTANCE["medium"])),
            "tags": list(tags or []),
            "session_id": session_id,
            "created_at": now,
            "accessed_at": now,
            "access_count": 0,
        }
        memories.append(entry)
        out["result"] = _out(entry)
        return memories

    return _transact(store, step)


def recall(store: Any, query: str | None = None, *,
           mtype: str | None = None, limit: int = 10) -> list[dict[str, Any]]:
    """Ranked retrieval: weight × term overlap. Hits are marked accessed
    so recall itself reinforces memory."""
    qt = _tokens(query or "")
    ranked: list[tuple[float, dict[str, Any]]] = []
    for m in _entries(store):
        if mtype and m["type"] != mtype:
            continue
        weight = _weight(m)
        if qt:
            shared = len(qt & _tokens(m["content"], " ".join(m.get("tags") or [])))
            if not shared:
                continue
            weight *= 1 + shared / len(qt)
        ranked.append((weight, m))
    ranked.sort(key=lambda r: r[0], reverse=True)

    hits, refreshes = [], {}
    for weight, m in ranked[:limit]:
        _mark_accessed(m)
        refreshes[m["id"]] = (m["accessed_at"], m["access_count"])
        hits.append(_out(m, score=round(weight, 3)))

    # merge the access marks back by id — a concurrent remember/forget
    # can't be clobbered by this snapshot
    def apply(current: list | None) -> list:
        rows = list(current or [])
        for row in rows:
            r = refreshes.get(row["id"])
            if r:
                row["accessed_at"] = r[0]
                row["access_count"] = max(int(row.get("access_count", 0)), r[1])
        return rows

    store.update_setting_json(KEY, apply)
    return hits


def forget(store: Any, memory_id: str) -> bool:
    def step(memories: list, out: dict) -> list:
        kept = [m for m in memories if m["id"] != memory_id]
        out["result"] = len(kept) != len(memories)
        return kept

    return bool(_transact(store, step))


def get(store: Any, memory_id: str) -> dict[str, Any] | None:
    for m in _entries(store):
        if m["id"] == memory_id:
            _mark_accessed(m)
            # same merge-back as recall — a get that reinforces must
            # persist, or the access bookkeeping is fiction
            ts, count = m["accessed_at"], m["access_count"]

            def apply(current: list | None) -> list:
                rows = list(current or [])
                for row in rows:
                    if row["id"] == memory_id:
                        row["accessed_at"] = ts
                        row["access_count"] = max(
                            int(row.get("access_count", 0)), count)
                return rows

            store.update_setting_json(KEY, apply)
            return _out(m)
    return None


def stats(store: Any) -> dict[str, Any]:
    entries = _entries(store)
    by_type: dict[str, int] = {}
    for m in entries:
        by_type[m["type"]] = by_type.get(m["type"], 0) + 1
    return {"count": len(entries), "by_type": by_type, "cap": MAX_ENTRIES}
