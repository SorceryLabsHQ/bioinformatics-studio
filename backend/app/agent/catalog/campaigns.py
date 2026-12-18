# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=campaigns — optimization campaigns: the provenance graph.

A campaign is a tree of runs on one runbook — the root run, then
router- or user-spawned children, each carrying the delta (parameter
overrides) that created it plus a verdict (kept/discarded/crashed/
pending) and metrics. This is what the Experiments panel draws and
what an optimize-mode router reads to decide its next proposal.

Read-only on purpose — campaigns are produced by casting runbooks and
by router rerun verdicts, not by direct mutation.
"""

from __future__ import annotations

from typing import Any

from . import CatalogError


def _orch(ctx: Any):
    if ctx.orch is None:
        raise CatalogError(
            "unavailable", "orchestrator unavailable in this context")
    return ctx.orch


def _tree(ctx: Any, campaign_id: str) -> dict[str, Any]:
    try:
        return _orch(ctx).campaign_tree(campaign_id)
    except CatalogError:
        raise
    except Exception as e:
        raise KeyError(f"campaign not found: {campaign_id}") from e


def _overrides(row: dict[str, Any]) -> dict[str, Any]:
    return {c["target"]: c.get("to")
            for c in ((row.get("delta") or {}).get("changes") or [])
            if isinstance(c, dict) and c.get("target")}


def list(ctx: Any) -> list[dict[str, Any]]:
    """Every campaign newest-first — id, name, status, run_count,
    best objective metric, runbook_path. Orient here first."""
    out = []
    for c in _orch(ctx).list_campaigns():
        out.append({
            "id": c.get("id"),
            "name": c.get("name"),
            "status": c.get("status"),
            "run_count": c.get("run_count"),
            "objective": c.get("objective"),
            "best": c.get("best"),
            "best_metric": c.get("best_metric"),
            "runbook_path": c.get("runbook_path"),
            "created_at": c.get("created_at"),
        })
    return out


def get(ctx: Any, campaign_id: str = "") -> dict[str, Any]:
    """One campaign's header — status, objective, budget spent/limits,
    runbook, and the best score reached."""
    t = _tree(ctx, campaign_id)
    camp = t["campaign"]
    rows = [r for r in t["runs"]
            if not str(r["run_id"]).startswith("pending_")]
    obj = camp.get("objective") or {}
    met, goal = obj.get("metric"), str(obj.get("goal") or "max")
    best = None
    for r in rows:
        v = (r.get("metrics") or {}).get(met)
        if v is None:
            continue
        if best is None or (v < best if goal == "min" else v > best):
            best = v
    return {
        "id": camp.get("id"),
        "name": camp.get("name"),
        "status": camp.get("status"),
        "runbook_path": camp.get("runbook_path"),
        "objective": obj or None,
        "budget": camp.get("budget"),
        "spent": camp.get("spent"),
        "run_count": len(rows),
        "best": best,
        "metric_trace": t.get("trace") or [],
        "created_at": camp.get("created_at"),
    }


def tree(ctx: Any, campaign_id: str = "") -> list[dict[str, Any]]:
    """Every node in the provenance graph — one row per run: parent
    linkage, the delta (overrides) that spawned it, who decided it
    (router:<id> | user:branch | controller), verdict, metrics."""
    t = _tree(ctx, campaign_id)
    out = []
    for r in t["runs"]:
        out.append({
            "run_id": r["run_id"],
            "parent_run_id": r.get("parent_run_id"),
            "depth": r.get("depth"),
            "iteration": r.get("iteration"),
            "status": r.get("status"),
            "verdict": r.get("verdict"),
            "decided_by": r.get("decided_by"),
            "from_node": r.get("from_node"),
            "overrides": _overrides(r),
            "metrics": r.get("metrics") or {},
        })
    return out


def history(ctx: Any, campaign_id: str = "") -> list[dict[str, Any]]:
    """The overrides→score ledger — what an optimize router itself
    reads before proposing. One row per scored trial: which
    parameters were tried and what the objective metric returned."""
    t = _tree(ctx, campaign_id)
    met = (t["campaign"].get("objective") or {}).get("metric")
    out = []
    for r in t["runs"]:
        rid = str(r["run_id"])
        if rid.startswith("pending_"):
            continue
        score = (r.get("metrics") or {}).get(met) if met else None
        out.append({
            "overrides": _overrides(r),
            "score": score,
            "verdict": r.get("verdict"),
            "iteration": r.get("iteration"),
            "run_id": rid,
        })
    return out


OPS = {
    "list": list,
    "get": get,
    "tree": tree,
    "history": history,
}
