# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Step 8 — tunable metadata on defs + pack spike
(ROUTER_AND_OPTIMIZER §3–4): tunables are declared ports; overrides
are validated against them at BOTH walls (router verdict gate and
campaign controller), and the pack validator catches a typo'd
tunable port at publish time."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.orchestrator.service import OrchestratorService  # noqa: E402
from app.orchestrator.flags import OrchestratorFlags      # noqa: E402
from app.orchestrator.plan import check_tunable_overrides  # noqa: E402
from app.orchestrator.nodepacks import validate_node_spec  # noqa: E402
from app.orchestrator.hubnode import hub_to_node          # noqa: E402


def doc(nodes, edges, fmt="sorcery-runbook"):
    return {"format": fmt, "format_version": 2, "name": "t",
            "nodes": nodes, "edges": edges}


def _svc(store, tmp_path):
    return OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(max_parallel_nodes=4, log_flush_ms=0))


def _doc():
    """a → prep(k tunable, mode choice, j plain) → scorer → r."""
    return doc([
        {"id": "a", "kind": "tool", "ref": "sys:data:int",
         "params": {"value": 7},
         "in": [], "out": [{"id": "value", "dtype": "int"}],
         "ui": {"x": 0, "y": 0}},
        {"id": "prep", "kind": "script", "ref": "sys:script:python",
         "params": {"code": "@node\ndef f(v, k, mode):\n"
                            "    return {'out': v + k}\n",
                    "k": 0, "mode": "fast"},
         "in": [{"id": "v", "dtype": "int", "required": True},
                {"id": "k", "dtype": "int"},
                {"id": "mode", "dtype": "string"},
                {"id": "j", "dtype": "int"}],
         "tunables": [{"port": "k", "type": "int",
                       "min": 0, "max": 100},
                      {"port": "mode", "type": "choice",
                       "choices": ["fast", "slow"]}],
         "out": [{"id": "out", "dtype": "int"}],
         "ui": {"x": 0, "y": 0}},
        {"id": "r", "kind": "tool", "ref": "sys:agent:router",
         "params": {"strategy": "rule", "mode": "optimize",
                    "routes": [{"name": "done"}]},
         "in": [{"id": "input", "dtype": "any", "required": True}],
         "out": [{"id": "done", "dtype": "any"},
                 {"id": "decision", "dtype": "dict"}],
         "ui": {"x": 0, "y": 0}},
    ], [
        {"id": "e1", "from": "a.value", "to": "prep.v"},
        {"id": "e2", "from": "prep.out", "to": "r.input"},
    ])


def test_doc_tunables_reach_plan(store, tmp_path):
    s = _svc(store, tmp_path)
    try:
        plan = s.compile_doc(_doc(), "t1.runbook")
        tun = {t["port"]: t for t in plan.node("prep").tunables}
        assert set(tun) == {"k", "mode"}
        assert tun["k"]["min"] == 0 and tun["k"]["max"] == 100
    finally:
        s.shutdown()


def test_check_tunable_overrides_cases(store, tmp_path):
    s = _svc(store, tmp_path)
    try:
        plan = s.compile_doc(_doc(), "t2.runbook")
        ok = {"prep.k": 50, "prep.mode": "slow"}
        assert check_tunable_overrides(plan, "prep", ok) is None
        # not a declared tunable (real port, just not optimizable)
        assert "declared tunable" in check_tunable_overrides(
            plan, "prep", {"prep.j": 1})
        # out of range / wrong type / bad choice
        assert "max" in check_tunable_overrides(
            plan, "prep", {"prep.k": 200})
        assert "not an int" in check_tunable_overrides(
            plan, "prep", {"prep.k": 1.5})
        assert "not in" in check_tunable_overrides(
            plan, "prep", {"prep.mode": "ludicrous"})
        # wired input can't be overridden
        assert "WIRED" in check_tunable_overrides(
            plan, "prep", {"prep.v": 1})
        # a node outside from's descendant set can't be reached
        assert "descendant set" in check_tunable_overrides(
            plan, "r", {"prep.k": 1})
        assert "no node" in check_tunable_overrides(
            plan, "prep", {"ghost.k": 1})
    finally:
        s.shutdown()


def test_pack_tunables_flow_to_plan(store, tmp_path):
    """The spike, end to end: a hub spec declaring tunables →
    validate_node_spec → hub_to_node dict → compiled PlanNode whose
    tunables gate overrides."""
    spec = {
        "function_name": "dock",
        "title": "Docking",
        "language": "python",
        "source_code": ("def dock(smiles: str, exhaustiveness: int = 8,"
                        " box_size: float = 20.0):\n"
                        "    return {'score': 0.0, 'poses': []}\n"),
        "inputs": [
            {"name": "smiles", "type": "string"},
            {"name": "exhaustiveness", "type": "int"},
            {"name": "box_size", "type": "float"},
        ],
        "outputs": [{"name": "score", "type": "float"},
                    {"name": "poses", "type": "list"}],
        "tunables": [
            {"port": "exhaustiveness", "type": "int",
             "min": 1, "max": 64},
            {"port": "box_size", "type": "float",
             "min": 10.0, "max": 40.0},
        ],
    }
    report = validate_node_spec(spec)
    assert report["ok"], report["issues"]
    node = report["node"]
    assert node["tunables"] == spec["tunables"]
    # …and the doc node compiles with them
    s = _svc(store, tmp_path)
    try:
        d = doc([dict(node, id="dock"),
                 {"id": "r", "kind": "tool", "ref": "sys:agent:router",
                  "params": {"strategy": "rule",
                             "routes": [{"name": "done"}]},
                  "in": [{"id": "input", "dtype": "any",
                          "required": True}],
                  "out": [{"id": "done", "dtype": "any"},
                          {"id": "decision", "dtype": "dict"}],
                  "ui": {"x": 0, "y": 0}}],
                [{"id": "e1", "from": "dock.score", "to": "r.input"}])
        plan = s.compile_doc(d, "pk.runbook")
        assert plan.ok, [e["message"] for e in plan.errors]
        tun = {t["port"] for t in plan.node("dock").tunables}
        assert tun == {"exhaustiveness", "box_size"}
        assert check_tunable_overrides(
            plan, "dock", {"dock.exhaustiveness": 32}) is None
        assert "max" in check_tunable_overrides(
            plan, "dock", {"dock.exhaustiveness": 99})
    finally:
        s.shutdown()


def test_pack_bad_tunables_fail_validation(store, tmp_path):
    spec = {
        "function_name": "dock",
        "language": "python",
        "source_code": ("def dock(smiles: str, exhaustiveness: int = 8):"
                        "\n    return {'score': 0.0}\n"),
        "inputs": [{"name": "smiles", "type": "string"}],
        "outputs": [{"name": "score", "type": "float"}],
        "tunables": [
            {"port": "ghost"},                       # not a port
            {"type": "int"},                         # no port name
            {"port": "exhaustiveness", "type": "weird"},
            {"port": "exhaustiveness", "type": "choice"},
            {"port": "exhaustiveness", "type": "int",
             "min": 64, "max": 1},                   # inverted
        ],
    }
    report = validate_node_spec(spec)
    codes = {i["code"] for i in report["issues"]}
    assert not report["ok"]
    assert {"tunable_port_missing", "bad_tunable",
            "bad_tunable_type", "bad_tunable_choices",
            "bad_tunable_range"} <= codes


def test_router_verdict_rejects_undeclared_override(store, tmp_path):
    """The router's verdict gate is the first wall — an override the
    node never declared never reaches run_state."""
    import time as _t
    decide = lambda req: {"action": "rerun",
                          "rerun": {"from": "prep",
                                    "overrides": {"prep.j": 1},
                                    "reason": "x"}}
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(max_parallel_nodes=4, log_flush_ms=0),
        decide_fn=decide)
    try:
        d = _doc()
        d["nodes"][2]["params"]["strategy"] = "llm"
        run = s.cast_doc(d, "t3.runbook")
        deadline = _t.monotonic() + 15
        while _t.monotonic() < deadline:
            agg = s.status(run["id"])
            if agg["state"] in ("completed", "failed"):
                break
            _t.sleep(0.05)
        assert agg["state"] == "failed"
        # nothing recorded — the request never became durable
        assert s.rt.state_keys(run["id"], "rerun_request:") == []
    finally:
        s.shutdown()


def _compile(doc_):
    import json
    from app.orchestrator.compiler import Compiler
    from app.orchestrator.flags import OrchestratorFlags
    return Compiler(OrchestratorFlags()).compile(
        json.dumps(doc_), source_path="t.runbook")


def test_router_declared_space_is_legal_override(store, tmp_path):
    """A router 'tunables' entry declares consent the same way a
    node-side declaration does — the Optimize tab's list works even
    when the target node declares nothing itself."""
    d = _doc()
    # declare 'prep.j' — NOT node-declared — on the router instead
    d["nodes"][2]["params"]["tunables"] = [
        {"target": "prep.j", "values": [1, 2, 3]}]
    plan = _compile(d)
    assert plan.ok
    # legal: j exists as an unwired in-port, router declared it
    assert check_tunable_overrides(
        plan, "prep", {"prep.j": 2}) is None
    # but its declared values still constrain
    assert check_tunable_overrides(plan, "prep", {"prep.j": 9})
    # and declaration elsewhere can't rescue a non-existent port
    d["nodes"][2]["params"]["tunables"] = [
        {"target": "prep.ghost", "values": [1]}]
    plan2 = _compile(d)
    assert check_tunable_overrides(plan2, "prep", {"prep.ghost": 1})


def test_router_declared_range_enforced_without_type(store, tmp_path):
    """A bare {target, min, max, step} row (no type) still constrains
    numeric values — the Optimize tab's range kind."""
    d = _doc()
    d["nodes"][2]["params"]["tunables"] = [
        {"target": "prep.j", "min": 0, "max": 10, "step": 1}]
    plan = _compile(d)
    assert check_tunable_overrides(plan, "prep", {"prep.j": 5}) is None
    assert check_tunable_overrides(plan, "prep", {"prep.j": 11})
    assert check_tunable_overrides(plan, "prep", {"prep.j": "x"})


def test_param_pin_targets_data_node_params(store, tmp_path):
    """sys:data:* nodes have no in-ports — `value` IS the param, so an
    override like 'a.value' is a PARAM pin: the child reruns from the
    data node and it re-emits the pinned literal. The wired edge into
    the consumer stays untouched — this is how a router 'updates' a
    datatype node without mutating the doc."""
    d = _doc()
    d["nodes"][2]["params"]["tunables"] = [
        {"target": "a.value", "values": [7, 8, 9]}]
    plan = _compile(d)
    assert plan.ok, [e["message"] for e in plan.errors]
    # rerun FROM the data node — its param is in the re-executed cone
    assert check_tunable_overrides(plan, "a", {"a.value": 8}) is None
    # declared values still constrain the pin
    assert "not in" in check_tunable_overrides(
        plan, "a", {"a.value": 42})
    # a param that doesn't exist still fails the port/param check
    assert "no in-port" in check_tunable_overrides(
        plan, "a", {"a.ghost": 1})
    # non-carrier params are NOT param-pinnable — script params like
    # 'code' must never accept campaign overrides
    assert "no in-port" in check_tunable_overrides(
        plan, "prep", {"prep.code": "x"})
    # 'a.value' is UPSTREAM of 'prep' — rerunning from prep can never
    # reach it; the descendant-cone check still applies to param pins
    assert "descendant set" in check_tunable_overrides(
        plan, "prep", {"a.value": 8})
