# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Run service — the workflow-run registry (tier-1 orchestrator ground).

A run = ONE isolated execution instance of a flow/runbook file. The same
source can run N times concurrently — each gets a fresh id + workdir +
event stream, so instances never share mutable state (cross-contamination
is a data-model impossibility, not a runtime hope).

State model:
    queued → running → done | failed | cancelled
                  ↑ started_at      ended_at — duration is derivable

Every status transition + event lands in run_events so the UI can replay
the log; `who triggered` (user_id + triggered_by) and `how long`
(started_at→ended_at) are queryable for the admin surface.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

from ..core.bus import EventBus
from ..core.security import new_id
from .store import HubStore

log = logging.getLogger(__name__)

TERMINAL = ("done", "failed", "cancelled")


class RunError(Exception):
    def __init__(self, detail: str, status_code: int = 400) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code


class RunService:
    def __init__(self, hub: HubStore, bus: EventBus | None = None) -> None:
        self.store = hub
        self.bus = bus

    # -- lifecycle ---------------------------------------------------------------

    def create(
        self,
        user_id: str,
        title: str,
        source: str,
        *,
        os_username: str | None = None,
        triggered_by: str = "user",
        workdir: str | None = None,
        meta: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        run_id = f"run_{new_id()[:8]}"
        self.store.write(
            """INSERT INTO runs (id, user_id, title, source, status, workdir,
                                 os_username, triggered_by, meta)
               VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)""",
            (run_id, user_id, title, source, workdir, os_username,
             triggered_by, json.dumps(meta or {})),
        )
        self.event(run_id, "info", f"▸ queued — {source} · cast by {user_id}")
        return self.get(run_id)  # type: ignore[return-value]

    def set_workdir(self, run_id: str, workdir: str) -> None:
        """Bind the isolated run dir once the id (and hence the path) is
        known — the workdir IS the isolation boundary between instances
        of the same flow."""
        Path(workdir).mkdir(parents=True, exist_ok=True)
        self.store.write("UPDATE runs SET workdir=? WHERE id=?", (workdir, run_id))

    def start(self, run_id: str) -> dict[str, Any]:
        run = self._must(run_id)
        if run["status"] != "queued":
            raise RunError(f"run is {run['status']}, cannot start", 409)
        # the queued guard is IN the UPDATE — a concurrent finish()
        # between check and write can't be overwritten back to running
        def go(c):
            return c.execute(
                "UPDATE runs SET status='running', "
                "started_at=datetime('now') WHERE id=? AND status='queued'",
                (run_id,)).rowcount
        if not self.store.txn(go):
            raise RunError(f"run is {self._must(run_id)['status']}, cannot start", 409)
        self.event(run_id, "info", f"▸ started — workdir {run['workdir']}")
        return self.get(run_id)  # type: ignore[return-value]

    def finish(self, run_id: str, status: str = "done") -> dict[str, Any]:
        if status not in TERMINAL:
            raise RunError(f"terminal status must be one of {TERMINAL}")
        run = self._must(run_id)
        if run["status"] in TERMINAL:
            raise RunError(f"run already {run['status']}", 409)
        # first terminal wins — the NOT-IN guard lives in the UPDATE
        def go(c):
            return c.execute(
                """UPDATE runs SET status=?, ended_at=datetime('now')
                   WHERE id=? AND status NOT IN ('done','failed','cancelled')""",
                (status, run_id)).rowcount
        if not self.store.txn(go):
            raise RunError(f"run already {self._must(run_id)['status']}", 409)
        self.event(run_id, "ok" if status == "done" else "err",
                   f"✓ run {status}" if status == "done" else f"✗ run {status}")
        return self.get(run_id)  # type: ignore[return-value]

    # -- events / log -------------------------------------------------------------

    def event(self, run_id: str, level: str, text: str) -> dict[str, Any]:
        # read-back must be the row WE inserted — a second writer between
        # insert and select used to hand us (and the bus) their event

        def ins(conn):
            cur = conn.execute(
                "INSERT INTO run_events (run_id, level, text) VALUES (?, ?, ?)",
                (run_id, level, text),
            )
            return dict(conn.execute(
                "SELECT * FROM run_events WHERE id=?",
                (cur.lastrowid,)).fetchone())

        ev = self.store.txn(ins)
        if self.bus:
            run = self.store.read_one("SELECT user_id FROM runs WHERE id=?", (run_id,))
            self.bus.publish("run.event", dict(ev), owner=run["user_id"] if run else None)
        return dict(ev)

    def events(self, run_id: str) -> list[dict[str, Any]]:
        self._must(run_id)
        return [
            dict(r)
            for r in self.store.read(
                "SELECT * FROM run_events WHERE run_id=? ORDER BY id", (run_id,)
            )
        ]

    # -- reads ---------------------------------------------------------------------

    def get(self, run_id: str) -> dict[str, Any] | None:
        row = self.store.read_one(
            """SELECT r.*, u.app_username FROM runs r
               JOIN os_users u ON u.id = r.user_id WHERE r.id = ?""",
            (run_id,),
        )
        if not row:
            return None
        d = dict(row)
        d["meta"] = json.loads(d.get("meta") or "{}")
        return d

    def list(self, user_id: str | None = None) -> list[dict[str, Any]]:
        where = "WHERE r.user_id = ?" if user_id else ""
        params = (user_id,) if user_id else ()
        rows = self.store.read(
            f"""SELECT r.*, u.app_username FROM runs r
                JOIN os_users u ON u.id = r.user_id {where}
                ORDER BY r.created_at DESC""",
            params,
        )
        out = []
        for r in rows:
            d = dict(r)
            d["meta"] = json.loads(d.get("meta") or "{}")
            out.append(d)
        return out

    def owned(self, run_id: str, user_id: str, is_admin: bool) -> dict[str, Any]:
        run = self.get(run_id)
        if not run:
            raise RunError("run not found", 404)
        if run["user_id"] != user_id and not is_admin:
            raise RunError("run not found", 404)  # no existence oracle
        return run

    def _must(self, run_id: str) -> dict[str, Any]:
        run = self.get(run_id)
        if not run:
            raise RunError("run not found", 404)
        return run
