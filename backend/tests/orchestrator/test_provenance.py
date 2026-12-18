# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""node_inputs + node_env recording (PROVENANCE_GRAPH §2).

_resolve_inputs records which artifact or inline value fed each port;
_dispatch_inner stamps per-attempt environment facts. These tables are
the substrate the lineage view and campaign dedup read from.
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


def script_node(nid, code, in_=None, out=None, **kw):
    n = {"id": nid, "kind": "script", "ref": "sys:script:python",
         "params": {"code": code},
         "in": in_ or [],
         "out": out or [{"id": "out", "dtype": "any"}],
         "ui": {"x": 0, "y": 0}}
    n.update(kw)
    return n


def edge(frm, to):
    return {"id": f"{frm}->{to}", "from": frm, "to": to}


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


def inputs(svc, run_id, node_id=None, scope_path=None):
    return svc.rt.node_inputs(run_id, node_id, scope_path)


def env(svc, run_id, node_id=None):
    return svc.rt.node_env(run_id, node_id)


# ── node_inputs: source kinds ────────────────────────────────────────────

def test_wired_artifact_lineage(svc):
    """edge → artifact row: source, artifact_id and owning run recorded."""
    d = doc([data_node("a", 7),
             script_node("s", "@node\ndef f(v):\n"
                              "    return {'out': v + 1}\n",
                         in_=[{"id": "v", "dtype": "int",
                               "required": True}])],
            [edge("a.value", "s.v")])
    run = svc.cast_doc(d, "li1.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"

    rows = inputs(svc, run["id"], "s")
    assert len(rows) == 1
    r = rows[0]
    assert r["port_id"] == "v" and r["source"] == "artifact"
    assert r["src_run_id"] == run["id"]
    art = svc.rt.store.read_one(
        "SELECT id FROM artifacts WHERE run_id=? AND node_id='a'",
        (run["id"],))
    assert r["artifact_id"] == art["id"]


def test_literal_edge_into_sink_delivers_value(svc):
    """A sys:data:* carrier wired into a sink socket resolves to the
    literal VALUE ('use this path'), never the carrier's artifact
    path — the same answer a set_param would produce."""
    d = doc([
        {"id": "a", "kind": "tool", "ref": "sys:data:string",
         "params": {"value": "/tmp/dest.sdf"}, "in": [],
         "out": [{"id": "value", "dtype": "string"}], "ui": {}},
        script_node(
            "w", "@node\ndef f(output_path):\n"
                 "    return {'out': output_path}\n",
            in_=[{"id": "output_path", "dtype": "file",
                  "role": "sink"}])],
        [edge("a.value", "w.output_path")])
    run = svc.cast_doc(d, "li_sink.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    # the wrapper got the literal — not a.json artifact path
    art = svc.artifacts.find_upstream(run["id"], "w", "out")
    assert json.loads(Path(art["path"]).read_text()) == "/tmp/dest.sdf"


def test_param_and_default_sources(svc):
    """unwired ports bound from params / port defaults are recorded."""
    d = doc([script_node(
        "s",
        "@node\ndef f(v, w):\n    return {'out': v + w}\n",
        in_=[{"id": "v", "dtype": "int"},
             {"id": "w", "dtype": "int", "default": 9}],
        params={"code": "@node\ndef f(v, w):\n"
                        "    return {'out': v + w}\n", "v": 5})],
        [])
    run = svc.cast_doc(d, "li2.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"

    rows = {r["port_id"]: r for r in inputs(svc, run["id"], "s")}
    assert rows["v"]["source"] == "param" and rows["v"]["value_hash"]
    assert rows["w"]["source"] == "default" and rows["w"]["value_hash"]
    # a changed literal must change the hash — that's the dedup signal
    assert rows["v"]["value_hash"] != rows["w"]["value_hash"]


def test_pin_source(svc):
    """pins win over params and are recorded as their own source."""
    d = doc([script_node(
        "s", "@node\ndef f(v):\n    return {'out': v}\n",
        in_=[{"id": "v", "dtype": "int"}],
        params={"code": "@node\ndef f(v):\n"
                        "    return {'out': v}\n", "v": 1})],
        [])
    run = svc.cast_doc(d, "li3.runbook", pins={"s": {"v": 99}})
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    rows = inputs(svc, run["id"], "s")
    assert len(rows) == 1 and rows[0]["source"] == "pin"


def test_multi_port_rows(svc):
    """fan-in: one lineage row per edge, indexed port_id."""
    d = doc([data_node("a", 1), data_node("b", 2),
             script_node("s", "@node\ndef f(v):\n"
                              "    return {'out': len(v)}\n",
                         in_=[{"id": "v", "dtype": "int",
                               "multi": True}])],
            [edge("a.value", "s.v"), edge("b.value", "s.v")])
    run = svc.cast_doc(d, "li4.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    rows = inputs(svc, run["id"], "s")
    assert sorted(r["port_id"] for r in rows) == ["v[0]", "v[1]"]
    assert all(r["source"] == "artifact" for r in rows)
    assert len({r["artifact_id"] for r in rows}) == 2


def test_injected_source_via_blueprint(svc, tmp_path):
    """blueprint input_map const → injected binding on the inner node."""
    body = doc([script_node("p", "@node\ndef f(x):\n"
                                 "    return {'out': x}\n",
                            in_=[{"id": "x", "dtype": "int",
                                  "required": True}])], [])
    (tmp_path / "pass.runbook").write_text(json.dumps(body))
    bp = {"id": "bp", "kind": "tool", "ref": "sys:blueprint:runbook",
          "params": {"path": "pass.runbook",
                     "input_map": {"p.x": {"kind": "const", "value": 42}},
                     "output_map": [{"name": "out", "node": "p",
                                     "port": "out"}]},
          "in": [], "out": [{"id": "out", "dtype": "int"}],
          "ui": {"x": 0, "y": 0}}
    # the body only executes when a mapped output is demanded —
    # a lone blueprint node is a definition carrier
    sink = script_node("sink", "@node\ndef f(v):\n"
                               "    return {'out': v}\n",
                       in_=[{"id": "v", "dtype": "int",
                             "required": True}])
    run = svc.cast_doc(doc([bp, sink], [edge("bp.out", "sink.v")]),
                       "li5.runbook", ws_root=str(tmp_path))
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    rows = [r for r in inputs(svc, run["id"]) if r["node_id"] == "p"]
    assert len(rows) == 1
    assert rows[0]["source"] == "injected"
    assert rows[0]["scope_path"] != ""      # inner scope is tagged
    assert rows[0]["value_hash"]


def test_resume_source_on_solo_cast(svc):
    """a solo cast resolves upstream bytes from the parent run —
    recorded source='resume' with src_run_id pointing back."""
    d = doc([script_node("a", "@node\ndef f():\n"
                              "    return {'out': 5}\n"),
             script_node("s", "@node\ndef f(v):\n"
                              "    return {'out': v}\n",
                         in_=[{"id": "v", "dtype": "int",
                               "required": True}])],
            [edge("a.out", "s.v")])
    run1 = svc.cast_doc(d, "li6.runbook")
    assert wait_terminal(svc, run1["id"])["state"] == "completed"

    run2 = svc.cast_node_doc(d, "s", "li6.runbook")
    agg = wait_terminal(svc, run2["id"])
    assert agg["state"] == "completed"
    rows = inputs(svc, run2["id"], "s")
    assert len(rows) == 1
    assert rows[0]["source"] == "resume"
    assert rows[0]["src_run_id"] == run1["id"]
    parent_art = svc.rt.store.read_one(
        "SELECT id FROM artifacts WHERE run_id=? AND node_id='a'",
        (run1["id"],))
    assert rows[0]["artifact_id"] == parent_art["id"]


def test_ancestor_chain_fallback_and_order(svc):
    """depth-2 lineage: run2 only re-ran 'c', so 'b' lives only in
    run1 — a chain [run2, run1] falls back to the grandparent; and
    when both ancestors hold the artifact the nearest wins."""
    d = doc([script_node("a", "@node\ndef f():\n"
                              "    return {'out': 1}\n"),
             script_node("b", "@node\ndef f(v):\n"
                              "    return {'out': v + 1}\n",
                         in_=[{"id": "v", "dtype": "int",
                               "required": True}]),
             script_node("c", "@node\ndef f(v):\n"
                              "    return {'out': v * 10}\n",
                         in_=[{"id": "v", "dtype": "int",
                               "required": True}]),
             script_node("d", "@node\ndef f(v):\n"
                              "    return {'out': v}\n",
                         in_=[{"id": "v", "dtype": "int",
                               "required": True}])],
            [edge("a.out", "b.v"), edge("b.out", "c.v"),
             edge("c.out", "d.v")])
    run1 = svc.cast_doc(d, "ch1.runbook")
    assert wait_terminal(svc, run1["id"])["state"] == "completed"

    # run2: solo 'c' — consumes b.out from run1, produces its own c.out
    run2 = svc.cast_node_doc(d, "c", "ch1.runbook")
    assert wait_terminal(svc, run2["id"])["state"] == "completed"
    assert svc.rt.get_state(run2["id"], "resume_chain") == [run1["id"]]

    # run3: 'c' again with explicit chain — b.out is NOT in run2,
    # so resolution falls back to run1 (the grandparent)
    run3 = svc.cast_node_doc(d, "c", "ch1.runbook",
                             resume_from=[run2["id"], run1["id"]])
    assert wait_terminal(svc, run3["id"])["state"] == "completed"
    rows = inputs(svc, run3["id"], "c")
    assert len(rows) == 1 and rows[0]["source"] == "resume"
    assert rows[0]["src_run_id"] == run1["id"]
    assert svc.rt.get_state(run3["id"], "resume_chain") == [
        run2["id"], run1["id"]]

    # run4: 'd' solo — c.out exists in BOTH run2 and run1;
    # nearest-first ordering must pick run2's
    run4 = svc.cast_node_doc(d, "d", "ch1.runbook",
                             resume_from=[run2["id"], run1["id"]])
    assert wait_terminal(svc, run4["id"])["state"] == "completed"
    rows = inputs(svc, run4["id"], "d")
    assert len(rows) == 1 and rows[0]["source"] == "resume"
    assert rows[0]["src_run_id"] == run2["id"]


def test_attempt_rows_on_retry(svc, tmp_path):
    """each attempt re-resolves inputs → separate lineage rows."""
    marker = tmp_path / "flaky_marker"
    d = doc([data_node("a", 7),
             script_node(
                 "s",
                 "import os\n"
                 "@node\n"
                 "def f(v):\n"
                 f"    if not os.path.exists({str(marker)!r}):\n"
                 f"        open({str(marker)!r}, 'w').write('x')\n"
                 "        raise RuntimeError('first pass')\n"
                 "    return {'out': v}\n",
                 in_=[{"id": "v", "dtype": "int", "required": True}],
                 retry=1)],
            [edge("a.value", "s.v")])
    run = svc.cast_doc(d, "li7.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    rows = inputs(svc, run["id"], "s")
    assert sorted(r["attempt"] for r in rows) == [1, 2]
    assert all(r["source"] == "artifact" for r in rows)


# ── node_env ─────────────────────────────────────────────────────────────

def test_node_env_recorded(svc):
    """every dispatched node gets an env row: runtime, host, determinism."""
    d = doc([data_node("a", 1),
             script_node("s", "@node\ndef f(v):\n"
                              "    return {'out': v}\n",
                         in_=[{"id": "v", "dtype": "int",
                               "required": True}],
                         params={"code": "@node\ndef f(v):\n"
                                         "    return {'out': v}\n",
                                 "seed": 17})],
            [edge("a.value", "s.v")])
    run = svc.cast_doc(d, "env1.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"

    rows = {r["node_id"]: r for r in env(svc, run["id"])}
    assert set(rows) >= {"a", "s"}
    assert rows["a"]["runtime"] == "in-process"
    assert rows["s"]["runtime"].startswith("python ")
    assert rows["s"]["deterministic"] == "seeded"  # declared seed upgrades
    assert rows["s"]["seed"] == "17"
    assert rows["a"]["deterministic"] == "unknown"
    assert all(r["host"] for r in rows.values())
    assert all(r["attempt"] == 1 for r in rows.values())


def test_node_env_model_version(svc):
    """router/agent nodes record the configured model."""
    r = {"id": "r", "kind": "tool", "ref": "sys:agent:router",
         "params": {"strategy": "rule",
                    "model": "glm-4.5-flash",
                    "routes": [{"name": "ok", "default": True}]},
         "in": [{"id": "input", "dtype": "any", "required": True}],
         "out": [{"id": "ok", "dtype": "any"},
                 {"id": "decision", "dtype": "dict"}],
         "ui": {"x": 0, "y": 0}}
    d = doc([data_node("a", 3), r], [edge("a.value", "r.input")])
    run = svc.cast_doc(d, "env2.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    rows = env(svc, run["id"], "r")
    assert rows[0]["model_version"] == "glm-4.5-flash"


def test_scope_paths_tagged(svc, tmp_path):
    """inputs inside a loop scope carry the scope_path."""
    body = doc([script_node("p", "@node\ndef f(x):\n"
                                 "    return {'out': x * 2}\n",
                            in_=[{"id": "x", "dtype": "int",
                                  "required": True}])], [])
    (tmp_path / "dbl.runbook").write_text(json.dumps(body))
    lp = {"id": "l1", "kind": "tool", "ref": "sys:blueprint:runbook",
          "params": {"path": "dbl.runbook",
                     "extra_inputs": [
                         {"kind": "socket", "name": "items",
                          "node": "p", "port": "x"}],
                     "loop": {"enabled": True, "source": "items",
                              "binds": [{"slot": "p.x", "name": ""}]}},
          "in": [{"id": "items", "dtype": "list", "required": True}],
          "out": [],
          "ui": {"x": 0, "y": 0}}
    src = data_node("src", [1, 2], ref="sys:data:list")
    src["out"] = [{"id": "value", "dtype": "list"}]
    d = doc([src, lp], [edge("src.value", "l1.items")])
    run = svc.cast_doc(d, "env3.runbook", ws_root=str(tmp_path))
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    rows = [r for r in inputs(svc, run["id"], "p")
            if r["scope_path"]]
    assert len(rows) == 2                     # one per loop iteration
    assert {r["source"] for r in rows} == {"injected"}


def test_blueprint_plugged_literal_value(svc, tmp_path):
    """A sys:data:* `value` is a param, not an in-port — but plugs_in
    + input_map socket still inject it: outer wire overrides the
    inner constant; unwired falls back to the body's own literal."""
    body = {"format": "sorcery-runbook", "format_version": 2,
            "name": "body", "nodes": [
        {"id": "lit", "kind": "tool", "ref": "sys:data:int",
         "params": {"value": 5},
         "in": [], "out": [{"id": "value", "dtype": "int"}],
         "ui": {"x": 0, "y": 0, "plugs_in": ["value"]}},
        {"id": "sq", "kind": "script", "ref": "sys:script:python",
         "params": {"code": "@node\ndef f(v):\n    return {\"out\": v*2}\n"},
         "in": [{"id": "v", "dtype": "int", "required": True}],
         "out": [{"id": "out", "dtype": "int"}], "ui": {"x": 0, "y": 0}}],
        "edges": [{"id": "e", "from": "lit.value", "to": "sq.v"}]}
    (tmp_path / "body.runbook").write_text(json.dumps(body))

    def outer(wired):
        bp = {"id": "bp", "kind": "tool", "ref": "sys:blueprint:runbook",
              "params": {"path": str(tmp_path / "body.runbook"),
                         "input_map": {"lit.value": {"kind": "socket"}},
                         "output_map": [{"name": "result", "node": "sq",
                                         "port": "out"}]},
              "in": [{"id": "lit.value", "dtype": "int"}],
              "out": [{"id": "result", "dtype": "int"}],
              "ui": {"x": 0, "y": 0}}
        echo = {"id": "echo", "kind": "script", "ref": "sys:script:python",
                "params": {"code": "@node\ndef f(x):\n    return {\"out\": x}\n"},
                "in": [{"id": "x", "dtype": "int", "required": True}],
                "out": [{"id": "out", "dtype": "int"}],
                "ui": {"x": 0, "y": 0}}
        nodes = [data_node("src", 9), bp, echo]
        edges = ([edge("src.value", "bp.lit.value")] if wired else []
                 ) + [edge("bp.result", "echo.x")]
        return doc(nodes, edges)

    run = svc.cast_doc(outer(True), "outer.runbook",
                       ws_root=str(tmp_path))
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "completed"
    out = {a["port_id"]: Path(a["path"]).read_text()
           for a in svc.artifacts.for_node(run["id"], "echo", "")}
    assert json.loads(out["out"]) == 18       # 9 * 2 — outer wire won

    run2 = svc.cast_doc(outer(False), "outer.runbook",
                        ws_root=str(tmp_path))
    agg2 = wait_terminal(svc, run2["id"])
    assert agg2["state"] == "completed"
    out2 = {a["port_id"]: Path(a["path"]).read_text()
            for a in svc.artifacts.for_node(run2["id"], "echo", "")}
    assert json.loads(out2["out"]) == 10      # 5 * 2 — body's own literal
