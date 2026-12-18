# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Tracebook (.tracebook) + minitrace (.minitrace) writer.

One campaign = one `section` line in `<stem>.tracebook` (the index —
sections, iteration ledger, scores, decisions, close rollups) plus one
detail file `<stem>/<run_id>-<node_id>-itNNNN.minitrace` per
iteration (every node/tool call
inside that campaign). Both are append-only JSONL sharing ONE line
vocabulary: a minitrace is a single-section tracebook, so one parser
reads both. See problems/agentic_loops/DESIGN_campaign_trace.md.

Write discipline:
  - append-only: one complete JSON object per line under a per-path
    lock (parallel xargs iterations append from one process serially).
    A crash truncates the last line at worst — readers MUST tolerate a
    partial tail and unknown `t`/fields (forward tolerance, v1).
  - spans write ONCE on completion carrying started + latency_ms —
    absence = still running, file ending mid-run = interrupted.
  - refs not payloads: artifact rows → {sha,dtype,bytes,preview} —
    the trace indexes the artifact store, it never duplicates it.
  - all writes happen in the orchestrator process — node subprocesses
    never append.
"""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from typing import Any

TBK_FORMAT = "sorcery-tracebook"
MTK_FORMAT = "sorcery-minitrace"
FMT_VERSION = 1
INDEX_EXT = ".tracebook"
DETAIL_EXT = ".minitrace"

# preview budget inside a ref — scalars and small values travel inline
# so the trace reads like a transcript; anything bigger is ref-only
INLINE_CAP = 4096

_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def _lock_for(path: Path) -> threading.Lock:
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(str(path), threading.Lock())


def _utc() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime())


def stems(confined: Path) -> tuple[Path, Path]:
    """Resolved trace param → (index file, detail dir). Accepts the
    stem bare or with the index suffix; 'audit' or 'audit.tracebook'
    both mean audit.tracebook + audit/<run>.minitrace."""
    s = str(confined)
    if s.endswith(INDEX_EXT):
        s = s[: -len(INDEX_EXT)]
    return Path(s + INDEX_EXT), Path(s)


def detail_path(detail_dir: Path, run_id: str, node_id: str,
                it: int) -> Path:
    """One detail file PER ITERATION — `xargs` workers write disjoint
    files so parallel append is safe by construction; 400 experiments
    means 400 minitraces + one index."""
    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in node_id)
    return detail_dir / f"{run_id}-{safe}-it{it:04d}{DETAIL_EXT}"


def preview(v: Any, cap: int = INLINE_CAP) -> Any:
    """Inline if it serializes small, else a bounded head. Never raises
    — an unserializable value becomes its type name, not a failure."""
    try:
        raw = json.dumps(v, ensure_ascii=False, default=str)
    except Exception:
        return f"<{type(v).__name__}>"
    if len(raw) <= cap:
        return v
    if isinstance(v, str):
        return v[: cap - 1] + "…"
    return {"_truncated": len(raw), "head": raw[:cap] + "…"}


def ref_of(art: dict) -> dict:
    """Artifact row → the ref shape recorded in spans/items."""
    return {"sha": art.get("checksum") or "",
            "dtype": art.get("dtype") or "",
            "bytes": int(art.get("bytes") or 0),
            "port": art.get("port_id") or ""}


class Tbk:
    """Append-only writer for ONE file. `fmt` selects the header stamp;
    emit() drops reserved keys and None values so callers stay terse."""

    def __init__(self, path: Path, fmt: str) -> None:
        self.path = path
        self._fmt = fmt
        self._wrote_header = False

    def emit(self, rec: dict) -> None:
        if not self._wrote_header:
            self._append({"t": "header", "format": self._fmt,
                          "format_version": FMT_VERSION,
                          "created": _utc()})
            self._wrote_header = True
        self._append({k: v for k, v in rec.items() if v is not None})

    def _append(self, rec: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(rec, ensure_ascii=False, default=str) + "\n"
        with _lock_for(self.path):
            with self.path.open("a", encoding="utf-8") as f:
                f.write(line)

    # -- vocabulary ------------------------------------------------------

    def section(self, run_id: str, **kw: Any) -> None:
        self.emit({"t": "section", "run_id": run_id,
                   "opened": _utc(), **kw})

    def span(self, span: str, kind: str, name: str, *,
             parent: str = "", run_id: str | None = None,
             started: str | None = None, status: str | None = None,
             latency_ms: int | None = None,
             level: str | None = None,
             status_message: str | None = None,
             seq: int | None = None, scope: str | None = None,
             input: Any = None, output: Any = None,
             attrs: dict | None = None) -> None:
        self.emit({"t": "span", "span": span, "parent": parent,
                   "kind": kind, "name": name, "run_id": run_id,
                   "started": started, "status": status,
                   "latency_ms": latency_ms, "level": level,
                   "status_message": status_message, "seq": seq,
                   "scope": scope, "input": input, "output": output,
                   "attrs": attrs})

    def event(self, span: str, kind: str, **kw: Any) -> None:
        self.emit({"t": "event", "span": span, "kind": kind,
                   "ts": _utc(), **kw})

    def score(self, span: str, name: str, value: Any, *,
              run_id: str | None = None,
              source: str | None = None) -> None:
        self.emit({"t": "score", "span": span, "name": name,
                   "value": value, "source": source,
                   **({"run_id": run_id} if run_id else {})})

    def item(self, i: int, run_id: str | None = None,
             **kw: Any) -> None:
        self.emit({"t": "item", "i": i,
                   **({"run_id": run_id} if run_id else {}), **kw})

    def close(self, run_id: str, status: str, **kw: Any) -> None:
        self.emit({"t": "close", "run_id": run_id, "status": status,
                   "closed": _utc(), **kw})
