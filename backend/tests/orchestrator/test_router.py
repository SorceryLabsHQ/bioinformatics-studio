# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Router executor — verdict → activation → dead edges.

Rule strategy (no model), llm strategy via injected decide_fn,
verdict validation, activation persistence, passthrough, and the
rerun gate. Real subprocess nodes run around it — the router itself
executes inline like the gate.
"""

import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.orchestrator.service import OrchestratorService  # noqa: E402
from app.orchestrator.flags import OrchestratorFlags      # noqa: E402


def doc(nodes, edges, fmt="sorcery-runbook"):
    return {"format": fmt, "format_version": 2, "name": "t",
            "nodes": nodes, "edges": edges}


def data_node(nid, val=1, ref="sys:data:int"):
    return {"id": nid, "kind": "tool", "ref": ref,
            "params": {"value": val},
            "in": [], "out": [{"id": "value", "dtype": "int"}],
            "ui": {"x": 0, "y": 0}}


def router_node(nid, routes, **params):
    """routes: list of names (or dicts). Out ports declared the way
    the compiler now derives them — a doc MAY omit them and still get
    ports, but declaring keeps the edge validation honest."""
    p = {"routes": [r if isinstance(r, dict) else {"name": r}
                    for r in routes]}
    p.update(params)
    outs = ([{"id": _pid(r["name"]), "dtype": "any"} for r in p["routes"]]
            + [{"id": "decision", "dtype": "dict"}])
    return {"id": nid, "kind": "tool", "ref": "sys:agent:router",
            "params": p,
            "in": [{"id": "input", "dtype": "any", "required": True}],
            "out": outs,
            "ui": {"x": 0, "y": 0}}


def _pid(name):
    import re
    return re.sub(r"[^A-Za-z0-9_]", "_", str(name)).strip("_")


def sink(nid):
    """Script that returns its input — a terminal node we can check
    completed vs skipped."""
    return {"id": nid, "kind": "script", "ref": "sys:script:python",
            "params": {"code": "@node\ndef f(v):\n"
                               "    return {'out': v}\n"},
            "in": [{"id": "v", "dtype": "any", "required": True}],
            "out": [{"id": "out", "dtype": "any"}],
            "ui": {"x": 0, "y": 0}}


@pytest.fixture()
def svc(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(max_parallel_nodes=4, log_flush_ms=0))
    yield s
    s.shutdown()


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


def decision_artifact(svc, run_id, node_id="r"):
    arts = svc.artifacts.for_node(run_id, node_id)
    dec = [a for a in arts if a["port_id"] == "decision"]
    assert dec, f"no decision artifact on {node_id}"
    return json.loads(Path(dec[0]["path"]).read_text())


# ── rule strategy ────────────────────────────────────────────────────────

def test_rule_routes_to_matching_branch(svc):
    """Score 0.9 → 'good' route runs, 'bad' skipped (dead edge)."""
    d = doc([
        data_node("score", 0.9),
        router_node("r", [
            {"name": "good",
             "rules": [{"path": "value", "op": "gt", "value": 0.5}]},
            {"name": "bad", "default": True},
        ], strategy="rule"),
        sink("sink_good"), sink("sink_bad"),
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
        {"id": "e2", "from": "r.good", "to": "sink_good.v"},
        {"id": "e3", "from": "r.bad", "to": "sink_bad.v"},
    ])
    run = svc.cast_doc(d, "rt1.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    ns = nodes_of(svc, run["id"])
    assert ns["sink_good"]["status"] == "completed"
    assert ns["sink_bad"]["status"] == "skipped"
    dec = decision_artifact(svc, run["id"])
    assert dec["verdict"]["action"] == "route"
    assert dec["verdict"]["route"] == "good"
    # durable activation — survives process restarts for resume/replay
    acts = svc.rt.store.read(
        "SELECT value FROM run_state WHERE run_id=? AND key=?",
        (run["id"], "activation:r:"))
    assert acts and json.loads(acts[0]["value"]) == "good"


def test_rule_fallback_when_no_rules_match(svc):
    d = doc([
        data_node("score", 0.1),
        router_node("r", [
            {"name": "good",
             "rules": [{"path": "value", "op": "gt", "value": 0.5}]},
            {"name": "bad", "default": True},
        ], strategy="rule"),
        sink("sink_good"), sink("sink_bad"),
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
        {"id": "e2", "from": "r.good", "to": "sink_good.v"},
        {"id": "e3", "from": "r.bad", "to": "sink_bad.v"},
    ])
    run = svc.cast_doc(d, "rt2.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    ns = nodes_of(svc, run["id"])
    assert ns["sink_bad"]["status"] == "completed"
    assert ns["sink_good"]["status"] == "skipped"


def test_rule_no_match_no_fallback_fails(svc):
    """No matching route and no fallback → the node fails, never
    guesses."""
    d = doc([
        data_node("score", 0.1),
        router_node("r", [
            {"name": "good",
             "rules": [{"path": "value", "op": "gt", "value": 0.5}]},
        ], strategy="rule"),
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
    ])
    run = svc.cast_doc(d, "rt3.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "failed"
    assert nodes_of(svc, run["id"])["r"]["status"] == "failed"


def test_rule_unreadable_rule_skips_route_not_picks_it(svc):
    """A rule pointing at a field that doesn't exist must not pass —
    that route is skipped, the fallback wins."""
    d = doc([
        data_node("score", 0.9),
        router_node("r", [
            {"name": "strict",
             "rules": [{"path": "value.nonexistent.deep",
                        "op": "gt", "value": 0.5}]},
            {"name": "fallback", "default": True},
        ], strategy="rule"),
        sink("sink_fb"),
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
        {"id": "e2", "from": "r.fallback", "to": "sink_fb.v"},
    ])
    run = svc.cast_doc(d, "rt4.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    assert nodes_of(svc, run["id"])["sink_fb"]["status"] == "completed"


def test_rule_explicit_node_source(svc):
    """Rules may read a named node, not just the wired input."""
    d = doc([
        data_node("a", 3), data_node("b", 8),
        router_node("r", [
            {"name": "bigger",
             "rules": [{"node": "b", "path": "value",
                        "op": "gt", "value": 5}]},
            {"name": "smaller", "default": True},
        ], strategy="rule"),
        sink("sink_big"),
    ], [
        {"id": "e1", "from": "a.value", "to": "r.input"},
        {"id": "e2", "from": "r.bigger", "to": "sink_big.v"},
    ])
    run = svc.cast_doc(d, "rt5.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    assert nodes_of(svc, run["id"])["sink_big"]["status"] == "completed"


# ── llm strategy (fake decide_fn) ─────────────────────────────────────────

def test_llm_strategy_calls_injected_decide_fn(store, tmp_path):
    seen = {}

    def fake_decide(req):
        seen["model"] = req["model"]
        seen["prompt"] = req["prompt"]
        return {"action": "route", "route": "good",
                "confidence": 0.9, "notes": "looks fine"}

    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(max_parallel_nodes=4, log_flush_ms=0),
        decide_fn=fake_decide)
    try:
        d = doc([
            data_node("score", 0.9),
            router_node("r", ["good", "bad"],
                        strategy="llm", model="test-model",
                        prompt="route good when score high"),
            sink("sink_good"), sink("sink_bad"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
            {"id": "e2", "from": "r.good", "to": "sink_good.v"},
            {"id": "e3", "from": "r.bad", "to": "sink_bad.v"},
        ])
        run = s.cast_doc(d, "llm1.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "completed"
        ns = nodes_of(s, run["id"])
        assert ns["sink_good"]["status"] == "completed"
        assert ns["sink_bad"]["status"] == "skipped"
        # the prompt carries the contract the model judges against
        assert seen["model"] == "test-model"
        spec = json.loads(seen["prompt"])
        assert spec["input"] == 0.9
        assert {r["name"] for r in spec["routes"]} == {"good", "bad"}
        assert "route" in spec["allowed_actions"]
    finally:
        s.shutdown()


def test_llm_stop_kills_all_branches(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=lambda req: {"action": "stop",
                               "notes": "converged"})
    try:
        d = doc([
            data_node("score", 0.9),
            router_node("r", ["good", "bad"], strategy="llm"),
            sink("sink_good"), sink("sink_bad"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
            {"id": "e2", "from": "r.good", "to": "sink_good.v"},
            {"id": "e3", "from": "r.bad", "to": "sink_bad.v"},
        ])
        run = s.cast_doc(d, "llm2.runbook")
        agg = wait_terminal(s, run["id"])
        # run completes — 'stop' is a verdict, not a failure
        assert agg["state"] == "completed"
        ns = nodes_of(s, run["id"])
        assert ns["sink_good"]["status"] == "skipped"
        assert ns["sink_bad"]["status"] == "skipped"
    finally:
        s.shutdown()


def test_llm_malformed_verdict_fails_closed(store, tmp_path):
    """A non-JSON / wrong-shaped reply fails the node — never picks."""
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=lambda req: "I think route good")
    try:
        d = doc([
            data_node("score", 0.9),
            router_node("r", ["good", "bad"], strategy="llm"),
            sink("sink_good"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
            {"id": "e2", "from": "r.good", "to": "sink_good.v"},
        ])
        run = s.cast_doc(d, "llm3.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "failed"
        assert nodes_of(s, run["id"])["r"]["status"] == "failed"
    finally:
        s.shutdown()


def test_llm_unknown_route_fails_closed(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=lambda req: {"action": "route",
                               "route": "imaginary"})
    try:
        d = doc([
            data_node("score", 0.9),
            router_node("r", ["good", "bad"], strategy="llm"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "llm4.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "failed"
    finally:
        s.shutdown()


def test_llm_no_decide_fn_fails_clear(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path, flags=OrchestratorFlags(log_flush_ms=0))
    try:
        d = doc([
            data_node("score", 0.9),
            router_node("r", ["good"], strategy="llm"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "llm5.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "failed"
        r = nodes_of(s, run["id"])["r"]
        assert r["status"] == "failed"
        assert "decision service" in (
            (r.get("error") or {}).get("headline") or "")
    finally:
        s.shutdown()


# ── rerun verdict ─────────────────────────────────────────────────────────

def test_rerun_requires_optimize_mode(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=lambda req: {
            "action": "rerun",
            "rerun": {"from": "score",
                      "overrides": {"score.value": 2}, "reason": "t"},
        })
    try:
        d = doc([
            data_node("score", 1),
            router_node("r", ["ok"], strategy="llm", mode="route"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "rr1.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "failed"
        assert "optimize" in (
            (nodes_of(s, run["id"])["r"].get("error") or {})
            .get("headline") or "")
    finally:
        s.shutdown()


def test_rerun_records_request_in_optimize(store, tmp_path):
    """mode=optimize + valid ancestor → rerun_request lands in
    run_state for the (future) controller; activation kills the rest."""
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=lambda req: {
            "action": "rerun",
            "rerun": {"from": "score",
                      "overrides": {"score.k": 2},
                      "reason": "score too low"},
        })
    try:
        d = doc([
            # a script with a tunable in-port — only declared-tunable
            # ports may be overridden (ROUTER_AND_OPTIMIZER §4)
            {"id": "score", "kind": "script", "ref": "sys:script:python",
             "params": {"code": "@node\ndef f(v, k):\n"
                                "    return {'out': v * k}\n",
                        "k": 1},
             "in": [{"id": "v", "dtype": "int", "required": True},
                    {"id": "k", "dtype": "int"}],
             "tunables": [{"port": "k", "type": "int",
                           "min": 0, "max": 10}],
             "out": [{"id": "out", "dtype": "int"}],
             "ui": {"x": 0, "y": 0}},
            data_node("a", 1),
            router_node("r", ["ok"], strategy="llm", mode="optimize"),
            sink("sink_ok"),
        ], [
            {"id": "e0", "from": "a.value", "to": "score.v"},
            {"id": "e1", "from": "score.out", "to": "r.input"},
            {"id": "e2", "from": "r.ok", "to": "sink_ok.v"},
        ])
        run = s.cast_doc(d, "rr2.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "completed"
        ns = nodes_of(s, run["id"])
        # 'rerun' chosen → all route branches dead
        assert ns["sink_ok"]["status"] == "skipped"
        req = s.rt.store.read(
            "SELECT value FROM run_state WHERE run_id=? AND key=?",
            (run["id"], "rerun_request:r:"))
        assert req, "no durable rerun_request"
        reqv = json.loads(req[0]["value"])
        assert reqv["from"] == "score"
        assert reqv["overrides"]["score.k"] == 2
        # and the verdict itself is durable too
        dec = decision_artifact(s, run["id"])
        assert dec["verdict"]["action"] == "rerun"
    finally:
        s.shutdown()


def test_rerun_from_non_ancestor_fails(store, tmp_path):
    """'from' must be upstream of the router — a child run must be
    able to re-evaluate it."""
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=lambda req: {
            "action": "rerun",
            "rerun": {"from": "other",
                      "overrides": {}, "reason": "x"},
        })
    try:
        d = doc([
            data_node("score", 1),
            data_node("other", 2),
            router_node("r", ["ok"], strategy="llm", mode="optimize"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "rr3.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "failed"
        assert "ancestor" in (
            (nodes_of(s, run["id"])["r"].get("error") or {})
            .get("headline") or "")
    finally:
        s.shutdown()


# ── compiler-derived ports ────────────────────────────────────────────────

def test_compiler_derives_route_ports(svc):
    """A doc that omits out-ports still gets one port per route +
    decision — the backend is authoritative for router sockets."""
    d = doc([
        data_node("score", 1),
        {"id": "r", "kind": "tool", "ref": "sys:agent:router",
         "params": {"strategy": "rule",
                    "routes": [{"name": "re-dock", "default": True},
                               {"name": "accept"}]},
         "in": [{"id": "input", "dtype": "any", "required": True}],
         "out": [], "ui": {"x": 0, "y": 0}},
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
    ])
    plan = svc.compile_doc(d, "cp.runbook")
    r = plan.node("r")
    ids = {p.id for p in r.out_ports}
    assert "re_dock" in ids      # sanitized
    assert "accept" in ids
    assert "decision" in ids
    assert plan.ok


def test_route_name_port_collision_is_compile_error(svc):
    d = doc([
        data_node("score", 1),
        {"id": "r", "kind": "tool", "ref": "sys:agent:router",
         "params": {"strategy": "rule",
                    "routes": [{"name": "decision"},
                               {"name": "accept"}]},
         "in": [{"id": "input", "dtype": "any"}],
         "out": [], "ui": {"x": 0, "y": 0}},
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
    ])
    plan = svc.compile_doc(d, "cp2.runbook")
    assert not plan.ok
    assert any("collides" in e.get("message", "")
               for e in plan.errors)


# ── passthrough & decision artifact ──────────────────────────────────────

def test_passthrough_carries_input_value(svc):
    """The wired input's artifact flows out the chosen socket."""
    d = doc([
        data_node("score", 42),
        router_node("r", [{"name": "go", "default": True}],
                    strategy="rule"),
        {"id": "echo", "kind": "script", "ref": "sys:script:python",
         "params": {"code": "@node\ndef f(v):\n"
                            "    return {'out': v * 2}\n"},
         "in": [{"id": "v", "dtype": "int", "required": True}],
         "out": [{"id": "out", "dtype": "int"}],
         "ui": {"x": 0, "y": 0}},
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
        {"id": "e2", "from": "r.go", "to": "echo.v"},
    ])
    run = svc.cast_doc(d, "pt.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    art = svc.artifacts.find_upstream(run["id"], "echo", "out")
    assert json.loads(Path(art["path"]).read_text()) == 84


def test_decision_artifact_records_strategy(svc):
    d = doc([
        data_node("score", 1),
        router_node("r", [{"name": "go", "default": True}],
                    strategy="rule"),
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
    ])
    run = svc.cast_doc(d, "da.runbook")
    wait_terminal(svc, run["id"])
    dec = decision_artifact(svc, run["id"])
    assert dec["strategy"] == "rule"
    assert dec["verdict"]["decided_by"].startswith("rule")


# ── scope isolation ────────────────────────────────────────────────────

def test_activation_scoped_per_iteration(svc):
    """A gate/router in scope A must not dead-edge a sibling in scope
    B — concurrent loop iterations decide independently. Unit-level:
    entry['activations'] is keyed node:scope."""
    plan = svc.compile_doc(doc([
        data_node("score", 1),
        router_node("r", [{"name": "go", "default": True}],
                    strategy="rule"),
        sink("sink_go"),
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
        {"id": "e2", "from": "r.go", "to": "sink_go.v"},
    ]), "sc.runbook")
    assert plan.ok
    orch = svc.orch
    sink_node = plan.node("sink_go")
    # iteration 0 routed 'go'; iteration 1 hasn't decided yet — a
    # leaked activation would skip sink_go in scope 1 immediately
    entry = {"activations": {"r:loop[0]": "go"}}
    assert not orch._activation_skip(
        sink_node, plan, entry, scope_path="loop[1]")
    # and in its own scope a different verdict does skip it
    entry2 = {"activations": {"r:loop[0]": "other_route"}}
    assert orch._activation_skip(
        sink_node, plan, entry2, scope_path="loop[0]")
    # top-level scope uses the empty suffix — same behavior
    assert not orch._activation_skip(
        sink_node, plan, entry2, scope_path="")
    entry3 = {"activations": {"r:": "other_route"}}
    assert orch._activation_skip(
        sink_node, plan, entry3, scope_path="")


# ── meta ports stay live (bug: decision/feedback consumers skipped) ────

def test_decision_port_consumer_runs(svc):
    """Bug: activation recorded 'go' → the decision edge looked dead.
    Meta ports are never verdict values → never dead."""
    d = doc([
        data_node("score", 1),
        router_node("r", [{"name": "go", "default": True}],
                    strategy="rule"),
        sink("audit"),
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
        {"id": "e2", "from": "r.decision", "to": "audit.v"},
    ])
    run = svc.cast_doc(d, "mp1.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    assert nodes_of(svc, run["id"])["audit"]["status"] == "completed"


def test_gate_feedback_port_consumer_runs(svc):
    """Same bug on the gate's 'feedback' meta port."""
    d = doc([
        data_node("score", 1),
        {"id": "g", "kind": "tool", "ref": "sys:blueprint:gate",
         "params": {"message": "ok?",
                    "rules": [{"path": "value", "op": "is", "value": 1}],
                    "when_true": "approve", "when_false": "reject"},
         "in": [{"id": "in", "dtype": "any", "required": True}],
         "out": [{"id": "approved", "dtype": "any"},
                 {"id": "rejected", "dtype": "any"},
                 {"id": "feedback", "dtype": "string"}],
         "ui": {"x": 0, "y": 0}},
        sink("fb"),
    ], [
        {"id": "e1", "from": "score.value", "to": "g.in"},
        {"id": "e2", "from": "g.feedback", "to": "fb.v"},
    ])
    run = svc.cast_doc(d, "mp2.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    assert nodes_of(svc, run["id"])["fb"]["status"] == "completed"


# ── default-route semantics ────────────────────────────────────────────

def test_default_flag_beats_ruleless_position(svc):
    """Bug: [a(ruleless), b(default)] picked 'a'. An explicit default
    is the fallback, not the first ruleless route in order."""
    d = doc([
        data_node("score", 1),
        router_node("r", [
            {"name": "a"},
            {"name": "b", "default": True},
        ], strategy="rule"),
        sink("sa"), sink("sb"),
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
        {"id": "e2", "from": "r.a", "to": "sa.v"},
        {"id": "e3", "from": "r.b", "to": "sb.v"},
    ])
    run = svc.cast_doc(d, "dd1.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    ns = nodes_of(svc, run["id"])
    assert ns["sb"]["status"] == "completed"
    assert ns["sa"]["status"] == "skipped"
    assert decision_artifact(svc, run["id"])["verdict"]["route"] == "b"


def test_default_route_with_rules_still_falls_back(svc):
    """Bug: a default route whose rules fail crashed the run —
    'default' means last resort, not exempt from matching."""
    d = doc([
        data_node("score", 1),
        router_node("r", [
            {"name": "a", "default": True,
             "rules": [{"path": "value", "op": "gt", "value": 5}]},
        ], strategy="rule"),
        sink("sa"),
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
        {"id": "e2", "from": "r.a", "to": "sa.v"},
    ])
    run = svc.cast_doc(d, "dd2.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    assert nodes_of(svc, run["id"])["sa"]["status"] == "completed"


def test_rule_match_beats_default(svc):
    """A route whose rules pass wins over the declared default."""
    d = doc([
        data_node("score", 9),
        router_node("r", [
            {"name": "fallback", "default": True},
            {"name": "high",
             "rules": [{"path": "value", "op": "gt", "value": 5}]},
        ], strategy="rule"),
        sink("sh"), sink("sf"),
    ], [
        {"id": "e1", "from": "score.value", "to": "r.input"},
        {"id": "e2", "from": "r.high", "to": "sh.v"},
        {"id": "e3", "from": "r.fallback", "to": "sf.v"},
    ])
    run = svc.cast_doc(d, "dd3.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    ns = nodes_of(svc, run["id"])
    assert ns["sh"]["status"] == "completed"
    assert ns["sf"]["status"] == "skipped"


# ── bounded decide_fn (timeout / retry / cancel) ───────────────────────

def test_llm_timeout_fails_node(store, tmp_path):
    import time as _t
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0,
                                router_decide_timeout_s=0.2,
                                router_decide_retries=0),
        decide_fn=lambda req: (_t.sleep(5), {})[1])
    try:
        d = doc([
            data_node("score", 1),
            router_node("r", ["go"], strategy="llm"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "bt1.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "failed"
        err = (nodes_of(s, run["id"])["r"].get("error") or {})
        assert "timed out" in (err.get("headline") or "")
    finally:
        s.shutdown()


def test_llm_retry_recovers(store, tmp_path):
    calls = {"n": 0}

    def flaky(req):
        calls["n"] += 1
        if calls["n"] == 1:
            raise ConnectionError("429 too many requests")
        return {"action": "route", "route": "go"}

    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0,
                                router_decide_retries=1),
        decide_fn=flaky)
    try:
        d = doc([
            data_node("score", 1),
            router_node("r", ["go"], strategy="llm"),
            sink("sg"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
            {"id": "e2", "from": "r.go", "to": "sg.v"},
        ])
        run = s.cast_doc(d, "bt2.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "completed"
        assert calls["n"] == 2
        assert nodes_of(s, run["id"])["sg"]["status"] == "completed"
    finally:
        s.shutdown()


def test_llm_malformed_json_retries_with_feedback(store, tmp_path):
    """A broken-JSON reply (the small-model classic — a key with no
    opening quote) is a transient model failure: the retry gets the
    parse error in its prompt and a clean reply lands the verdict."""
    calls: list[str] = []

    def sloppy(req):
        calls.append(req["prompt"])
        if len(calls) == 1:
            # the observed real-world shape: 'modification"' with no
            # opening quote — strict loads AND raw_decode both fail
            return ('{\n "action": "route",\n "route": "go",\n'
                    ' "confidence": 0.9,\n modification": "oops",\n'
                    ' "notes": "half-broken"')
        return {"action": "route", "route": "go"}

    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0,
                                router_decide_retries=1),
        decide_fn=sloppy)
    try:
        d = doc([
            data_node("score", 1),
            router_node("r", ["go"], strategy="llm"),
            sink("sg"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
            {"id": "e2", "from": "r.go", "to": "sg.v"},
        ])
        run = s.cast_doc(d, "bt2b.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "completed"
        assert len(calls) == 2
        # the retry's prompt carries the parse failure — informed fix
        assert "not valid JSON" in calls[1]
        assert nodes_of(s, run["id"])["sg"]["status"] == "completed"
    finally:
        s.shutdown()


def test_llm_prose_wrapped_json_is_extracted(store, tmp_path):
    """Models often lead with a sentence — a leading {…} block decodes
    without burning a retry."""
    def chatty(req):
        return ('Sure! Here is my verdict:\n'
                '{"action": "route", "route": "go", "notes": "x"}\n'
                'Hope that helps!')

    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=chatty)
    try:
        d = doc([
            data_node("score", 1),
            router_node("r", ["go"], strategy="llm"),
            sink("sg"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
            {"id": "e2", "from": "r.go", "to": "sg.v"},
        ])
        run = s.cast_doc(d, "bt2c.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "completed"
        assert nodes_of(s, run["id"])["sg"]["status"] == "completed"
    finally:
        s.shutdown()


def test_llm_retries_exhausted_fails(store, tmp_path):
    def always_429(req):
        raise ConnectionError("429 too many requests")

    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0,
                                router_decide_retries=1),
        decide_fn=always_429)
    try:
        d = doc([
            data_node("score", 1),
            router_node("r", ["go"], strategy="llm"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "bt3.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "failed"
        err = (nodes_of(s, run["id"])["r"].get("error") or {})
        assert "429" in (err.get("headline") or "")
    finally:
        s.shutdown()


# ── verdict field validation ───────────────────────────────────────────

def test_llm_bad_confidence_fails(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=lambda req: {"action": "route", "route": "go",
                               "confidence": "very sure"})
    try:
        d = doc([
            data_node("score", 1),
            router_node("r", ["go"], strategy="llm"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "vv1.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "failed"
        err = (nodes_of(s, run["id"])["r"].get("error") or {})
        assert "confidence" in (err.get("headline") or "")
    finally:
        s.shutdown()


def test_llm_out_of_range_confidence_fails(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=lambda req: {"action": "route", "route": "go",
                               "confidence": 1.7})
    try:
        d = doc([
            data_node("score", 1),
            router_node("r", ["go"], strategy="llm"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "vv2.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "failed"
    finally:
        s.shutdown()


def test_llm_notes_truncated(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=lambda req: {"action": "route", "route": "go",
                               "notes": "x" * 9000})
    try:
        d = doc([
            data_node("score", 1),
            router_node("r", ["go"], strategy="llm"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "vv3.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "completed"
        assert len(decision_artifact(s, run["id"])
                   ["verdict"]["notes"]) <= 2000
    finally:
        s.shutdown()


# ── cancel + audit record ──────────────────────────────────────────────

def test_llm_cancel_marks_cancelled_not_failed(store, tmp_path):
    """A cancel arriving while decide_fn is in flight reports the
    node cancelled — a user abort isn't a node failure."""
    import threading as _th
    import time as _t

    def slow(req):
        _t.sleep(3)
        return {"action": "route", "route": "go"}

    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0,
                                router_decide_timeout_s=30,
                                router_decide_retries=0),
        decide_fn=slow)
    try:
        d = doc([
            data_node("score", 1),
            router_node("r", ["go"], strategy="llm"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "cx1.runbook")
        _th.Timer(0.4, lambda: s.stop(run["id"])).start()
        agg = wait_terminal(s, run["id"])
        assert nodes_of(s, run["id"])["r"]["status"] in (
            "cancelled", "completed")
        # 'completed' would mean the decision raced the cancel —
        # acceptable timing, but never 'failed'
    finally:
        s.shutdown()


def test_decision_artifact_records_model_and_prompt(store, tmp_path):
    seen = {}

    def spy(req):
        seen["prompt"] = req["prompt"]
        return {"action": "route", "route": "go"}

    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=spy)
    try:
        d = doc([
            data_node("score", 1),
            router_node("r", ["go"], strategy="llm", model="glm-x"),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "cx2.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "completed"
        dec = decision_artifact(s, run["id"])
        assert dec["verdict"]["_model"] == "glm-x"
        assert dec["verdict"]["_prompt"] == seen["prompt"]
    finally:
        s.shutdown()


# ── optimize-mode decision contract ───────────────────────────────────────

def _opt_script(nid):
    """A script node with a declared tunable port — the plan-side
    fallback the prompt lists when the router declares no space."""
    return {"id": nid, "kind": "script", "ref": "sys:script:python",
            "params": {"code": "@node\ndef f(k):\n"
                               "    return {'v': k}\n", "k": 1},
            "in": [{"id": "k", "dtype": "int"}],
            "out": [{"id": "v", "dtype": "int"}],
            "tunables": [{"port": "k", "type": "int",
                          "min": 1, "max": 8}],
            "ui": {"x": 0, "y": 0}}


def test_llm_optimize_prompt_carries_objective_space_budget(
        store, tmp_path):
    """Optimize mode: the contract shows the model the objective, the
    legal override space and the campaign budget — a model that can't
    see the space proposes overrides the validator must reject."""
    seen = {}

    def fake_decide(req):
        seen["prompt"] = req["prompt"]
        return {"action": "route", "route": "done"}

    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=fake_decide)
    try:
        d = doc([
            _opt_script("prep"),
            router_node("r", ["done"], strategy="llm", mode="optimize",
                        objective={"metric": "fitness", "goal": "max"},
                        budget={"max_runs": 5}, rerun_from="prep"),
            sink("sink_done"),
        ], [
            {"id": "e1", "from": "prep.v", "to": "r.input"},
            {"id": "e2", "from": "r.done", "to": "sink_done.v"},
        ])
        run = s.cast_doc(d, "optp1.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "completed"
        spec = json.loads(seen["prompt"])
        assert spec["objective"] == {"metric": "fitness",
                                     "goal": "max"}
        # plan-declared tunables, qualified 'node.port' — 'current' is
        # the runbook param so the model can see what it is mutating
        assert spec["tunables"] == [{"port": "k", "type": "int",
                                     "min": 1, "max": 8,
                                     "target": "prep.k",
                                     "current": 1}]
        assert spec["rerun_from"] == "prep"
        # born at cast → the campaign block rides along with the
        # merged budget ceilings (param 5 wins over default 60)
        camp = spec["campaign"]
        assert camp["id"].startswith("camp_")
        assert camp["limits"]["max_runs"] == 5
        assert camp["limits"]["max_iterations"] == 40
        assert isinstance(camp["spent"], dict)
        assert "rerun" in spec["allowed_actions"]
    finally:
        s.shutdown()


def test_llm_optimize_prompt_tunable_current_tracks_pin(
        store, tmp_path):
    """The model can only mutate what it can see. 'current' is the
    runbook param on run 1; inside a rerun child it must be THIS run's
    pin — iteration 2 judges the molecule it actually tried, not the
    runbook's."""
    seen = []

    def spy(req):
        seen.append(req["prompt"])
        return {"action": "route", "route": "done"}

    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=spy)
    try:
        d = doc([
            data_node("mol", "CCO", ref="sys:data:string"),
            router_node("r", ["done"], strategy="llm", mode="optimize",
                        tunables=[{"target": "mol.value"}]),
        ], [
            {"id": "e1", "from": "mol.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "cur1.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "completed"
        spec = json.loads(seen[-1])
        assert spec["tunables"][0]["current"] == "CCO"

        child = s.cast_from_doc(d, "mol", "cur1.runbook",
                                pins={"mol": {"value": "c1ccncc1"}},
                                resume_from=run["id"])
        agg2 = wait_terminal(s, child["id"])
        assert agg2["state"] == "completed"
        spec2 = json.loads(seen[-1])
        assert spec2["tunables"][0]["current"] == "c1ccncc1"
    finally:
        s.shutdown()


def test_llm_optimize_router_tunables_beat_plan_space(store, tmp_path):
    """A router-declared 'tunables' list (the Optimize tab's search
    space) takes precedence over plan-declared node tunables."""
    seen = {}

    def fake_decide(req):
        seen["prompt"] = req["prompt"]
        return {"action": "route", "route": "done"}

    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=fake_decide)
    try:
        d = doc([
            _opt_script("prep"),
            router_node("r", ["done"], strategy="llm", mode="optimize",
                        tunables=[{"target": "prep.k",
                                   "values": [1, 2, 4]}]),
            sink("sink_done"),
        ], [
            {"id": "e1", "from": "prep.v", "to": "r.input"},
            {"id": "e2", "from": "r.done", "to": "sink_done.v"},
        ])
        run = s.cast_doc(d, "optp2.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "completed"
        spec = json.loads(seen["prompt"])
        assert spec["tunables"] == [{"target": "prep.k",
                                     "values": [1, 2, 4],
                                     "current": 1}]
        assert spec["objective"] is None  # none declared
    finally:
        s.shutdown()


def test_llm_route_mode_prompt_has_no_optimize_block(store, tmp_path):
    """Route mode keeps the minimal contract — no objective/tunables
    keys leak in."""
    seen = {}

    def fake_decide(req):
        seen["prompt"] = req["prompt"]
        return {"action": "route", "route": "go"}

    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(log_flush_ms=0),
        decide_fn=fake_decide)
    try:
        d = doc([
            data_node("score", 1),
            router_node("r", ["go"], strategy="llm",
                        objective={"metric": "m", "goal": "max"}),
        ], [
            {"id": "e1", "from": "score.value", "to": "r.input"},
        ])
        run = s.cast_doc(d, "optp3.runbook")
        agg = wait_terminal(s, run["id"])
        assert agg["state"] == "completed"
        spec = json.loads(seen["prompt"])
        assert "tunables" not in spec and "objective" not in spec
        assert "campaign" not in spec
    finally:
        s.shutdown()
