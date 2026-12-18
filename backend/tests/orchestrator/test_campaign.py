# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Campaign controller — the Proto-loop closer: rerun_request →
validated, budgeted, deduplicated child run (EXPERIMENT_TREE §1–6)."""

import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.orchestrator.service import OrchestratorService  # noqa: E402
from app.orchestrator.flags import OrchestratorFlags      # noqa: E402
from app.orchestrator.runtime.store import RuntimeStore   # noqa: E402


def doc(nodes, edges, fmt="sorcery-runbook"):
    return {"format": fmt, "format_version": 2, "name": "t",
            "nodes": nodes, "edges": edges}


def data_node(nid, val=1, ref="sys:data:int"):
    return {"id": nid, "kind": "tool", "ref": ref,
            "params": {"value": val},
            "in": [], "out": [{"id": "value", "dtype": "int"}],
            "ui": {"x": 0, "y": 0}}


def script_node(nid, code, in_=None, out=None, **kw):
    n = {"id": nid, "kind": "script", "ref": "sys:script:python",
         "params": {"code": code},
         "in": in_ or [],
         "out": out or [{"id": "out", "dtype": "any"}],
         "ui": {"x": 0, "y": 0}}
    n.update(kw)
    return n


def router_node(nid, routes, **params):
    p = {"routes": [r if isinstance(r, dict) else {"name": r}
                    for r in routes]}
    p.update(params)
    outs = ([{"id": r["name"], "dtype": "any"} for r in p["routes"]]
            + [{"id": "decision", "dtype": "dict"}])
    return {"id": nid, "kind": "tool", "ref": "sys:agent:router",
            "params": p,
            "in": [{"id": "input", "dtype": "any", "required": True}],
            "out": outs,
            "ui": {"x": 0, "y": 0}}


def sink(nid):
    return {"id": nid, "kind": "script", "ref": "sys:script:python",
            "params": {"code": "@node\ndef f(v):\n"
                               "    return {'out': v}\n"},
            "in": [{"id": "v", "dtype": "any", "required": True}],
            "out": [{"id": "out", "dtype": "any"}],
            "ui": {"x": 0, "y": 0}}


def optdoc(budget=None):
    """a → prep(k tunable) → score → router(optimize) → done."""
    r = router_node("r", ["done"], strategy="llm", mode="optimize",
                    model="test-model")
    if budget:
        r["params"]["budget"] = budget
    return doc([
        data_node("a", 7),
        script_node("prep",
                    "@node\ndef f(v, k):\n"
                    "    return {'out': v + k}\n",
                    in_=[{"id": "v", "dtype": "int", "required": True},
                         {"id": "k", "dtype": "int"}],
                    tunables=[{"port": "k", "type": "int",
                               "min": -10000, "max": 10000}],
                    **{"params": {"code":
                                  "@node\ndef f(v, k):\n"
                                  "    return {'out': v + k}\n",
                                  "k": 1}}),
        script_node("score",
                    "@node\ndef f(v):\n"
                    "    return {'out': v * 10}\n",
                    in_=[{"id": "v", "dtype": "int", "required": True}]),
        r,
        sink("sink_done"),
    ], [
        {"id": "e1", "from": "a.value", "to": "prep.v"},
        {"id": "e2", "from": "prep.out", "to": "score.v"},
        {"id": "e3", "from": "score.out", "to": "r.input"},
        {"id": "e4", "from": "r.done", "to": "sink_done.v"},
    ])


def _svc(store, tmp_path, decide_fn):
    return OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(max_parallel_nodes=4, log_flush_ms=0),
        decide_fn=decide_fn)


def wait_terminal(svc, run_id, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        agg = svc.status(run_id)
        if agg["state"] in ("completed", "failed", "cancelled"):
            return agg
        time.sleep(0.05)
    raise TimeoutError(f"run {run_id} never terminated")


def nodes_of(svc, run_id):
    return {r["node_id"]: r for r in svc.status(run_id)["nodes"]}


def wait_campaign(svc, status, timeout=15.0):
    """Poll until the (single) campaign in this db reaches `status`."""
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        rows = svc.rt.store.read("SELECT id FROM campaigns")
        if rows:
            last = svc.rt.get_campaign(rows[0]["id"])
            if last["status"] == status:
                return last
        time.sleep(0.05)
    raise AssertionError(f"campaign never reached {status!r}: {last}")


def test_campaign_born_on_optimize_cast(store, tmp_path):
    s = _svc(store, tmp_path,
             lambda req: {"action": "route", "route": "done"})
    try:
        run = s.cast_doc(optdoc(), "c1.runbook")
        wait_terminal(s, run["id"])
        camp = wait_campaign(s, "converged")
        assert camp["root_run_id"] == run["id"]
        assert camp["runbook_path"] == "c1.runbook"
        assert camp["budget"]["max_iterations"] == 40       # defaults
        rows = s.rt.campaign_runs(camp["id"])
        assert len(rows) == 1 and rows[0]["run_id"] == run["id"]
        assert rows[0]["depth"] == 0
    finally:
        s.shutdown()


def test_no_campaign_without_optimize_router(store, tmp_path):
    s = _svc(store, tmp_path,
             lambda req: {"action": "route", "route": "done"})
    try:
        d = optdoc()
        d["nodes"][3]["params"]["mode"] = "route"           # not optimize
        run = s.cast_doc(d, "c2.runbook")
        wait_terminal(s, run["id"])
        time.sleep(0.3)                                    # let hook settle
        assert s.rt.store.read("SELECT * FROM campaigns") == []
    finally:
        s.shutdown()


def test_rerun_spawns_child_run(store, tmp_path):
    calls = {"n": 0}

    def decide(req):
        calls["n"] += 1
        if calls["n"] == 1:
            return {"action": "rerun",
                    "rerun": {"from": "prep",
                              "overrides": {"prep.k": 5},
                              "reason": "score too low"},
                    "notes": "try harder"}
        return {"action": "route", "route": "done"}

    s = _svc(store, tmp_path, decide)
    try:
        run = s.cast_doc(optdoc(), "c3.runbook")
        wait_terminal(s, run["id"])
        camp = wait_campaign(s, "converged")
        rows = s.rt.campaign_runs(camp["id"])
        assert len(rows) == 2
        child_row = next(r for r in rows if r["run_id"] != run["id"])
        assert child_row["parent_run_id"] == run["id"]
        assert child_row["depth"] == 1
        assert child_row["from_node"] == "prep"
        assert child_row["decided_by"] == "router:r"
        assert child_row["delta"]["changes"] == [
            {"target": "prep.k", "to": 5}]
        assert child_row["delta"]["reason"] == "score too low"
        assert child_row["decision"]["verdict"]["notes"] == "try harder"
        assert child_row["dedup_key"]

        # the child run: downstream cone of prep only; pin + resume
        child = s.rt.get_run(child_row["run_id"])
        assert child["trigger_detail"] == "from:prep"
        ns = nodes_of(s, child["id"])
        assert set(ns) == {"prep", "score", "r", "sink_done"}
        assert "a" not in ns
        ins = {i["port_id"]: i
               for i in s.rt.node_inputs(child["id"], "prep")}
        assert ins["k"]["source"] == "pin"
        assert ins["v"]["source"] == "resume"
        assert ins["v"]["src_run_id"] == run["id"]
        assert calls["n"] == 2
    finally:
        s.shutdown()


def test_budget_exhausted_seals_campaign(store, tmp_path):
    def decide(req):
        return {"action": "rerun",
                "rerun": {"from": "prep",
                          "overrides": {"prep.k": 9}, "reason": "x"}}

    s = _svc(store, tmp_path, decide)
    try:
        run = s.cast_doc(optdoc({"max_iterations": 0}), "c4.runbook")
        wait_terminal(s, run["id"])
        camp = wait_campaign(s, "budget_exhausted")
        assert len(s.rt.campaign_runs(camp["id"])) == 1    # never spawned
    finally:
        s.shutdown()


def test_invalid_rerun_fails_at_router_gate(store, tmp_path):
    """An override for a port that doesn't exist is rejected by the
    router's own verdict gate (check_tunable_overrides) — the run
    fails and the campaign follows it down."""
    def decide(req):
        return {"action": "rerun",
                "rerun": {"from": "prep",
                          "overrides": {"prep.ghost": 1},
                          "reason": "x"}}

    s = _svc(store, tmp_path, decide)
    try:
        run = s.cast_doc(optdoc(), "c5.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "failed"
        wait_campaign(s, "failed")
        err = s.rt.store.read_one(
            "SELECT error FROM node_runs WHERE run_id=? AND node_id='r'",
            (run["id"],))
        assert err and "in-port" in str(err["error"])
    finally:
        s.shutdown()


def test_controller_validate_guard(store, tmp_path):
    """The controller's _validate is the second wall — a rerun_request
    that somehow reached run_state still gets checked (recovery-time
    plans may differ from what the router saw)."""
    s = _svc(store, tmp_path,
             lambda req: {"action": "route", "route": "done"})
    try:
        plan = s.compile_doc(optdoc(), "g.runbook")
        v = s.campaigns._validate
        assert v(plan, "r", {"from": "prep",
                             "overrides": {"prep.k": 5}}) is None
        assert "ancestor" in (v(plan, "r", {"from": "sink_done",
                                            "overrides": {}}) or "")
        assert "in-port" in (v(plan, "r", {"from": "prep",
                                           "overrides":
                                           {"prep.ghost": 1}}) or "")
        assert "WIRED" in (v(plan, "r", {"from": "prep",
                                         "overrides":
                                         {"prep.v": 1}}) or "")
        assert "max" in (v(plan, "r", {"from": "prep",
                                       "overrides":
                                       {"prep.k": 99999}}) or "")
    finally:
        s.shutdown()


def test_wired_override_rejected(store, tmp_path):
    def decide(req):
        return {"action": "rerun",
                "rerun": {"from": "prep",
                          "overrides": {"prep.v": 99},   # wired input
                          "reason": "x"}}

    s = _svc(store, tmp_path, decide)
    try:
        run = s.cast_doc(optdoc(), "c6.runbook")
        wait_terminal(s, run["id"])
        wait_campaign(s, "failed")
    finally:
        s.shutdown()


def test_deterministic_dedup_converges(store, tmp_path):
    calls = {"n": 0}

    def decide(req):
        calls["n"] += 1
        return {"action": "rerun",
                "rerun": {"from": "prep",
                          "overrides": {"prep.k": 5}, "reason": "same"}}

    s = _svc(store, tmp_path, decide)
    try:
        d = optdoc()
        # declare the whole upstream cone deterministic so the exact
        # key is blocked on sight rather than counting as a replicate
        for n in d["nodes"][:3]:
            n["params"]["deterministic"] = "yes"
        run = s.cast_doc(d, "c7.runbook")
        wait_terminal(s, run["id"])
        camp = wait_campaign(s, "converged")
        rows = s.rt.campaign_runs(camp["id"])
        assert len(rows) == 2                              # exactly one child
        assert calls["n"] == 2                             # no third spawn
    finally:
        s.shutdown()


def test_replicate_budget(store, tmp_path):
    calls = {"n": 0}

    def decide(req):
        calls["n"] += 1
        return {"action": "rerun",
                "rerun": {"from": "prep",
                          "overrides": {"prep.k": 5}, "reason": "x"}}

    s = _svc(store, tmp_path, decide)
    try:
        # non-deterministic cone + replicates=2 → two same-key
        # children allowed, then converged
        run = s.cast_doc(optdoc({"replicates": 2}), "c8.runbook")
        wait_terminal(s, run["id"])
        camp = wait_campaign(s, "converged")
        rows = [r for r in s.rt.campaign_runs(camp["id"])
                if not str(r["run_id"]).startswith("pending_")
                and r["run_id"] != run["id"]]
        assert len(rows) == 2
        assert {r["replicate"] for r in rows} == {0, 1}
    finally:
        s.shutdown()


def test_crashed_child_marks_crashed(store, tmp_path):
    calls = {"n": 0}

    def decide(req):
        calls["n"] += 1
        if calls["n"] == 1:
            return {"action": "rerun",
                    "rerun": {"from": "prep",
                              "overrides": {"prep.k": -999},
                              "reason": "oops"}}
        return {"action": "route", "route": "done"}

    s = _svc(store, tmp_path, decide)
    try:
        d = optdoc()
        d["nodes"][1]["params"]["code"] = (
            "@node\ndef f(v, k):\n"
            "    if k < 0:\n"
            "        raise RuntimeError('boom')\n"
            "    return {'out': v + k}\n")
        run = s.cast_doc(d, "c9.runbook")
        wait_terminal(s, run["id"])
        camp = wait_campaign(s, "failed")
        rows = s.rt.campaign_runs(camp["id"])
        child = next(r for r in rows if r["run_id"] != run["id"])
        assert child["verdict"] == "crashed"
    finally:
        s.shutdown()


def test_reserve_atomicity(store):
    """Budget check + spend + insert inside one transaction — a second
    reserve over the ceiling fails and rolls back cleanly."""
    rt = RuntimeStore(store)
    rt.campaign_create("camp_x", "rb", "root", budget={"max_runs": 1})
    e1 = rt.campaign_reserve("camp_x", {"runs": 1}, "k1", 0, "p1", {})
    e2 = rt.campaign_reserve("camp_x", {"runs": 1}, "k2", 0, "p2", {})
    assert e1 is None and e2 == "max_runs"
    assert rt.get_campaign("camp_x")["spent"]["runs"] == 1
    assert len(rt.campaign_runs("camp_x")) == 1            # loser inserted 0


def test_rejection_lands_on_the_leaf_row(store, tmp_path):
    """A rejected rerun_request was only a run-level log line — the
    router stayed green and the campaign went 'failed' with no visible
    why. The leaf's campaign_runs row now records decision.rejected =
    the validation error, so the Experiments detail can say exactly
    what killed the line. (The router gate normally catches bad
    requests first — this forces the second wall, which is the one
    that fires on plan drift / recovery-time plans.)"""
    def decide(req):
        return {"action": "rerun",
                "rerun": {"from": "prep",
                          "overrides": {"prep.k": 5},
                          "reason": "x"}}

    s = _svc(store, tmp_path, decide)
    try:
        s.campaigns._validate = (
            lambda *a, **k: "forced: controller wall")
        run = s.cast_doc(optdoc(), "rej.runbook")
        wait_terminal(s, run["id"])
        wait_campaign(s, "failed")
        crow = s.rt.campaign_run_for(run["id"])
        # the leaf's own verdict is NOT overwritten — 'rejected' is
        # the proposal's fate, not the run's
        assert crow["verdict"] != "rejected"
        dec = crow.get("decision")
        if isinstance(dec, str):
            dec = json.loads(dec)
        assert dec["rejected"] == "forced: controller wall"
        assert dec["rerun"]["overrides"] == {"prep.k": 5}
    finally:
        s.shutdown()
