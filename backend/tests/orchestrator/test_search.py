# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Step 7 — `score` dtype → run_metrics, and `strategy: "search"`
(grid/random/evolutionary over declared tunables, decided from the
campaign tree itself; ROUTER_AND_OPTIMIZER §5–6)."""

import random
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.orchestrator.service import OrchestratorService  # noqa: E402
from app.orchestrator.flags import OrchestratorFlags      # noqa: E402
from app.orchestrator.search import POLICIES              # noqa: E402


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


def scorer_node(nid, code, in_, out_dtype="score"):
    return script_node(
        nid, code, in_=in_,
        out=[{"id": "out", "dtype": out_dtype}])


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


SCORE_ENV = ("@node\ndef f(v):\n"
             "    return {'out': {'name': 'fitness', 'value': float(v),"
             "            'higher_is_better': True, 'weight': 1.0,"
             "            'predicted': False, 'model_version': 't1'}}\n")


def optdoc_search(**router_params):
    """a → prep(k tunable) → scorer(score) → router(search) → done."""
    params = {"strategy": "search", "mode": "optimize",
              "tunables": [{"target": "prep.k", "values": [1, 2]}],
              "objective": {"metric": "fitness", "goal": "max"},
              "seed": 7}
    params.update(router_params)
    return doc([
        data_node("a", 7),
        script_node("prep",
                    "@node\ndef f(v, k):\n"
                    "    return {'out': v + k}\n",
                    in_=[{"id": "v", "dtype": "int", "required": True},
                         {"id": "k", "dtype": "int"}],
                    tunables=[{"port": "k", "type": "int",
                               "min": 0, "max": 100}],
                    params={"code":
                            "@node\ndef f(v, k):\n"
                            "    return {'out': v + k}\n",
                            "k": 0}),
        scorer_node("scorer", SCORE_ENV,
                    [{"id": "v", "dtype": "int", "required": True}]),
        router_node("r", ["done"], **params),
        sink("sink_done"),
    ], [
        {"id": "e1", "from": "a.value", "to": "prep.v"},
        {"id": "e2", "from": "prep.out", "to": "scorer.v"},
        {"id": "e3", "from": "scorer.out", "to": "r.input"},
        {"id": "e4", "from": "r.done", "to": "sink_done.v"},
    ])


def _svc(store, tmp_path, **kw):
    return OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(max_parallel_nodes=4, log_flush_ms=0),
        **kw)


def wait_terminal(svc, run_id, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        agg = svc.status(run_id)
        if agg["state"] in ("completed", "failed", "cancelled"):
            return agg
        time.sleep(0.05)
    raise TimeoutError(f"run {run_id} never terminated")


def wait_campaign(svc, status, timeout=20.0):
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


# ── score dtype → run_metrics ───────────────────────────────────────────

def test_score_envelope_writes_run_metric(store, tmp_path):
    s = _svc(store, tmp_path)
    try:
        d = doc([data_node("a", 42),
                 scorer_node("sc", SCORE_ENV,
                             [{"id": "v", "dtype": "int",
                               "required": True}])],
                [{"id": "e1", "from": "a.value", "to": "sc.v"}])
        run = s.cast_doc(d, "m1.runbook")
        wait_terminal(s, run["id"])
        ms = s.rt.run_metrics(run["id"])
        assert len(ms) == 1
        m = ms[0]
        assert (m["node_id"], m["name"]) == ("sc", "fitness")
        assert m["value"] == 42.0
        assert m["higher_is_better"] == 1
        assert m["predicted"] == 0
        assert m["model_version"] == "t1"
    finally:
        s.shutdown()


def test_score_missing_envelope_warns_no_row(store, tmp_path):
    s = _svc(store, tmp_path)
    try:
        d = doc([data_node("a", 5),
                 scorer_node("sc", "@node\ndef f(v):\n"
                                   "    return {'out': 99}\n",
                             [{"id": "v", "dtype": "int",
                               "required": True}])],
                [{"id": "e1", "from": "a.value", "to": "sc.v"}])
        run = s.cast_doc(d, "m2.runbook")
        wait_terminal(s, run["id"])
        assert s.rt.run_metrics(run["id"]) == []
        logs = [e["payload"]["text"] for e in
                s.rt.events.replay(run["id"])
                if e["kind"] == "log"]
        assert any("score" in t and "envelope" in t for t in logs)
    finally:
        s.shutdown()


def test_score_missing_predicted_warns_but_records(store, tmp_path):
    s = _svc(store, tmp_path)
    try:
        d = doc([data_node("a", 5),
                 scorer_node("sc", "@node\ndef f(v):\n"
                                   "    return {'out': {'name': 'x',"
                                   "                     'value': 1.5}}\n",
                             [{"id": "v", "dtype": "int",
                               "required": True}])],
                [{"id": "e1", "from": "a.value", "to": "sc.v"}])
        run = s.cast_doc(d, "m3.runbook")
        wait_terminal(s, run["id"])
        ms = s.rt.run_metrics(run["id"])
        assert len(ms) == 1 and ms[0]["predicted"] == 0
        logs = [e["payload"]["text"] for e in
                s.rt.events.replay(run["id"])
                if e["kind"] == "log"]
        assert any("predicted" in t for t in logs)
    finally:
        s.shutdown()


# ── search strategy ────────────────────────────────────────────────────

def test_grid_search_walks_space_and_converges(store, tmp_path):
    s = _svc(store, tmp_path)
    try:
        run = s.cast_doc(optdoc_search(), "s1.runbook")
        wait_terminal(s, run["id"])
        camp = wait_campaign(s, "converged")
        rows = [r for r in s.rt.campaign_runs(camp["id"])
                if not str(r["run_id"]).startswith("pending_")]
        # root + one child per grid point ([1, 2]) then exhausted
        assert len(rows) == 3
        kids = [r for r in rows if r["run_id"] != run["id"]]
        got = sorted(c["to"] for r in kids
                     for c in r["delta"]["changes"])
        assert got == [1, 2]
        assert all(r["decided_by"] == "router:r" for r in kids)
        # the exhaust verdict routes 'done' — the last child's sink ran
        last = max(rows, key=lambda r: r["iteration"])
        ns = {x["node_id"]: x for x in s.status(last["run_id"])["nodes"]}
        assert ns["sink_done"]["status"] == "completed"
        # metrics recorded for every campaign run
        trace = s.rt.metric_trace(camp["id"], "fitness")
        assert len(trace) == 3
        assert all(t["value"] is not None for t in trace)
    finally:
        s.shutdown()


def test_search_seed_is_deterministic(store, tmp_path):
    """Same tunables + history + seed → same proposal, every time."""
    tun = [{"target": "n.x", "min": 0, "max": 100, "step": 5}]
    hist = [{"overrides": {}, "score": 1.0},
            {"overrides": {"n.x": 40}, "score": 2.0}]
    obj = {"metric": "m", "goal": "max"}
    for name, fn in POLICIES.items():
        a = fn(tun, hist, obj, random.Random("7:2"))
        b = fn(tun, hist, obj, random.Random("7:2"))
        assert a == b, name


def test_evolutionary_prefers_best(store, tmp_path):
    tun = [{"target": "n.x", "min": 0.0, "max": 10.0}]
    hist = [{"overrides": {"n.x": 2.0}, "score": 1.0},
            {"overrides": {"n.x": 8.0}, "score": 9.0}]
    cand = POLICIES["evolutionary"](
        tun, hist, {"metric": "m", "goal": "max"},
        random.Random("0:2"))
    assert cand is not None and abs(cand["n.x"] - 8.0) < 5.0


def test_grid_exhausts(store, tmp_path):
    tun = [{"target": "n.x", "values": [1, 2]}]
    hist = [{"overrides": {"n.x": 1}, "score": None},
            {"overrides": {"n.x": 2}, "score": None}]
    assert POLICIES["grid"](tun, hist, {}, random.Random(0)) is None


def test_search_without_campaign_fails(store, tmp_path):
    s = _svc(store, tmp_path)
    try:
        d = optdoc_search()
        d["nodes"][3]["params"]["mode"] = "route"    # no campaign born
        run = s.cast_doc(d, "s2.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "failed"
        ns = {x["node_id"]: x for x in agg["nodes"]}
        assert ns["r"]["status"] == "failed"
    finally:
        s.shutdown()


def test_objective_target_converges_early(store, tmp_path):
    """objective.target reached → converged even with a rerun
    pending — the controller's goal post beats the router's ask."""
    calls = {"n": 0}

    def decide(req):                            # llm router, not search
        calls["n"] += 1
        return {"action": "rerun",
                "rerun": {"from": "prep",
                          "overrides": {"prep.k": 1}, "reason": "more"}}

    s = _svc(store, tmp_path, decide_fn=decide)
    try:
        d = optdoc_search(strategy="llm", model="test-model")
        d["nodes"][3]["params"]["objective"] = {
            "metric": "fitness", "goal": "max", "target": 5}
        run = s.cast_doc(d, "s3.runbook")
        wait_terminal(s, run["id"])
        camp = wait_campaign(s, "converged")
        assert len(s.rt.campaign_runs(camp["id"])) == 1  # no spawn
        logs = [e["payload"]["text"] for e in
                s.rt.events.replay(run["id"])
                if e["kind"] == "log"]
        assert any("objective reached" in t for t in logs)
    finally:
        s.shutdown()


def test_discarded_when_objective_metric_missing(store, tmp_path):
    def decide(req):
        return {"action": "route", "route": "done"}

    s = _svc(store, tmp_path, decide_fn=decide)
    try:
        d = optdoc_search(strategy="llm", model="m")
        # scorer emits on 'any', so no run_metrics row is written even
        # though the objective names a metric
        d["nodes"][2]["out"] = [{"id": "out", "dtype": "any"}]
        run = s.cast_doc(d, "s4.runbook")
        wait_terminal(s, run["id"])
        camp = wait_campaign(s, "converged")
        rows = s.rt.campaign_runs(camp["id"])
        assert rows[0]["verdict"] == "discarded"
    finally:
        s.shutdown()


def test_score_dtype_compat(store, tmp_path):
    """score ↔ dict is a legal edge (the envelope IS a typed dict)."""
    from app.orchestrator.infer import dtypes_compatible
    assert dtypes_compatible("score", "dict")
    assert dtypes_compatible("dict", "score")
    assert not dtypes_compatible("score", "int")
