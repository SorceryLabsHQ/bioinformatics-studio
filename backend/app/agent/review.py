# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""File review queue — snapshot-before-write + accept/reject.

AI writes go straight through FileService (the file is the authority),
but the FIRST agent write to a file in a session snapshots the original
bytes into the store. The user can then:

  accept — drop the snapshot (change stands)
  reject — restore the snapshot (or delete if the AI created the file)

Repeat writes in one session keep the first snapshot — review always
diffs against pre-AI state. Snapshots persist under
`agent.reviews.<session_id>` so the queue survives restarts.
"""

from __future__ import annotations

import base64
import hashlib
import time
from typing import Any

_KEY = "agent.reviews"
_MAX_SNAPSHOT_CHARS = 200_000


def _pending(store: Any, session_id: str) -> dict[str, Any]:
    v = store.get_setting(f"{_KEY}.{session_id}")
    return dict(v) if isinstance(v, dict) else {}


def _update(store: Any, session_id: str, fn) -> Any:
    """Read-modify-write under the store's lock — the agent writes
    snapshots on the loop while the user answers accept/reject on the
    API; a get/set pair would lose one side."""
    out: dict[str, Any] = {}

    def apply(current: dict | None) -> dict:
        return fn(dict(current or {}), out)

    store.update_setting_json(f"{_KEY}.{session_id}", apply)
    return out.get("result")


def _review_id(ws: str, path: str) -> str:
    return hashlib.sha1(f"{ws}:{path}".encode()).hexdigest()[:16]


def notify_review(bus: Any, session_id: str,
                  owner: str | None = None) -> None:
    """Pending-review set changed — every chat window refetches its
    list. Best-effort: a dead bus must never fail the write that
    caused it."""
    try:
        bus.publish("agent.review", {"session_id": session_id},
                    owner=owner)
    except Exception:
        pass


def snapshot_before_write(store: Any, session_id: str, ws: str,
                          path: str, files: Any) -> dict[str, Any] | None:
    """First-write-in-session snapshot — idempotent by design.
    Returns the created row (so callers can announce it), or None when
    this file was already snapshotted this session."""
    rid = _review_id(ws, path)
    if rid in _pending(store, session_id):
        return None
    resolved = files.resolve(ws, path)
    # existence is decided by stat, not by read success — a file that
    # exists but can't be snapshotted (too large, binary, unreadable)
    # must never be rejected into deletion
    existed = files.exists(resolved)
    before: str | None = ""
    oversized = False
    if existed:
        try:
            doc = files.read(resolved)
            content = doc.get("content", "")
            if doc.get("encoding") == "base64":
                before = "base64:" + content
            elif len(content) > _MAX_SNAPSHOT_CHARS:
                # a truncated snapshot can't restore the file — mark it
                # unrestorable instead of letting reject write a
                # truncated copy back over the original
                before = None
                oversized = True
            else:
                before = content
        except Exception:
            # can't restore content — mark unsnapshotable so reject
            # refuses rather than writing empty bytes over real data
            before = None

    def apply(reviews: dict, out: dict) -> dict:
        row = {
            "ws": ws, "path": path,
            "before": before, "existed": existed,
            "created_at": time.time(),
        }
        if oversized:
            row["oversized"] = True
        if rid not in reviews:
            reviews[rid] = row
            out["result"] = row
        return reviews
    return _update(store, session_id, apply)


def snapshot_setting(store: Any, session_id: str, key: str,
                     label: str) -> dict[str, Any] | None:
    """Pre-mutation snapshot of a settings value (e.g. the knowledge
    graph before a bio_fetch ingest). Same queue, kind='setting' —
    reject restores the stored value instead of file bytes. Returns
    the created row, or None when already snapshotted."""
    rid = _review_id("setting", key)
    if rid in _pending(store, session_id):
        return None
    before = store.get_setting(key)

    def apply(reviews: dict, out: dict) -> dict:
        if rid not in reviews:
            reviews[rid] = {
                "kind": "setting", "key": key,
                "ws": "settings", "path": label,
                "before": before, "existed": before is not None,
                "created_at": time.time(),
            }
            out["result"] = reviews[rid]
        return reviews
    return _update(store, session_id, apply)


def list_pending(store: Any, session_id: str) -> list[dict[str, Any]]:
    return [{**v, "id": k}
            for k, v in _pending(store, session_id).items()]


def diff(store: Any, session_id: str, review_id: str,
         files: Any) -> dict[str, Any]:
    """Before/after pair for the review UI."""
    r = _pending(store, session_id).get(review_id)
    if r is None:
        raise KeyError(f"no review {review_id}")
    if r.get("kind") == "setting":
        after = store.get_setting(r["key"])
        return {"id": review_id, "ws": r["ws"], "path": r["path"],
                "kind": "setting",
                "before": r["before"], "after": after,
                "existed": r["existed"],
                "changed": after != r["before"]}
    try:
        doc = files.read(files.resolve(r["ws"], r["path"]))
        after = doc.get("content", "")
    except Exception:
        after = ""
    return {"id": review_id, "ws": r["ws"], "path": r["path"],
            "before": r["before"], "after": after,
            "existed": r["existed"],
            "changed": after != r["before"]}


def accept(store: Any, session_id: str, review_id: str) -> bool:
    def apply(reviews: dict, out: dict) -> dict:
        out["result"] = reviews.pop(review_id, None) is not None
        return reviews
    return bool(_update(store, session_id, apply))


def reject(store: Any, session_id: str, review_id: str,
           files: Any) -> bool:
    """Restore the snapshot — or delete the file if the AI created it."""
    r = _pending(store, session_id).get(review_id)
    if r is None:
        return False
    if r.get("kind") == "setting":
        if r["before"] is None:
            store.delete_setting(r["key"])
        else:
            store.set_setting(r["key"], r["before"])

        def apply_setting(reviews: dict, out: dict) -> dict:
            reviews.pop(review_id, None)
            return reviews
        _update(store, session_id, apply_setting)
        return True
    resolved = files.resolve(r["ws"], r["path"])
    if not r["existed"]:
        try:
            files.delete(resolved)
        except Exception:
            pass  # already gone — nothing to restore
    elif r["before"] is None:
        # existed but snapshot failed — restoring would lose data
        return False
    else:
        content = r["before"]
        data = (base64.b64decode(content[7:])
                if content.startswith("base64:")
                else content.encode("utf-8"))
        files.write(resolved, data)

    def apply(reviews: dict, out: dict) -> dict:
        reviews.pop(review_id, None)
        return reviews
    _update(store, session_id, apply)
    return True
