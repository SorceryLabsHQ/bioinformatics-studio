# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""EventLog — the append-only spine. seq is monotonic per run, enforced
by UNIQUE(run_id,seq); a skipped or reordered seq is a bug that raises.

Everything else — WS stream, status API, canvas rings — folds this log.
Write-then-broadcast: the row commits BEFORE the bus event publishes, so
a replayed client can never see something the log didn't record.
"""

from __future__ import annotations

import json
import threading
from typing import Any, Callable, Iterator

from ..models import EVENT_KINDS


# event kinds that are node lifecycle states (vs log/progress/display
# payload events) — snapshot folds only these into per-node status
_NODE_STATUS_KINDS = frozenset({
    "queued", "running", "waiting", "completed", "failed",
    "cancelled", "skipped",
})


class EventLog:
    def __init__(self, store) -> None:
        self.store = store                     # duck-typed: read/write/txn
        self._seq_locks: dict[str, threading.Lock] = {}
        self._next_seq: dict[str, int] = {}
        self._seq_guard = threading.Lock()
        # fanout hook — service sets this to bus.publish; DB append
        # commits FIRST, the hook fires after (write-then-broadcast)
        self.on_append: Callable[[str, str, str | None, str, Any, int], None] | None = None

    def _lock_for(self, run_id: str) -> threading.Lock:
        with self._seq_guard:
            return self._seq_locks.setdefault(run_id, threading.Lock())

    def lock_for(self, run_id: str) -> threading.Lock:
        """The per-run seq lock, exported for RuntimeStore —
        transition_node holds it across its whole read-check-write so
        event and state land in the same commit (and no seq can be
        minted in between)."""
        return self._lock_for(run_id)

    def next_seq_locked(self, run_id: str) -> int:
        """Caller holds _lock_for(run_id). In-memory counter seeded from
        the table once per run — the SELECT MAX per append was a whole
        extra read round-trip on every event."""
        s = self._next_seq.get(run_id)
        if s is None:
            row = self.store.read_one(
                "SELECT COALESCE(MAX(seq),0)+1 AS next FROM run_events "
                "WHERE run_id=?",
                (run_id,),
            )
            s = int(row["next"])
        self._next_seq[run_id] = s + 1
        return s

    @staticmethod
    def insert_locked(conn, run_id: str, seq: int, kind: str,
                      node_id: str | None, scope_path: str,
                      payload: Any) -> None:
        """The INSERT half of append(), exposed so a caller's txn can
        carry event+state in one commit."""
        conn.execute(
            """INSERT INTO run_events (run_id, seq, node_id, scope_path,
                                       kind, payload)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (run_id, seq, node_id, scope_path, kind,
             json.dumps(payload) if payload is not None else None),
        )

    def emit(self, run_id: str, kind: str, node_id: str | None,
             scope_path: str, payload: Any, seq: int) -> None:
        """Post-commit fanout — split from append so multi-statement
        txns emit exactly once, after THEIR commit."""
        if self.on_append:
            try:
                self.on_append(run_id, kind, node_id, scope_path,
                               payload, seq)
            except Exception:
                pass                        # fanout failure ≠ log failure

    def free(self, run_id: str) -> None:
        """Drop a run's lock + seq cache — delete_run makes them dead
        weight forever otherwise (unbounded _seq_locks growth)."""
        with self._seq_guard:
            self._seq_locks.pop(run_id, None)
        self._next_seq.pop(run_id, None)

    def append(
        self,
        run_id: str,
        kind: str,
        *,
        node_id: str | None = None,
        scope_path: str = "",
        payload: Any = None,
    ) -> int:
        """Append one event; returns its seq. kind is validated — a typo'd
        kind is a CHECK violation we'd rather catch here than at 3am."""
        if kind not in EVENT_KINDS:
            raise ValueError(f"unknown event kind {kind!r}")
        with self._lock_for(run_id):
            seq = self.next_seq_locked(run_id)

            def ins(conn):
                self.insert_locked(conn, run_id, seq, kind, node_id,
                                   scope_path, payload)
            self.store.txn(ins)
        self.emit(run_id, kind, node_id, scope_path, payload, seq)
        return seq

    def replay(
        self, run_id: str, *, after_seq: int = 0, limit: int = 10_000,
    ) -> Iterator[dict[str, Any]]:
        rows = self.store.read(
            """SELECT seq, node_id, scope_path, kind, payload, ts
               FROM run_events WHERE run_id=? AND seq>? ORDER BY seq LIMIT ?""",
            (run_id, after_seq, limit),
        )
        for r in rows:
            d = dict(r)
            d["payload"] = json.loads(d["payload"]) if d["payload"] else None
            yield d

    def latest_seq(self, run_id: str) -> int:
        row = self.store.read_one(
            "SELECT COALESCE(MAX(seq),0) AS s FROM run_events WHERE run_id=?",
            (run_id,),
        )
        return int(row["s"])

    def snapshot(self, run_id: str) -> dict[str, Any]:
        """Fold → {node_id: latest status-ish event} + run status — the
        reconnect contract (snapshot + tail, overlap dedups by seq)."""
        node_state: dict[str, dict[str, Any]] = {}
        run_status = "queued"
        for ev in self.replay(run_id):
            if ev["node_id"] is None:
                if ev["kind"] == "run_status":
                    run_status = str((ev["payload"] or {}).get("status", run_status))
                continue
            # only lifecycle kinds carry node status — a 'log' or
            # 'progress' event after 'completed' must not masquerade as
            # the node's state on reconnect
            if ev["kind"] not in _NODE_STATUS_KINDS:
                continue
            node_state[ev["node_id"]] = {
                "status": ev["kind"], "seq": ev["seq"],
                "scope_path": ev["scope_path"],
                "payload": ev["payload"],
            }
        return {"run_status": run_status, "nodes": node_state,
                "seq": self.latest_seq(run_id)}
