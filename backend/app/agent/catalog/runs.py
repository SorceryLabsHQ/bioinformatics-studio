# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=runs — orchestrator run history and live state.

Backed by the per-user OrchestratorService. Read-only on purpose:
mutations (cast/stop) go through runbook_op where they're classed and
gated properly; this db answers 'what happened/what's happening'.
"""

from __future__ import annotations

from typing import Any

from . import CatalogError


def _orch(ctx: Any):
    if ctx.orch is None:
        raise CatalogError(
            "unavailable", "orchestrator unavailable in this context")
    return ctx.orch


def _run(ctx: Any, run_id: str) -> dict[str, Any]:
    try:
        return _orch(ctx).status(run_id)
    except CatalogError:
        raise
    except Exception as e:
        raise KeyError(f"run not found: {run_id}") from e


def _brief(st: dict[str, Any]) -> dict[str, Any]:
    run = st.get("run") or {}
    return {
        "id": run.get("id"),
        "state": st.get("state"),
        "runbook_path": run.get("runbook_path"),
        "started_at": run.get("started_at"),
        "ended_at": run.get("ended_at"),
        "elapsed_s": st.get("elapsed_s"),
        "counts": st.get("counts"),
        "total_nodes": st.get("total_nodes"),
    }


def active(ctx: Any) -> list[dict[str, Any]]:
    orch = _orch(ctx)
    return [
        _brief(orch.status(r["id"]))
        for r in orch.runs_for("")
        if orch.orch.is_live(r["id"])
    ]


def get(ctx: Any, run_id: str = "") -> dict[str, Any]:
    return _run(ctx, run_id)


def status(ctx: Any, run_id: str = "") -> dict[str, Any]:
    return _brief(_run(ctx, run_id))


def node_status(ctx: Any, run_id: str = "", node_id: str = "") -> dict[str, Any]:
    st = _run(ctx, run_id)
    for n in st.get("nodes") or []:
        if n.get("node_id") == node_id:
            return n
    raise KeyError(f"node {node_id} not in run {run_id}")


def events_after(ctx: Any, run_id: str = "", after_seq: int = 0,
                 limit: int = 200) -> list[dict[str, Any]]:
    return _orch(ctx).events(
        run_id, after_seq=int(after_seq), limit=min(int(limit), 2000))


def artifacts(ctx: Any, run_id: str = "",
              node_id: str | None = None) -> list[dict[str, Any]]:
    st = _run(ctx, run_id)
    out = []
    for n in st.get("nodes") or []:
        if node_id and n.get("node_id") != node_id:
            continue
        arts = _orch(ctx).node_outputs(run_id, n["node_id"])
        for a in arts.get("outputs") or []:
            out.append({"node_id": n["node_id"], **a})
    return out


def list(ctx: Any, runbook: str | None = None,
         limit: int = 50) -> list[dict[str, Any]]:
    rows = _orch(ctx).runs_for(runbook or "")
    return rows[: max(1, min(limit, 500))]


OPS = {
    "active": active,
    "get": get,
    "status": status,
    "node_status": node_status,
    "events_after": events_after,
    "artifacts": artifacts,
    "list": list,
}
