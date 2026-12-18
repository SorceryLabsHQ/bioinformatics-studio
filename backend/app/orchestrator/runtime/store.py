# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""RuntimeStore — the ONLY writer of runs/node_runs/artifacts rows
(ownership contract). Every status transition emits its event FIRST,
then updates the row — event-before-state, so replay reconstructs
exactly what the UI saw.

Sits on the duck-typed store interface (read/read_one/write/txn) — the
per-user Store in production, a fresh tmp store in tests.
"""

from __future__ import annotations

import json
import time
from typing import Any

from ...core.security import new_id
from ..models import NODE_TERMINAL, RUN_TERMINAL, NodeError
from .schema import ensure_schema
from .events import EventLog

# legal transitions — anything else is a bug, not a state
_NODE_EDGES = {
    "queued": {"running", "cancelled", "skipped"},
    "running": {"waiting", "completed", "failed", "cancelled",
                "queued"},                      # retry → re-queue
    # a gate wakes back into 'running' to commit its outputs, or
    # resolves straight to a terminal state
    "waiting": {"running", "completed", "failed", "cancelled"},
    # retry/re-dispatch re-queues a settled node — same-attempt edge for
    # resume paths that don't mint a fresh attempt row
    "completed": set(), "failed": {"queued"},
    "cancelled": {"queued"}, "skipped": {"queued"},
}
_RUN_EDGES = {
    "queued": {"running", "cancelled", "interrupted"},
    "running": {"completed", "failed", "cancelled", "paused", "interrupted"},
    # a paused run dies mid-wait with the process, same as running
    "paused": {"running", "cancelled", "interrupted"},
    "interrupted": {"running", "cancelled"},     # resume adopts
    "completed": set(), "failed": set(), "cancelled": set(),
}
_CAMPAIGN_EDGES = {
    "active": {"converged", "budget_exhausted", "stopped", "failed"},
    "converged": set(), "budget_exhausted": set(),
    "stopped": set(), "failed": set(),
}
_VERDICT_EDGES = {
    "pending": {"kept", "discarded", "crashed", "dead"},
    "kept": set(), "discarded": set(), "crashed": set(), "dead": set(),
}
GATE_DECISIONS = frozenset({"approved", "rejected", "expired", "cancelled"})


class TransitionError(Exception):
    pass


class RuntimeStore:
    def __init__(self, store, events: EventLog | None = None) -> None:
        self.store = store
        ensure_schema(store)
        self.events = events or EventLog(store)

    # -- runs -------------------------------------------------------------

    def open_run(
        self,
        runbook_path: str,
        plan_hash: str,
        *,
        trigger_kind: str = "manual",
        trigger_detail: str = "full",
        graph_rev: int = 0,
        flags_snapshot: dict | None = None,
        env_snapshot: dict | None = None,
        node_ids: list[dict[str, str]] | None = None,
        node_sigs: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """Create run + its queued node_runs atomically — a run row
        without its node rows is a half-write."""
        run_id = f"run_{new_id()[:12]}"

        # rows + their lifecycle events in ONE commit — a replay/WS
        # subscriber can never see a run row lacking its queued events
        emitted: list[tuple[int, str, str | None, Any]] = []
        with self.events.lock_for(run_id):
            def create(conn):
                conn.execute(
                    """INSERT INTO runs (id, runbook_path, graph_rev, plan_hash,
                                         trigger_kind, trigger_detail,
                                         env_snapshot, flags_snapshot, node_sigs)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (run_id, runbook_path, graph_rev, plan_hash, trigger_kind,
                     trigger_detail, json.dumps(env_snapshot or {}),
                     json.dumps(flags_snapshot or {}),
                     json.dumps(node_sigs or {})),
                )
                seq = self.events.next_seq_locked(run_id)
                pl = {"status": "queued", "runbook": runbook_path}
                self.events.insert_locked(
                    conn, run_id, seq, "run_status", None, "", pl)
                emitted.append((seq, "run_status", None, pl))
                for nd in node_ids or []:
                    conn.execute(
                        """INSERT INTO node_runs
                             (id, run_id, node_id, scope_path, origin_file,
                              title, kind, language, status, queued_at)
                           VALUES (?, ?, ?, '', ?, ?, ?, ?, 'queued', datetime('now'))""",
                        (f"nr_{new_id()[:12]}", run_id, nd["id"],
                         nd.get("origin_file", ""), nd.get("title", ""),
                         nd.get("kind", "tool"), nd.get("language", "")),
                    )
                    seq = self.events.next_seq_locked(run_id)
                    self.events.insert_locked(
                        conn, run_id, seq, "queued", nd["id"], "", None)
                    emitted.append((seq, "queued", nd["id"], None))
            self.store.txn(create)
        for seq, kind, nid, pl in emitted:
            self.events.emit(run_id, kind, node_id=nid, scope_path="",
                             payload=pl, seq=seq)
        return self.get_run(run_id)  # type: ignore[return-value]

    def get_run(self, run_id: str) -> dict[str, Any] | None:
        row = self.store.read_one("SELECT * FROM runs WHERE id=?", (run_id,))
        if not row:
            return None
        d = dict(row)
        for col in ("env_snapshot", "flags_snapshot", "node_sigs", "error"):
            if d.get(col):
                try:
                    d[col] = json.loads(d[col])
                except Exception:
                    pass
        return d

    def list_runs(
        self, runbook_path: str | None = None, *, limit: int = 100,
    ) -> list[dict[str, Any]]:
        if runbook_path:
            rows = self.store.read(
                "SELECT * FROM runs WHERE runbook_path=? "
                "ORDER BY created_at DESC LIMIT ?", (runbook_path, limit))
        else:
            rows = self.store.read(
                "SELECT * FROM runs ORDER BY created_at DESC LIMIT ?", (limit,))
        return [self.get_run(r["id"]) for r in rows]  # type: ignore[misc]

    def transition_run(self, run_id: str, to: str, *, error: dict | None = None) -> None:
        """Same contract as transition_node: the per-run seq lock spans
        read-check-write and the run_status event lands in the SAME
        commit — replay never sees the row without its event."""
        emit = False
        seq = -1
        payload: dict[str, Any] = {}
        with self.events.lock_for(run_id):
            run = self.get_run(run_id)
            if not run:
                raise KeyError(f"no run {run_id}")
            cur = run["status"]
            if to == cur:
                return
            if to not in _RUN_EDGES.get(cur, set()):
                raise TransitionError(
                    f"run {cur} → {to} is not a legal transition")
            sets, params = ["status=?"], [to]
            if to == "running" and not run.get("started_at"):
                sets.append("started_at=datetime('now')")
            if to in RUN_TERMINAL:
                sets.append("ended_at=datetime('now')")
            if error is not None:
                sets.append("error=?")
                params.append(json.dumps(error))
            params.append(run_id)
            payload = {"status": to,
                       **({"error": error} if error else {})}
            emit = True

            def all_in_one(conn):
                nonlocal seq
                seq = self.events.next_seq_locked(run_id)
                self.events.insert_locked(
                    conn, run_id, seq, "run_status", None, "", payload)
                conn.execute(
                    f"UPDATE runs SET {', '.join(sets)} WHERE id=?",
                    tuple(params))
            self.store.txn(all_in_one)
        if emit:
            self.events.emit(run_id, "run_status", node_id=None,
                             scope_path="", payload=payload, seq=seq)

    # -- node_runs ---------------------------------------------------------

    def node_run(self, run_id: str, node_id: str, scope_path: str = "") -> dict | None:
        row = self.store.read_one(
            """SELECT * FROM node_runs WHERE run_id=? AND node_id=? AND scope_path=?
               ORDER BY attempt DESC LIMIT 1""",
            (run_id, node_id, scope_path),
        )
        if not row:
            return None
        d = dict(row)
        if d.get("error"):
            try:
                d["error"] = json.loads(d["error"])
            except Exception:
                pass
        if d.get("outputs"):
            try:
                d["outputs"] = json.loads(d["outputs"])
            except Exception:
                pass
        return d

    def node_runs(self, run_id: str) -> list[dict[str, Any]]:
        rows = self.store.read(
            # queued_at has 1s precision — attempt rows land in the same
            # second, so tie-break on rowid (insertion order), not the
            # random id
            "SELECT * FROM node_runs WHERE run_id=? ORDER BY queued_at, rowid",
            (run_id,),
        )
        out = []
        for r in rows:
            d = dict(r)
            if d.get("error"):
                try:
                    d["error"] = json.loads(d["error"])
                except Exception:
                    pass
            out.append(d)
        return out

    def transition_node(
        self,
        run_id: str, node_id: str, to: str,
        *,
        scope_path: str = "",
        error: NodeError | dict | None = None,
        exit_code: int | None = None,
        pid: int | None = None,
        attempt: int | None = None,
    ) -> None:
        """Status edge validation + event-before-state. Terminal is final —
        a 'running' after terminal for the same node is a protocol error.
        `attempt` pins the row it lands on; an attempt above the latest
        INSERTs a fresh row, so a retry appends history instead of
        rewriting it."""
        # the per-run event seq lock spans the whole read-check-write:
        # insert-row + event + state-update land in ONE commit (was 2-3
        # commits plus a seq race window). Event-before-state now means
        # atomic — replay can never see the row without its event.
        emit = False
        seq = -1
        with self.events.lock_for(run_id):
            nr = self.node_run(run_id, node_id, scope_path)
            fresh = False
            if nr is None or (attempt is not None
                              and attempt > int(nr.get("attempt") or 1)):
                # first sighting → create the row (queued) then
                # transition; a re-queue for a NEW attempt is also a
                # fresh row
                fresh = True
                cur = "queued"
                cur_attempt = attempt if attempt is not None else 1
            else:
                cur = nr["status"]
                cur_attempt = int(nr.get("attempt") or 1)
            if to != cur and to not in _NODE_EDGES.get(cur, set()):
                raise TransitionError(
                    f"node {node_id}: {cur} → {to} illegal")

            # event FIRST — replay must reconstruct the state we're
            # about to write. Same-state calls (running→running to
            # record the pid) are field updates, not transitions — no
            # duplicate event. A fresh attempt row still emits: the
            # re-queue IS a transition worth replaying even though its
            # status starts at 'queued'.
            payload: dict[str, Any] = {}
            if error:
                payload["error"] = error.to_dict() if isinstance(error, NodeError) else error
            if exit_code is not None:
                payload["exit_code"] = exit_code
            kind = to if to in ("queued", "running", "waiting",
                                "completed", "failed", "cancelled",
                                "skipped") else "run_status"
            emit = to != cur or fresh

            sets, params = ["status=?"], [to]
            if to == "running":
                sets.append("started_at=datetime('now')")
            if to in NODE_TERMINAL:
                sets.append("ended_at=datetime('now')")
            if error is not None:
                sets.append("error=?")
                params.append(json.dumps(payload["error"]))
            if exit_code is not None:
                sets.append("exit_code=?")
                params.append(exit_code)
            if pid is not None:
                sets.append("pid=?")
                params.append(pid)

            def all_in_one(conn):
                nonlocal seq
                if fresh:
                    conn.execute(
                        """INSERT INTO node_runs
                           (id, run_id, node_id, scope_path, status,
                            queued_at, attempt)
                           VALUES (?, ?, ?, ?, 'queued',
                                   datetime('now'), ?)""",
                        (f"nr_{new_id()[:12]}", run_id, node_id,
                         scope_path, cur_attempt),
                    )
                if emit:
                    seq = self.events.next_seq_locked(run_id)
                    self.events.insert_locked(
                        conn, run_id, seq, kind, node_id, scope_path,
                        payload or None)
                # land on exactly ONE attempt row — an unscoped UPDATE
                # would rewrite every historical attempt for this node
                conn.execute(
                    f"""UPDATE node_runs SET {', '.join(sets)}
                        WHERE run_id=? AND node_id=? AND scope_path=?
                          AND attempt=?""",
                    (*params, run_id, node_id, scope_path,
                     attempt if attempt is not None else cur_attempt),
                )
            self.store.txn(all_in_one)
        if emit:
            self.events.emit(run_id, kind, node_id=node_id,
                             scope_path=scope_path,
                             payload=payload or None, seq=seq)

    def set_log_counters(
        self, run_id: str, node_id: str, *, lines: int, last_log: str,
        scope_path: str = "",
    ) -> None:
        self.store.write(
            """UPDATE node_runs SET log_lines=?, last_log=?
               WHERE run_id=? AND node_id=? AND scope_path=?
                 AND attempt = (SELECT MAX(attempt) FROM node_runs
                                WHERE run_id=? AND node_id=? AND scope_path=?)""",
            (lines, last_log, run_id, node_id, scope_path,
             run_id, node_id, scope_path),
        )

    # -- startup recovery -----------------------------------------------------

    def recover_interrupted(self) -> int:
        """Process restart: runs left live by the dead process flip to
        'interrupted' — their in-flight node rows cancel, their pending
        gate requests resolve as cancelled so a later resume/read sees
        a settled ledger, not a gate that waits forever for a dead
        dispatcher. Returns the number of runs marked."""
        marked = 0
        for r in self.store.read(
                "SELECT id FROM runs "
                "WHERE status IN ('queued','running','paused')"):
            try:
                self.transition_run(r["id"], "interrupted")
            except Exception:
                continue
            # every node row flipped to 'cancelled' gets its event in
            # the SAME commit — the event fold must agree with the row,
            # or reconnecting clients see ghost-running nodes
            emitted: list[tuple[int, dict]] = []
            with self.events.lock_for(r["id"]):
                pending = self.store.read(
                    """SELECT node_id, scope_path FROM node_runs
                       WHERE run_id=? AND status IN
                         ('queued','running','waiting')""",
                    (r["id"],))

                def settle(conn):
                    conn.execute(
                        """UPDATE node_runs
                           SET status='cancelled', ended_at=datetime('now')
                           WHERE run_id=? AND status IN
                             ('queued','running','waiting')""",
                        (r["id"],))
                    conn.execute(
                        """UPDATE gate_requests
                           SET status='cancelled', decision_by='system',
                               decided_at=datetime('now')
                           WHERE run_id=? AND status='pending'""",
                        (r["id"],))
                    # in-flight/never-started loop items would sit
                    # 'running'/'pending' forever on a dead run —
                    # 'skipped' matches the "aborted before start"
                    # convention and a resume rewrites them anyway
                    conn.execute(
                        """UPDATE loop_items
                           SET status='skipped', error='run interrupted',
                               updated_at=datetime('now')
                           WHERE run_id=? AND status IN
                             ('pending','running')""",
                        (r["id"],))
                    for nr in pending:
                        seq = self.events.next_seq_locked(r["id"])
                        self.events.insert_locked(
                            conn, r["id"], seq, "cancelled",
                            nr["node_id"], nr["scope_path"], None)
                        emitted.append((seq, dict(nr)))
                self.store.txn(settle)
            for seq, nr in emitted:
                self.events.emit(r["id"], "cancelled",
                                 node_id=nr["node_id"],
                                 scope_path=nr["scope_path"],
                                 payload=None, seq=seq)
            marked += 1
        return marked

    # -- aggregates the status bar reads ------------------------------------

    def run_aggregate(self, run_id: str) -> dict[str, Any]:
        """Status pill data: state, elapsed, per-status counts — one query
        away, never data (status API carries references, not values)."""
        run = self.get_run(run_id)
        if not run:
            raise KeyError(f"no run {run_id}")
        # only the LATEST attempt row counts — a retried node's history
        # rows must not double-count the aggregate or confuse the pill
        latest = """attempt = (SELECT MAX(attempt) FROM node_runs n2
                   WHERE n2.run_id = node_runs.run_id
                     AND n2.node_id = node_runs.node_id
                     AND n2.scope_path = node_runs.scope_path)"""
        rows = self.store.read(
            f"""SELECT status, COUNT(*) AS n FROM node_runs
                WHERE run_id=? AND scope_path='' AND {latest}
                GROUP BY status""",
            (run_id,),
        )
        counts = {r["status"]: r["n"] for r in rows}
        nodes = self.store.read(
            f"""SELECT node_id, status, started_at, ended_at, log_lines,
                      exit_code, attempt, error FROM node_runs
               WHERE run_id=? AND scope_path='' AND {latest}
               ORDER BY queued_at""",
            (run_id,),
        )
        nodes = [dict(r) for r in nodes]
        # scoped descendants' log volume, attributed to the root
        # orchestration node (scope seg before '/' or '[') — lets the
        # canvas auto-open a blueprint/loop console that has inner
        # stdout even though the card's own row wrote none
        scoped = self.store.read(
            """SELECT scope_path, SUM(log_lines) AS n FROM node_runs
               WHERE run_id=? AND scope_path != ''
               GROUP BY scope_path""",
            (run_id,),
        )
        child_logs: dict[str, int] = {}
        for r in scoped:
            root = r["scope_path"].split("/", 1)[0].split("[", 1)[0]
            child_logs[root] = child_logs.get(root, 0) + int(r["n"] or 0)
        for nd in nodes:
            nd["child_log_lines"] = child_logs.get(nd["node_id"], 0)
            if nd.get("error"):
                try:
                    nd["error"] = json.loads(nd["error"])
                except (TypeError, ValueError):
                    pass
        # scoped rows roll UP, not into `nodes` — a 10^4-item loop's
        # children would otherwise flood the aggregate payload and
        # double-count the pill. `counts`/`total_nodes` stay
        # root-scope-only (unchanged meaning); `scope_counts` gives
        # per-loop progress for the card ring.
        scope_counts: dict[str, dict[str, int]] = {}
        for r in self.store.read(
                f"""SELECT node_id, status, COUNT(*) AS n FROM node_runs
                    WHERE run_id=? AND scope_path<>''
                      AND {latest}
                    GROUP BY node_id, status""",
                (run_id,)):
            per = scope_counts.setdefault(r["node_id"], {})
            per[r["status"]] = r["n"]
            per["total"] = per.get("total", 0) + r["n"]
        elapsed = None
        if run.get("started_at"):
            # SQLite timestamps are UTC; keep it simple — compute at read
            row = self.store.read_one(
                "SELECT (julianday(COALESCE(?, datetime('now')))"
                "        - julianday(?)) * 86400 AS s",
                (run.get("ended_at"), run["started_at"]),
            )
            elapsed = round(float(row["s"]), 2) if row else None
        return {
            "run": run,
            "state": run["status"],
            "elapsed_s": elapsed,
            "counts": counts,
            "total_nodes": sum(counts.values()),
            "scope_counts": scope_counts,
            "nodes": nodes,
            "seq": self.events.latest_seq(run_id),
        }

    def node_runs_scoped(
        self, run_id: str, *, node_id: str | None = None,
        status: str | None = None, offset: int = 0, limit: int = 500,
    ) -> dict[str, Any]:
        """Paginated scoped rows — the loop-inspector's view. Latest
        attempt per (node, scope); ordered by scope then node."""
        latest = """attempt = (SELECT MAX(attempt) FROM node_runs n2
                   WHERE n2.run_id = node_runs.run_id
                     AND n2.node_id = node_runs.node_id
                     AND n2.scope_path = node_runs.scope_path)"""
        where = ["run_id=?", "scope_path<>''", latest]
        params: list[Any] = [run_id]
        if node_id:
            where.append("node_id=?")
            params.append(node_id)
        if status:
            where.append("status=?")
            params.append(status)
        sql_where = " AND ".join(where)
        total = self.store.read_one(
            f"SELECT COUNT(*) AS n FROM node_runs WHERE {sql_where}",
            tuple(params))["n"]
        rows = self.store.read(
            f"""SELECT node_id, scope_path, status, started_at, ended_at,
                      exit_code, attempt, error FROM node_runs
                WHERE {sql_where}
                ORDER BY scope_path, node_id
                LIMIT ? OFFSET ?""",
            tuple(params + [limit, offset]))
        out = [dict(r) for r in rows]
        for nd in out:
            if nd.get("error"):
                try:
                    nd["error"] = json.loads(nd["error"])
                except (TypeError, ValueError):
                    pass
        return {"total": total, "offset": offset, "limit": limit,
                "rows": out}

    # -- provenance: input lineage + per-node environment -------------------

    def record_node_input(
        self, run_id: str, node_id: str, *, scope_path: str = "",
        attempt: int = 1, port_id: str, source: str,
        artifact_id: str | None = None, src_run_id: str | None = None,
        value_hash: str | None = None,
    ) -> None:
        """One (run, node, scope, attempt, port) binding — the `input`
        provenance edge. Written by _resolve_inputs at dispatch."""
        self.store.write(
            """INSERT OR REPLACE INTO node_inputs
                 (run_id, node_id, scope_path, attempt, port_id, source,
                  artifact_id, src_run_id, value_hash)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (run_id, node_id, scope_path, attempt, port_id, source,
             artifact_id, src_run_id, value_hash))

    def node_inputs(
        self, run_id: str, node_id: str | None = None,
        scope_path: str | None = None,
    ) -> list[dict[str, Any]]:
        where, params = ["run_id=?"], [run_id]
        if node_id is not None:
            where.append("node_id=?"); params.append(node_id)
        if scope_path is not None:
            where.append("scope_path=?"); params.append(scope_path)
        rows = self.store.read(
            f"SELECT * FROM node_inputs WHERE {' AND '.join(where)}"
            " ORDER BY node_id, scope_path, port_id",
            tuple(params))
        return [dict(r) for r in rows]

    def record_node_env(
        self, run_id: str, node_id: str, *, scope_path: str = "",
        attempt: int = 1, deterministic: str = "unknown",
        seed: str | None = None, runtime: str | None = None,
        pack_digest: str | None = None, model_version: str | None = None,
        host: str | None = None,
    ) -> None:
        """Reproducibility facts captured once per attempt, before the
        node runs — what we knew, not what we hope."""
        self.store.write(
            """INSERT OR REPLACE INTO node_env
                 (run_id, node_id, scope_path, attempt, deterministic,
                  seed, runtime, pack_digest, model_version, host)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (run_id, node_id, scope_path, attempt, deterministic,
             seed, runtime, pack_digest, model_version, host))

    def node_env(
        self, run_id: str, node_id: str | None = None,
        scope_path: str | None = None,
    ) -> list[dict[str, Any]]:
        where, params = ["run_id=?"], [run_id]
        if node_id is not None:
            where.append("node_id=?"); params.append(node_id)
        if scope_path is not None:
            where.append("scope_path=?"); params.append(scope_path)
        rows = self.store.read(
            f"SELECT * FROM node_env WHERE {' AND '.join(where)}"
            " ORDER BY node_id, scope_path",
            tuple(params))
        return [dict(r) for r in rows]

    # -- campaigns: the experiment tree (EXPERIMENT_TREE §1) -------------------

    def campaign_create(
        self, campaign_id: str, runbook_path: str, root_run_id: str,
        *, objective: Any = None, budget: dict | None = None,
        created_by: str | None = None,
    ) -> None:
        self.store.write(
            """INSERT INTO campaigns (id, runbook_path, root_run_id,
                                    objective, budget, created_by)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (campaign_id, runbook_path, root_run_id,
             json.dumps(objective) if objective is not None else None,
             json.dumps(budget or {}), created_by))

    def get_campaign(self, campaign_id: str) -> dict[str, Any] | None:
        row = self.store.read_one(
            "SELECT * FROM campaigns WHERE id=?", (campaign_id,))
        if not row:
            return None
        d = dict(row)
        for col in ("objective", "budget", "spent", "plot_spec"):
            if d.get(col):
                try:
                    d[col] = json.loads(d[col])
                except (TypeError, ValueError):
                    pass
        return d

    def active_campaigns(self) -> list[dict[str, Any]]:
        rows = self.store.read(
            "SELECT id FROM campaigns WHERE status='active'")
        return [self.get_campaign(r["id"]) for r in rows]  # type: ignore[misc]

    def campaign_set_status(self, campaign_id: str, status: str) -> None:
        """Campaigns are one-shot: 'active' is the only non-terminal
        state. Same-status writes are idempotent no-ops."""
        cur = self.store.read_one(
            "SELECT status FROM campaigns WHERE id=?", (campaign_id,))
        if cur is None:
            raise KeyError(f"no campaign {campaign_id}")
        cur = cur["status"]
        if status == cur:
            return
        if status not in _CAMPAIGN_EDGES.get(cur, set()):
            raise TransitionError(
                f"campaign {cur} → {status} is not a legal transition")
        self.store.write(
            """UPDATE campaigns SET status=?,
                 ended_at=CASE WHEN ?<>'active' THEN datetime('now')
                               ELSE ended_at END
               WHERE id=?""",
            (status, status, campaign_id))

    def campaign_set_name(self, campaign_id: str,
                          name: str | None) -> None:
        """User label — NULL/empty means the sidebar shows the id."""
        self.store.write(
            "UPDATE campaigns SET name=? WHERE id=?",
            (name or None, campaign_id))

    def campaign_set_plot_spec(self, campaign_id: str,
                               spec: Any | None) -> None:
        """The AI-designed Plots dashboard — a JSON spec of data
        bindings ({plots:[{kind, target?, key?, metric?}]}), never
        computed values. NULL clears back to auto-derived plots."""
        self.store.write(
            "UPDATE campaigns SET plot_spec=? WHERE id=?",
            (json.dumps(spec) if spec is not None else None,
             campaign_id))

    def campaign_run_add(
        self, campaign_id: str, run_id: str, *,
        parent_run_id: str | None = None, depth: int = 0,
        iteration: int = 0, replicate: int = 0,
        from_node: str | None = None, delta: Any = None,
        dedup_key: str | None = None, decided_by: str | None = None,
        decision: Any = None, verdict: str = "pending",
    ) -> None:
        self.store.write(
            """INSERT INTO campaign_runs
                 (campaign_id, run_id, parent_run_id, depth, iteration,
                  replicate, from_node, delta, dedup_key, decided_by,
                  decision, verdict)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (campaign_id, run_id, parent_run_id, depth, iteration,
             replicate, from_node,
             json.dumps(delta) if delta is not None else None,
             dedup_key, decided_by,
             json.dumps(decision) if decision is not None else None,
             verdict))

    def campaign_run_for(self, run_id: str) -> dict[str, Any] | None:
        row = self.store.read_one(
            "SELECT * FROM campaign_runs WHERE run_id=?", (run_id,))
        return dict(row) if row else None

    def campaign_runs(self, campaign_id: str) -> list[dict[str, Any]]:
        rows = self.store.read(
            "SELECT * FROM campaign_runs WHERE campaign_id=?"
            " ORDER BY iteration, depth, run_id",
            (campaign_id,))
        out = []
        for r in rows:
            d = dict(r)
            for col in ("delta", "decision"):
                if d.get(col):
                    try:
                        d[col] = json.loads(d[col])
                    except (TypeError, ValueError):
                        pass
            out.append(d)
        return out

    def campaign_run_update(self, campaign_id: str, row_run_id: str,
                            **fields: Any) -> None:
        """Mutable columns only — verdict, run_id (spawn placeholder →
        real id), decision. delta/dedup_key stay write-once. A verdict
        change must be a legal edge — pending fans out, the rest are
        final ('kept' can't silently become 'crashed')."""
        allowed = {"verdict", "run_id", "decision"}
        sets, params = [], []
        for k, v in fields.items():
            if k not in allowed:
                raise ValueError(f"campaign_runs.{k} is write-once")
            sets.append(f"{k}=?")
            params.append(
                json.dumps(v) if k == "decision" and v is not None else v)
        if not sets:
            return
        if "verdict" in fields:
            cur = self.store.read_one(
                "SELECT verdict FROM campaign_runs "
                "WHERE campaign_id=? AND run_id=?",
                (campaign_id, row_run_id))
            if cur is not None:
                cur_v, to_v = cur["verdict"], fields["verdict"]
                if to_v != cur_v and \
                        to_v not in _VERDICT_EDGES.get(cur_v, set()):
                    raise TransitionError(
                        f"verdict {cur_v} → {to_v} is not a legal "
                        "transition")
        params += [campaign_id, row_run_id]
        self.store.write(
            f"UPDATE campaign_runs SET {', '.join(sets)}"
            " WHERE campaign_id=? AND run_id=?", tuple(params))

    def campaign_dedup_count(self, campaign_id: str,
                             dedup_key: str) -> int:
        row = self.store.read_one(
            "SELECT COUNT(*) AS n FROM campaign_runs"
            " WHERE campaign_id=? AND dedup_key=?",
            (campaign_id, dedup_key))
        return int(row["n"]) if row else 0

    def campaign_children_of(self, campaign_id: str,
                             parent_run_id: str) -> list[dict[str, Any]]:
        rows = self.store.read(
            "SELECT * FROM campaign_runs WHERE campaign_id=? AND parent_run_id=?",
            (campaign_id, parent_run_id))
        return [dict(r) for r in rows]

    def campaign_reserve(
        self, campaign_id: str, increments: dict[str, int],
        dedup_key: str, replicate: int, pending_run_id: str,
        child: dict[str, Any],
    ) -> str | None:
        """Atomic budget check + spend + child-row insert — ONE
        transaction so the controller can't overspend and the dedup
        index can't be raced (returns the failing ceiling name, or
        None on success). The child row lands with a placeholder
        run_id so a crash before the real cast still blocks dedup."""
        err: list[str | None] = [None]

        def txn(conn):
            row = conn.execute(
                "SELECT status, budget, spent, created_at FROM campaigns"
                " WHERE id=?", (campaign_id,)).fetchone()
            if not row or row["status"] != "active":
                err[0] = "inactive"
                return
            budget = json.loads(row["budget"] or "{}")
            spent = json.loads(row["spent"] or "{}")
            spent.setdefault("iterations", 0)
            spent.setdefault("runs", 0)
            spent.setdefault("llm_calls", 0)
            spent.setdefault("consecutive_crashes", 0)
            # children-per-parent is checked by the caller; total
            # seconds measures wall-clock age since created_at, not a
            # counter (per-call increments would overcount)
            checks = (
                ("max_iterations", spent["iterations"]
                 + increments.get("iterations", 0)),
                ("max_runs", spent["runs"] + increments.get("runs", 0)),
                ("max_llm_calls", spent["llm_calls"]
                 + increments.get("llm_calls", 0)),
                ("max_total_seconds",
                 int((conn.execute(
                     "SELECT (julianday('now') - julianday(?)) * 86400",
                     (row["created_at"],)).fetchone()[0] or 0))),
            )
            for ceiling, value in checks:
                cap = budget.get(ceiling)
                if cap is not None and int(value) > int(cap):
                    err[0] = ceiling
                    return
            for k, inc in increments.items():
                spent[k] = int(spent.get(k, 0)) + int(inc)
            conn.execute("UPDATE campaigns SET spent=? WHERE id=?",
                         (json.dumps(spent), campaign_id))
            conn.execute(
                """INSERT INTO campaign_runs
                     (campaign_id, run_id, parent_run_id, depth,
                      iteration, replicate, from_node, delta, dedup_key,
                      decided_by, decision, verdict)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')""",
                (campaign_id, pending_run_id, child.get("parent_run_id"),
                 child.get("depth", 0), child.get("iteration", 0),
                 replicate, child.get("from_node"),
                 json.dumps(child.get("delta"))
                 if child.get("delta") is not None else None,
                 dedup_key, child.get("decided_by"),
                 json.dumps(child.get("decision"))
                 if child.get("decision") is not None else None))
        self.store.txn(txn)
        return err[0]

    # -- scored metrics (PROVENANCE_GRAPH §2) ------------------------------

    def run_metric_add(self, run_id: str, node_id: str, *,
                       scope_path: str = "", name: str, value: float,
                       higher_is_better: bool = True,
                       weight: float = 1.0, predicted: bool = False,
                       model_version: str | None = None) -> None:
        """One score-envelope row per (run,node,scope,name). REPLACE —
        a retried node legitimately re-emits the same key; the latest
        attempt owns it."""
        self.store.write(
            """INSERT OR REPLACE INTO run_metrics
                 (run_id, node_id, scope_path, name, value,
                  higher_is_better, weight, predicted, model_version)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (run_id, node_id, scope_path, name, float(value),
             1 if higher_is_better else 0, float(weight),
             1 if predicted else 0, model_version))

    def run_metrics(self, run_id: str, node_id: str | None = None,
                    name: str | None = None) -> list[dict[str, Any]]:
        sql = ("SELECT * FROM run_metrics WHERE run_id=?"
               + (" AND node_id=?" if node_id else "")
               + (" AND name=?" if name else ""))
        params: tuple = (run_id,) + (
            (node_id,) if node_id else ()) + ((name,) if name else ())
        return [dict(r) for r in self.store.read(sql, params)]

    def metric_trace(self, campaign_id: str, name: str
                     ) -> list[dict[str, Any]]:
        """EXPERIMENT_TREE §8 `metric_trace` — a metric's value per
        campaign run, in tree order."""
        return [dict(r) for r in self.store.read(
            """SELECT cr.iteration, cr.depth, cr.run_id,
                      cr.parent_run_id, rm.node_id, rm.value
               FROM campaign_runs cr
               JOIN run_metrics rm ON rm.run_id = cr.run_id
                                  AND rm.name = ?
               WHERE cr.campaign_id=? AND cr.tombstone=0
               ORDER BY cr.iteration, cr.depth""",
            (name, campaign_id))]

    # -- durable run state (activations, nbk init flags) --------------------

    def get_state(self, run_id: str, key: str) -> Any:
        row = self.store.read_one(
            "SELECT value FROM run_state WHERE run_id=? AND key=?",
            (run_id, key))
        if not row or row["value"] is None:
            return None
        try:
            return json.loads(row["value"])
        except (TypeError, ValueError):
            return row["value"]

    def state_keys(self, run_id: str, prefix: str) -> list[tuple[str, Any]]:
        """All run_state entries under a key prefix, JSON-decoded —
        the controller's `rerun_request:*` scan."""
        rows = self.store.read(
            "SELECT key, value FROM run_state WHERE run_id=? AND key LIKE ?",
            (run_id, prefix + "%"))
        out = []
        for r in rows:
            try:
                out.append((r["key"], json.loads(r["value"])))
            except (TypeError, ValueError):
                out.append((r["key"], r["value"]))
        return out

    def campaign_spend(self, campaign_id: str, **kv: int) -> None:
        """Merge counters into campaigns.spent (absolute values for
        consecutive_crashes resets, deltas otherwise)."""
        camp = self.get_campaign(campaign_id)
        if not camp:
            return
        spent = dict(camp.get("spent") or {})
        for k, v in kv.items():
            if k == "consecutive_crashes":
                spent[k] = int(v)
            else:
                spent[k] = int(spent.get(k, 0)) + int(v)
        self.store.write("UPDATE campaigns SET spent=? WHERE id=?",
                         (json.dumps(spent), campaign_id))

    def set_state(self, run_id: str, key: str, value: Any) -> None:
        self.store.write(
            """INSERT INTO run_state (run_id, key, value)
               VALUES (?, ?, ?)
               ON CONFLICT(run_id, key) DO UPDATE SET
                 value=excluded.value, updated_at=datetime('now')""",
            (run_id, key, json.dumps(value)))

    # -- loop item progress ---------------------------------------------------

    def loop_item_set(
        self, run_id: str, loop_node: str, idx: int,
        *, scope_path: str = "", status: str,
        error: str | None = None, refs: Any = None,
    ) -> None:
        self.store.write(
            """INSERT INTO loop_items
                 (run_id, loop_node, idx, scope_path, status, error,
                  artifact_refs)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(run_id, loop_node, idx) DO UPDATE SET
                 status=excluded.status,
                 scope_path=CASE WHEN excluded.scope_path <> ''
                   THEN excluded.scope_path
                   ELSE loop_items.scope_path END,
                 error=excluded.error, artifact_refs=excluded.artifact_refs,
                 updated_at=datetime('now')""",
            (run_id, loop_node, idx, scope_path, status, error,
             json.dumps(refs) if refs is not None else None))

    def loop_items(self, run_id: str, loop_node: str) -> list[dict[str, Any]]:
        rows = self.store.read(
            """SELECT * FROM loop_items
               WHERE run_id=? AND loop_node=? ORDER BY idx""",
            (run_id, loop_node))
        out = []
        for r in rows:
            d = dict(r)
            for k in ("error", "artifact_refs"):
                if d.get(k):
                    try:
                        d[k] = json.loads(d[k])
                    except (TypeError, ValueError):
                        pass
            out.append(d)
        return out

    # -- gate requests ----------------------------------------------------------

    def gate_create(
        self, run_id: str, node_id: str, *,
        scope_path: str = "", message: str = "",
        approvers: list[str] | None = None,
        expires_at: str | None = None,
    ) -> dict[str, Any]:
        from ...core.security import new_id
        gid = f"gate_{new_id()[:16]}"
        self.store.write(
            """INSERT INTO gate_requests
                 (id, run_id, node_id, scope_path, message, approvers,
                  expires_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (gid, run_id, node_id, scope_path, message,
             json.dumps(approvers or []), expires_at))
        return self.gate_get(gid)  # type: ignore[return-value]

    def gate_get(self, gate_id: str) -> dict[str, Any] | None:
        row = self.store.read_one(
            "SELECT * FROM gate_requests WHERE id=?", (gate_id,))
        if not row:
            return None
        d = dict(row)
        try:
            d["approvers"] = json.loads(d.get("approvers") or "[]")
        except (TypeError, ValueError):
            d["approvers"] = []
        return d

    def gate_resolve(
        self, gate_id: str, *, decision: str, by: str,
        comment: str = "",
    ) -> dict[str, Any] | None:
        """First decision wins — returns the row on success, None when
        the gate isn't pending anymore (idempotent resolve)."""
        if decision not in GATE_DECISIONS:
            raise ValueError(
                f"gate decision must be one of {sorted(GATE_DECISIONS)}, "
                f"got {decision!r}")
        cur = self.store.write(
            """UPDATE gate_requests
               SET status=?, decision_by=?, comment=?,
                   decided_at=datetime('now')
               WHERE id=? AND status='pending'""",
            (decision, by, comment, gate_id))
        row = self.gate_get(gate_id)
        if row and row["status"] == decision and row.get("decided_at"):
            return row
        return None

    def gates_for_run(self, run_id: str,
                      status: str | None = None) -> list[dict[str, Any]]:
        sql = "SELECT * FROM gate_requests WHERE run_id=?"
        params: tuple = (run_id,)
        if status:
            sql += " AND status=?"
            params = (run_id, status)
        return [self.gate_get(r["id"]) for r in
                self.store.read(sql, params)]  # type: ignore[misc]

    def pending_gates(self) -> list[dict[str, Any]]:
        return [self.gate_get(r["id"]) for r in
                self.store.read(
                    "SELECT * FROM gate_requests WHERE status='pending'")
                ]  # type: ignore[misc]

    def delete_run(self, run_id: str) -> bool:
        """Every row for a run, gone — children first so this works
        whether or not the connection has FK cascade on. Returns False
        when the run didn't exist."""
        def drop(conn) -> bool:
            cur = conn.execute("DELETE FROM runs WHERE id=?", (run_id,))
            if cur.rowcount == 0:
                return False
            conn.execute("DELETE FROM node_runs WHERE run_id=?", (run_id,))
            conn.execute("DELETE FROM run_events WHERE run_id=?", (run_id,))
            conn.execute("DELETE FROM artifacts WHERE run_id=?", (run_id,))
            for tbl in ("loop_items", "gate_requests", "node_inputs",
                        "node_env", "run_state", "run_metrics"):
                conn.execute(f"DELETE FROM {tbl} WHERE run_id=?", (run_id,))
            return True
        ok = bool(self.store.txn(drop))
        if ok:
            self.events.free(run_id)
        return ok

    def delete_campaign(self, campaign_id: str) -> bool:
        """The campaign row, its run links and the scored metrics of the
        runs it owned. The runs themselves are removed by the service
        (they own on-disk dirs)."""
        def drop(conn) -> bool:
            ids = [r[0] for r in conn.execute(
                "SELECT run_id FROM campaign_runs WHERE campaign_id=?",
                (campaign_id,))]
            for rid in ids:
                conn.execute("DELETE FROM run_metrics WHERE run_id=?", (rid,))
            conn.execute("DELETE FROM campaign_runs WHERE campaign_id=?",
                         (campaign_id,))
            return conn.execute("DELETE FROM campaigns WHERE id=?",
                                (campaign_id,)).rowcount > 0
        return bool(self.store.txn(drop))

    def find_resumable(
        self, runbook_path: str, plan_hash: str, *,
        cone_sigs: dict[str, str] | None = None,
    ) -> dict | None:
        """Latest prior run whose artifacts are reusable. An exact
        plan_hash match always qualifies; for a single-node cast,
        `cone_sigs` (the target's upstream cone → node_sig) also
        qualifies any run where every cone member is identical —
        editing a downstream node must not invalidate upstream
        outputs. A run whose cone changed never matches: reusing its
        artifacts would silently feed stale data."""
        rows = self.store.read(
            """SELECT id, plan_hash, node_sigs FROM runs
               WHERE runbook_path=?
               AND status IN ('completed','failed','cancelled')
               ORDER BY created_at DESC LIMIT 50""",
            (runbook_path,),
        )
        for row in rows:
            if row["plan_hash"] == plan_hash:
                return dict(row)
            if not cone_sigs or not row["node_sigs"]:
                continue
            try:
                have = json.loads(row["node_sigs"])
            except Exception:
                continue
            if all(have.get(nid) == sig
                   for nid, sig in cone_sigs.items()):
                return dict(row)
        return None


def monotonic_ms() -> int:
    return int(time.monotonic() * 1000)
