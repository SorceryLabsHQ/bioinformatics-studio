# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=campaigns — the agent's window onto the provenance graph.

Campaigns live in the orchestrator service, not the catalog store —
the ops are thin reshapes over list_campaigns/campaign_tree so the
model sees 'overrides → score' rather than raw db rows."""

from __future__ import annotations

import pytest

from app.agent.catalog import CatalogError, dispatch, help_for, op_class


CAMP = {
    "id": "camp_x",
    "name": "the example branch",
    "status": "converged",
    "runbook_path": "/w/exp.runbook",
    "objective": {"metric": "loss", "goal": "min", "target": 0.05},
    "budget": {"max_runs": 60},
    "spent": {"runs": 3, "iterations": 2},
    "run_count": 3,
    "best": 0.001,
    "best_metric": "loss",
    "created_at": "2026-01-01 00:00:00",
}

TREE = {
    "campaign": CAMP,
    "runs": [
        {"run_id": "run_root", "parent_run_id": None, "depth": 0,
         "iteration": 0, "status": "completed", "verdict": "kept",
         "decided_by": "controller", "from_node": None, "delta": None,
         "metrics": {"loss": 0.64}},
        {"run_id": "run_c1", "parent_run_id": "run_root", "depth": 1,
         "iteration": 1, "status": "completed", "verdict": "kept",
         "decided_by": "router:n_r", "from_node": "n_params",
         "delta": {"kind": "params",
                   "changes": [{"target": "n_params.value",
                                "to": {"lr": 0.01}}]},
         "metrics": {"loss": 0.001}},
        {"run_id": "pending_abc", "parent_run_id": "run_c1", "depth": 2,
         "iteration": 2, "status": "pending", "verdict": "pending",
         "decided_by": "router:n_r", "from_node": "n_params",
         "delta": {"kind": "params",
                   "changes": [{"target": "n_params.value",
                                "to": {"lr": 0.05}}]},
         "metrics": {}},
    ],
    "trace": [{"iteration": 0, "best": 0.64},
              {"iteration": 1, "best": 0.001}],
}


class _Orch:
    def list_campaigns(self):
        return [CAMP]

    def campaign_tree(self, campaign_id):
        if campaign_id != "camp_x":
            raise KeyError(campaign_id)
        return TREE


@pytest.fixture()
def orch_ctx(ctx):
    ctx.orch = _Orch()
    return ctx


def test_list_summarises_each_campaign(orch_ctx):
    r = dispatch(orch_ctx, "campaigns", "list")
    rows = r["result"]
    assert len(rows) == 1
    row = rows[0]
    assert row["id"] == "camp_x"
    assert row["name"] == "the example branch"
    assert row["status"] == "converged"
    assert row["best"] == 0.001
    assert row["runbook_path"] == "/w/exp.runbook"


def test_tree_unflattens_deltas_into_overrides(orch_ctx):
    rows = dispatch(orch_ctx, "campaigns", "tree",
                    {"campaign_id": "camp_x"})["result"]
    assert len(rows) == 3
    c1 = next(r for r in rows if r["run_id"] == "run_c1")
    assert c1["overrides"] == {"n_params.value": {"lr": 0.01}}
    assert c1["decided_by"] == "router:n_r"
    assert c1["parent_run_id"] == "run_root"
    assert c1["metrics"] == {"loss": 0.001}


def test_history_is_the_trial_ledger(orch_ctx):
    rows = dispatch(orch_ctx, "campaigns", "history",
                    {"campaign_id": "camp_x"})["result"]
    # the pending_ reservation is invisible — it hasn't run yet
    assert [r["run_id"] for r in rows] == ["run_root", "run_c1"]
    assert rows[1]["overrides"] == {"n_params.value": {"lr": 0.01}}
    assert rows[1]["score"] == 0.001


def test_get_reports_best_and_trace(orch_ctx):
    g = dispatch(orch_ctx, "campaigns", "get",
                 {"campaign_id": "camp_x"})["result"]
    assert g["best"] == 0.001          # min over loss
    assert g["run_count"] == 2         # pending_ rows excluded
    assert g["metric_trace"][1]["best"] == 0.001
    assert g["spent"]["runs"] == 3


def test_unknown_campaign_is_a_clean_error(orch_ctx):
    with pytest.raises(KeyError):
        dispatch(orch_ctx, "campaigns", "tree", {"campaign_id": "nope"})


def test_orchless_context_degrades_not_crashes(ctx):
    # conftest ctx has orch=None — an op must surface 'unavailable',
    # not an AttributeError
    with pytest.raises(CatalogError) as ei:
        dispatch(ctx, "campaigns", "list")
    assert ei.value.code == "unavailable"


def test_registered_readonly_and_helpable():
    assert op_class("campaigns", "list") == "read"
    assert op_class("campaigns", "tree") == "read"
    assert op_class("campaigns", "nonexistent") == "unknown"
    h = help_for("campaigns")
    names = {o["op"] for o in h["operations"]}
    assert names == {"list", "get", "tree", "history"}
    assert "guide" in h          # db_help/campaigns.md was found
