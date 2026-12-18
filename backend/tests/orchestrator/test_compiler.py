# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Compiler — plan correctness, determinism, blueprint flattening with
caller-file log attribution."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.orchestrator import Compiler, OrchestratorFlags, parse_runbook  # noqa: E402


def rb(nodes, edges):
    return {
        "format": "sorcery-runbook", "format_version": 2,
        "name": "t", "nodes": nodes, "edges": edges,
    }


def data_node(nid, val=1):
    return {"id": nid, "kind": "tool", "ref": "sys:data:int",
            "params": {"value": val},
            "in": [], "out": [{"id": "value", "dtype": "int"}],
            "ui": {"x": 0, "y": 0}}


def py_node(nid, code=""):
    return {"id": nid, "kind": "script", "ref": "sys:script:python",
            "params": {"code": code}, "in": [], "out": [],
            "ui": {"x": 0, "y": 0}}


# ── basics ────────────────────────────────────────────────────────────────

def test_compile_topo_order():
    doc = rb([
        data_node("a"), py_node("b", "@node\ndef f(v):\n    return v * 2\n"),
        py_node("c", "@node\ndef g(v):\n    return v\n"),
    ], [
        {"id": "e1", "from": "a.value", "to": "b.v"},
        {"id": "e2", "from": "b.result", "to": "c.v"},   # unnamed return → 'result'
    ])
    plan = Compiler().compile(doc, source_path="t.runbook")
    assert plan.ok, plan.errors
    assert plan.order.index("a") < plan.order.index("b") < plan.order.index("c")
    assert plan.node("b").deps == ("a",)
    assert plan.node("c").deps == ("b",)


def test_compile_determinism():
    doc = rb([data_node("a"), py_node("b", "@node\ndef f(v):\n return v\n")],
             [{"id": "e", "from": "a.value", "to": "b.v"}])
    p1 = Compiler().compile(doc)
    p2 = Compiler().compile(doc)
    assert p1.plan_hash == p2.plan_hash and p1.plan_hash


def test_plan_hash_ignores_persisted_view_state():
    """ui.collapsed / ui.output_open are the canvas's saved view state —
    they must never change the plan hash, or folding a node would
    invalidate 'reuse the last run' for the whole graph."""
    plain = rb([data_node("a"), py_node("b", "@node\ndef f(v):\n return v\n")],
               [{"id": "e", "from": "a.value", "to": "b.v"}])
    folded = rb([data_node("a"), py_node("b", "@node\ndef f(v):\n return v\n")],
                [{"id": "e", "from": "a.value", "to": "b.v"}])
    folded["nodes"][0]["ui"]["collapsed"] = True
    folded["nodes"][1]["ui"]["output_open"] = False
    p1 = Compiler().compile(plain)
    p2 = Compiler().compile(folded)
    assert p2.ok, p2.errors
    assert p1.plan_hash == p2.plan_hash


def test_plan_hash_changes_on_param_edit():
    d1 = rb([data_node("a", 1)], [])
    d2 = rb([data_node("a", 2)], [])
    assert Compiler().compile(d1).plan_hash != Compiler().compile(d2).plan_hash


def test_cycle_rejected_with_path():
    doc = rb([
        py_node("a", "@node\ndef f(x):\n return x\n"),
        py_node("b", "@node\ndef g(y):\n return y\n"),
    ], [
        {"id": "e1", "from": "a.x", "to": "b.y"},
        {"id": "e2", "from": "b.y", "to": "a.x"},
    ])
    plan = Compiler().compile(doc)
    assert not plan.ok
    assert any(e["code"] == "cycle" for e in plan.errors)


def test_type_mismatch_warns_and_wires():
    """Default policy is advisory: int → string still compiles, the edge
    stays wired (a mismatched edge must not silently drop a dep), and the
    mismatch lands in plan.warnings for the node's log/console."""
    doc = rb([
        data_node("a"),
        {"id": "b", "kind": "tool", "ref": "x", "params": {},
         "in": [{"id": "p", "dtype": "string"}], "out": [], "ui": {}},
    ], [{"id": "e", "from": "a.value", "to": "b.p"}])
    plan = Compiler().compile(doc)
    assert plan.ok, plan.errors
    assert any(w["code"] == "type_mismatch" and w["node_id"] == "b"
               for w in plan.warnings)
    assert ("a.value", "b.p") in plan.edges
    assert plan.node("b").deps == ("a",)


def test_type_mismatch_rejected_under_strict_types():
    """strict_types is the opt-in contract (pack CI, admin policy):
    the same edge refuses to compile."""
    doc = rb([
        data_node("a"),
        {"id": "b", "kind": "tool", "ref": "x", "params": {},
         "in": [{"id": "p", "dtype": "string"}], "out": [], "ui": {}},
    ], [{"id": "e", "from": "a.value", "to": "b.p"}])
    plan = Compiler(OrchestratorFlags(strict_types=True)).compile(doc)
    assert not plan.ok
    assert any(e["code"] == "type_mismatch" for e in plan.errors)
    assert not plan.warnings


def test_r_uncalled_function_warns():
    """`x <- function(...)` with no function_name runs top-level and the
    def is dead code — same trap python's never_called covers."""
    d = rb([{
        "id": "r", "kind": "script", "ref": "sys:script:r",
        "params": {"code": 'f <- function() {\n  cat("x")\n}\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    plan = Compiler().compile(d)
    assert any(w["code"] == "never_called" for w in plan.warnings)


def test_r_entry_fn_is_not_uncalled():
    """function_name set → the epilogue makes the call, no warning."""
    d = rb([{
        "id": "r", "kind": "script", "ref": "sys:script:r",
        "params": {"code": 'f <- function() {\n  cat("x")\n}\n',
                   "function_name": "f"},
        "in": [], "out": [], "ui": {}},
    ], [])
    plan = Compiler().compile(d)
    assert not any(w["code"] == "never_called" for w in plan.warnings)


def test_r_bare_function_warns():
    """A top-level `function(...) {...}` statement is an unnamed no-op —
    the exact shape the hello_r runbook failed with."""
    d = rb([{
        "id": "r", "kind": "script", "ref": "sys:script:r",
        "params": {"code": 'function(args) {\n  cat("x")\n}\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    plan = Compiler().compile(d)
    assert any(w["code"] == "never_called" for w in plan.warnings)


def test_missing_required_input():
    doc = rb([
        {"id": "a", "kind": "tool", "ref": "x", "params": {},
         "in": [{"id": "p", "dtype": "int", "required": True}],
         "out": [], "ui": {}},
    ], [])
    plan = Compiler().compile(doc)
    assert any(e["code"] == "missing_required" for e in plan.errors)


def test_required_covered_by_param_default():
    doc = rb([
        {"id": "a", "kind": "tool", "ref": "x", "params": {"p": 5},
         "in": [{"id": "p", "dtype": "int", "required": True}],
         "out": [], "ui": {}},
    ], [])
    plan = Compiler().compile(doc)
    assert plan.ok


def test_self_loop_rejected():
    doc = rb([{"id": "a", "kind": "tool", "ref": "x", "params": {},
               "in": [{"id": "i", "dtype": "any"}],
               "out": [{"id": "o", "dtype": "any"}], "ui": {}}],
             [{"id": "e", "from": "a.o", "to": "a.i"}])
    assert any(e["code"] == "self_loop" for e in Compiler().compile(doc).errors)


def test_multi_link_rejected_without_multi_flag():
    doc = rb([
        data_node("a"), data_node("b"),
        {"id": "c", "kind": "tool", "ref": "x", "params": {},
         "in": [{"id": "p", "dtype": "int"}], "out": [], "ui": {}},
    ], [
        {"id": "e1", "from": "a.value", "to": "c.p"},
        {"id": "e2", "from": "b.value", "to": "c.p"},
    ])
    plan = Compiler().compile(doc)
    assert any(e["code"] == "multi_link" for e in plan.errors)


def test_sink_port_rejects_artifact_edges():
    """A produced artifact wired into a destination socket hands the
    node the upstream file's path to overwrite — still rejected."""
    doc = rb([
        {"id": "a", "kind": "tool", "ref": "sys:script:python",
         "params": {}, "in": [],
         "out": [{"id": "csv", "dtype": "file"}], "ui": {}},
        {"id": "w", "kind": "tool", "ref": "x", "params": {},
         "in": [{"id": "output_path", "dtype": "file"}], "out": [], "ui": {}},
    ], [{"id": "e", "from": "a.csv", "to": "w.output_path"}])
    plan = Compiler().compile(doc)
    assert any(e["code"] == "sink_port" for e in plan.errors)


def test_sink_port_accepts_literal_edges():
    """sys:data:/sys:chem: carriers are the LEGAL way to give a sink a
    path — they resolve to the literal value, same as a param."""
    doc = rb([
        {"id": "a", "kind": "tool", "ref": "sys:data:string",
         "params": {"value": "/tmp/x"}, "in": [],
         "out": [{"id": "value", "dtype": "string"}], "ui": {}},
        {"id": "w", "kind": "tool", "ref": "x", "params": {},
         "in": [{"id": "output_path", "dtype": "file"}], "out": [], "ui": {}},
    ], [{"id": "e", "from": "a.value", "to": "w.output_path"}])
    plan = Compiler().compile(doc)
    assert not any(e["code"] == "sink_port" for e in plan.errors)
    assert ("a.value", "w.output_path") in plan.edges


def test_declared_role_overrides_sink_sniff():
    """A doc-declared role wins over the name heuristic — 'output_path'
    sniffs as a sink, but role:'data' on the port makes it wireable."""
    doc = rb([
        {"id": "a", "kind": "tool", "ref": "sys:data:string",
         "params": {"value": "/tmp/x"}, "in": [],
         "out": [{"id": "value", "dtype": "string"}], "ui": {}},
        {"id": "w", "kind": "tool", "ref": "x", "params": {},
         "in": [{"id": "output_path", "dtype": "file", "role": "data"}],
         "out": [], "ui": {}},
    ], [{"id": "e", "from": "a.value", "to": "w.output_path"}])
    plan = Compiler().compile(doc)
    assert not any(e["code"] == "sink_port" for e in plan.errors)
    assert ("a.value", "w.output_path") in plan.edges


# ── blueprints ────────────────────────────────────────────────────────────

BP = {
    "format": "sorcery-blueprint", "name": "inner flow",
    "interface": {
        "in": [{"id": "src", "dtype": "int", "maps_to": "n_in.x"}],
        "out": [{"id": "res", "dtype": "int", "maps_to": "n_out.y"}],
        "exposes": [{"id": "k", "maps_to": "n_in.params.k", "default": 7}],
    },
    "nodes": [
        {"id": "n_in", "kind": "tool", "ref": "inner:in", "params": {},
         "in": [{"id": "x", "dtype": "int", "required": True}],
         "out": [{"id": "x", "dtype": "int"}], "ui": {}},
        {"id": "n_out", "kind": "tool", "ref": "inner:out", "params": {},
         "in": [{"id": "y", "dtype": "int"}],
         "out": [{"id": "y", "dtype": "int"}], "ui": {}},
    ],
    "edges": [{"id": "ie", "from": "n_in.x", "to": "n_out.y"}],
}


def bp_resolver(ref):
    return BP if ref == "bp:inner" else None


def test_blueprint_flattens_namespaced():
    doc = rb([
        data_node("feed"),
        {"id": "bp1", "kind": "tool", "ref": "bp:inner", "params": {"k": 42},
         "in": [{"id": "src", "dtype": "int"}],
         "out": [{"id": "res", "dtype": "int"}], "ui": {}},
        {"id": "sink", "kind": "tool", "ref": "x", "params": {},
         "in": [{"id": "p", "dtype": "int"}], "out": [], "ui": {}},
    ], [
        {"id": "e1", "from": "feed.value", "to": "bp1.src"},
        {"id": "e2", "from": "bp1.res", "to": "sink.p"},
    ])
    plan = Compiler(resolve_blueprint=bp_resolver).compile(
        doc, source_path="main.runbook")
    assert plan.ok, plan.errors
    ids = {n.id for n in plan.nodes}
    assert "bp1/n_in" in ids and "bp1/n_out" in ids and "bp1" not in ids
    # interface rewiring: feed → bp1/n_in.x, bp1/n_out.y → sink.p
    assert ("feed.value", "bp1/n_in.x") in plan.edges
    assert ("bp1/n_out.y", "sink.p") in plan.edges
    # exposes: caller's params.k=42 lands on the inner node
    assert plan.node("bp1/n_in").params["k"] == 42
    # log attribution — the CALLER owns these nodes
    assert plan.node("bp1/n_in").origin_file == "main.runbook"
    assert plan.node("bp1/n_in").via_blueprint == "bp:inner"


def test_blueprint_unmapped_edge_is_error():
    doc = rb([
        data_node("feed"),
        {"id": "bp1", "kind": "tool", "ref": "bp:inner", "params": {},
         "in": [{"id": "bogus", "dtype": "int"}], "out": [], "ui": {}},
    ], [{"id": "e1", "from": "feed.value", "to": "bp1.bogus"}])
    plan = Compiler(resolve_blueprint=bp_resolver).compile(doc)
    assert any(e["code"] == "unmapped_input" for e in plan.errors)


def test_blueprint_required_unlinked_is_error():
    doc = rb([
        {"id": "bp1", "kind": "tool", "ref": "bp:inner", "params": {},
         "in": [], "out": [], "ui": {}},
    ], [])
    plan = Compiler(resolve_blueprint=bp_resolver).compile(doc)
    assert any(e["code"] == "missing_required" for e in plan.errors)


def test_nested_blueprint_ids_compose():
    inner_bp = {
        "format": "sorcery-blueprint",
        "interface": {},
        "nodes": [{"id": "leaf", "kind": "tool", "ref": "x", "params": {},
                   "in": [], "out": [{"id": "o", "dtype": "int"}], "ui": {}}],
        "edges": [],
    }
    outer_bp = {
        "format": "sorcery-blueprint",
        "interface": {"in": [], "out": [
            {"id": "res", "dtype": "int", "maps_to": "sub.o"}]},
        "nodes": [{"id": "sub", "kind": "tool", "ref": "bp:inner2",
                   "params": {}, "in": [], "out": [{"id": "o", "dtype": "int"}],
                   "ui": {}}],
        "edges": [],
    }
    resolver = lambda ref: {"bp:outer": outer_bp, "bp:inner2": inner_bp}.get(ref)
    doc = rb([
        {"id": "top", "kind": "tool", "ref": "bp:outer", "params": {},
         "in": [], "out": [{"id": "res", "dtype": "int"}], "ui": {}},
    ], [])
    plan = Compiler(resolve_blueprint=resolver).compile(doc, source_path="m.runbook")
    ids = {n.id for n in plan.nodes}
    assert "top/sub/leaf" in ids, ids


def test_parse_tolerates_partial_docs():
    doc = parse_runbook('{"nodes":[{"id":"n1","ref":"sys:data:int","params":{}}]}')
    assert doc.nodes[0].id == "n1" and doc.nodes[0].kind == "tool"


# ── doc-level env defaults (canvas toolbar python-env select) ─────────────

def test_doc_env_fills_node_env():
    """Top-level `env` on the runbook defaults every node's interpreter —
    the toolbar writes {python_env, python} there."""
    doc = rb([py_node("n", "@node\ndef f():\n    return 1\n")], [])
    doc["env"] = {"python_env": "conda:rdkit",
                  "python": "/envs/rdkit/bin/python"}
    plan = Compiler().compile(doc, source_path="t.runbook")
    assert plan.ok, plan.errors
    assert plan.node("n").env["python"] == "/envs/rdkit/bin/python"


def test_node_env_overrides_doc_env():
    doc = rb([{**py_node("n", "@node\ndef f():\n    return 1\n"),
               "env": {"python": "/node/own/bin/python"}}], [])
    doc["env"] = {"python": "/envs/rdkit/bin/python"}
    plan = Compiler().compile(doc, source_path="t.runbook")
    assert plan.node("n").env["python"] == "/node/own/bin/python"


def test_doc_env_does_not_leak_across_languages():
    """env.python parked on a bash node must not become its interpreter —
    the executor reads env[language], so the key is inert there."""
    doc = rb([{"id": "s", "kind": "script", "ref": "sys:script:bash",
               "params": {"code": "echo hi\n"}, "in": [], "out": [],
               "ui": {}}], [])
    doc["env"] = {"python": "/envs/rdkit/bin/python"}
    plan = Compiler().compile(doc, source_path="t.runbook")
    assert plan.node("s").env.get("bash") is None
