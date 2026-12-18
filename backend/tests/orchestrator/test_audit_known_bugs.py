# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Executable orchestrator audit — problems/campaign_nodes/AUDIT_orchestrator_backend.md.

Every test asserts the CORRECT behaviour and is marked xfail(strict=True):
the suite stays green while the bug exists, and the moment a fix lands the
test XPASSes → strict mode fails the run → delete the marker (the test then
becomes the regression guard). IDs (O-nn) match the audit doc.
"""

import json
import random
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.orchestrator import nbk
from app.orchestrator.bp_exec import BlueprintExecMixin, _gate_rule_eval
from app.orchestrator.compiler import Compiler
from app.orchestrator.flags import OrchestratorFlags
from app.orchestrator.plan import _tunable_typecheck
from app.orchestrator.runtime.artifacts import ArtifactStore
from app.orchestrator.runtime.logs import LogBuffer
from app.orchestrator.runtime.store import RuntimeStore
from app.orchestrator.search import evolutionary
from app.orchestrator.service import OrchestratorService
from app.orchestrator.supervisor import _wired_scalar


def _bug(oid: str, why: str):
    return pytest.mark.xfail(strict=True, reason=f"{oid}: {why}")


def _doc(nodes, edges):
    return {"format": "sorcery-runbook", "format_version": 2, "name": "t",
            "nodes": nodes, "edges": edges}


def test_O01_dedup_does_not_alias_artifacts_across_runs(store, tmp_path):
    arts = ArtifactStore(store, tmp_path / "art")
    rt = RuntimeStore(store)
    ra = rt.open_run("a.runbook", "h")["id"]
    rb = rt.open_run("b.runbook", "h")["id"]
    for rid in (ra, rb):
        t = tmp_path / f"{rid}.tmp"
        t.write_text("ORIGINAL")
        arts.commit(rid, "n", "p", t, dtype="file")
    pa = Path(arts.for_node(ra, "n")[0]["path"])
    pb = Path(arts.for_node(rb, "n")[0]["path"])
    with open(pa, "a") as f:
        f.write("-MUTATED")
    assert pb.read_text() == "ORIGINAL"


def test_O02_gate_rule_thresholds_zero_and_one_stay_numeric():
    assert _gate_rule_eval("gt", 5, False, 1) is True
    assert _gate_rule_eval("ge", 0.5, False, 1) is False
    assert _gate_rule_eval("gt", -3, False, 0) is False
    assert _gate_rule_eval("is", 5, False, 1) is False
    assert _gate_rule_eval("lt", 0.5, False, 1) is True


def _router_doc(with_edge: bool):
    nodes = [
        {"id": "src", "kind": "tool", "ref": "sys:data:int",
         "params": {"value": 1}, "in": [],
         "out": [{"id": "value", "dtype": "int"}]},
        {"id": "r", "kind": "tool", "ref": "sys:agent:router",
         "params": {"strategy": "rule",
                    "routes": [{"name": "a", "node": "t", "default": True}]},
         "in": [{"id": "input", "dtype": "any"}], "out": []},
        {"id": "t", "kind": "script", "ref": "sys:script:python",
         "params": {"code": "x = 1"},
         "in": [{"id": "args", "dtype": "any"}] if with_edge else [],
         "out": [{"id": "x", "dtype": "any"}]},
    ]
    edges = [{"id": "e1", "from": "src.value", "to": "r.input"}]
    if with_edge:
        edges.append({"id": "e2", "from": "r.a", "to": "t.args"})
    return _doc(nodes, edges)


def test_O03a_route_node_plus_edge_is_not_a_cycle():
    assert Compiler().compile(_router_doc(True)).ok


def test_O03b_route_target_is_not_scheduled_before_router():
    plan = Compiler().compile(_router_doc(False))
    assert plan.ok
    assert list(plan.order).index("r") < list(plan.order).index("t")


@_bug("O-04", "no timer flush — tail lines wait for the next write (logs.py:88-121)")
def test_O04_logbuffer_flushes_tail_when_node_goes_silent(store, tmp_path):
    rt = RuntimeStore(store)
    rid = rt.open_run("a.runbook", "h", node_ids=[{"id": "a"}])["id"]
    buf = LogBuffer(rt.events, rid, "a", tmp_path / "stdout.log",
                    flush_ms=400)
    time.sleep(0.45)
    buf.write("first\n"); buf.maybe_flush()
    buf.write("second\n"); buf.maybe_flush()
    time.sleep(1.5)
    texts = [e["payload"]["text"] for e in rt.events.replay(rid)
             if e["kind"] == "log"]
    try:
        assert any("second" in t for t in texts)
    finally:
        buf.close()


@_bug("O-06", "snapshot() folds only the first 10k events (events.py:75,99)")
def test_O06_snapshot_is_not_truncated_at_10k_events(store):
    rt = RuntimeStore(store)
    rid = rt.open_run("a.runbook", "h", node_ids=[{"id": "a"}])["id"]
    for i in range(10_100):
        rt.events.append(rid, "log", node_id="a", payload={"text": str(i)})
    rt.transition_run(rid, "running")
    assert rt.events.snapshot(rid)["run_status"] == "running"


def test_O07_recover_interrupted_is_replayable(store):
    rt = RuntimeStore(store)
    rid = rt.open_run("a.runbook", "h", node_ids=[{"id": "a"}])["id"]
    rt.transition_run(rid, "running")
    rt.transition_node(rid, "a", "running")
    rt.recover_interrupted()
    snap = rt.events.snapshot(rid)
    assert snap["run_status"] == "interrupted"
    assert snap["nodes"]["a"]["status"] == "cancelled"


def test_O09_delete_run_leaves_no_orphans(store):
    rt = RuntimeStore(store)
    rid = rt.open_run("a.runbook", "h", node_ids=[{"id": "a"}])["id"]
    rt.loop_item_set(rid, "L", 0, status="ok")
    rt.gate_create(rid, "g", message="m")
    rt.record_node_input(rid, "a", port_id="p", source="param")
    rt.record_node_env(rid, "a")
    rt.set_state(rid, "k", 1)
    rt.run_metric_add(rid, "a", name="m", value=1.0)
    rt.delete_run(rid)
    left = {}
    for tbl in ("loop_items", "gate_requests", "node_inputs", "node_env",
                "run_state", "run_metrics"):
        n = store.read_one(f"SELECT COUNT(*) AS n FROM {tbl} WHERE run_id=?",
                           (rid,))["n"]
        if n:
            left[tbl] = n
    assert not left


@_bug("O-10", "Write Output copies the JSON artifact (quoted) and never commits its declared `path` port (supervisor.py:1641-1657)")
def test_O10_io_write_writes_plain_text_and_commits_path(store, tmp_path):
    svc = OrchestratorService(store, tmp_path,
                              flags=OrchestratorFlags(log_flush_ms=0))
    try:
        target = tmp_path / "out.txt"
        d = _doc([
            {"id": "s", "kind": "tool", "ref": "sys:data:string",
             "params": {"value": "hi"}, "in": [],
             "out": [{"id": "value", "dtype": "string"}]},
            {"id": "w", "kind": "tool", "ref": "sys:io:write",
             "params": {"path": str(target)},
             "in": [{"id": "data", "dtype": "any"}],
             "out": [{"id": "path", "dtype": "file"}]},
        ], [{"id": "e", "from": "s.value", "to": "w.data"}])
        run = svc.cast_doc(d, "t.runbook")
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and svc.status(
                run["id"])["state"] not in ("completed", "failed"):
            time.sleep(0.05)
        ports = {a["port_id"] for a in svc.artifacts.for_node(run["id"], "w")}
        assert target.read_text() == "hi" and "path" in ports
    finally:
        svc.shutdown()


@_bug("O-12", "_node_status_map ignores scope_path (bp_exec.py:1969-1977)")
def test_O12_notebook_status_map_respects_scope(store):
    rt = RuntimeStore(store)
    rid = rt.open_run("a.runbook", "h")["id"]
    rt.transition_node(rid, "x", "running", scope_path="L[0]")
    rt.transition_node(rid, "x", "completed", scope_path="L[0]")
    rt.transition_node(rid, "x", "running", scope_path="L[1]")
    rt.transition_node(rid, "x", "failed", scope_path="L[1]")
    got = BlueprintExecMixin._node_status_map(SimpleNamespace(rt=rt), rid,
                                              "L[0]")
    assert got.get("x") == "completed"


@_bug("O-13", "BlueprintFlattener._cache never invalidates (blueprint.py:41,173)")
def test_O13_blueprint_edit_is_picked_up_without_restart():
    def bp(inner_id):
        return {"format": "sorcery-blueprint", "format_version": 2,
                "nodes": [{"id": inner_id, "kind": "tool",
                           "ref": "sys:data:int", "params": {"value": 1},
                           "in": [], "out": [{"id": "value", "dtype": "int"}]}],
                "edges": [], "interface": {"in": [], "out": []}}
    state = {"v": "a"}
    comp = Compiler(resolve_blueprint=lambda ref: bp(state["v"])
                    if ref == "mybp@1" else None)
    outer = _doc([{"id": "b", "kind": "tool", "ref": "mybp@1",
                   "params": {}, "in": [], "out": []}], [])
    first = {n.id for n in comp.compile(outer).nodes}
    state["v"] = "z"
    second = {n.id for n in comp.compile(outer).nodes}
    assert first == {"b/a"} and second == {"b/z"}


@_bug("O-14", "unparsable .nbk is replaced with no backup (nbk.py:143-152)")
def test_O14_corrupt_nbk_is_preserved(tmp_path):
    p = tmp_path / "j.nbk"
    p.write_text("{partial-write: IMPORTANT USER CONTENT")
    nbk.write_blocks(p, [nbk.para("x")], title="t", fresh=False)
    assert [f for f in tmp_path.iterdir()
            if "IMPORTANT USER CONTENT" in f.read_text(errors="ignore")]


@_bug("O-15", "evolutionary mutates int ranges into floats; the verdict validator then rejects them (search.py:106-114, plan.py:247)")
def test_O15_evolutionary_proposes_ints_for_int_tunables():
    tun = [{"target": "a.n", "min": 1, "max": 10, "type": "int"}]
    hist = [{"overrides": {"a.n": 3}, "score": 1.0}]
    cand = evolutionary(tun, hist, {"goal": "max"}, random.Random(2))
    assert _tunable_typecheck("a.n", cand["a.n"], tun[0]) is None


@_bug("O-16", "kernel env cap — orchestrator now caps/skips SORCERY_IN_* "
      "(flags.max_env_inline_bytes) so it never reaches this platform limit")
def test_O16_big_inline_values_do_not_break_spawn():
    subprocess.run(["true"], env={"SORCERY_IN_X": "x" * 3_000_000},
                   check=True)


@_bug("O-17", "retried port commits leave duplicate artifact rows (artifacts.py:77-85)")
def test_O17_for_node_has_one_row_per_port_after_retry(store, tmp_path):
    arts = ArtifactStore(store, tmp_path / "art")
    rt = RuntimeStore(store)
    rid = rt.open_run("a.runbook", "h")["id"]
    for body in ("v1", "v2"):
        t = tmp_path / "t.tmp"
        t.write_text(body)
        arts.commit(rid, "n", "p", t, dtype="file")
    assert len(arts.for_node(rid, "n")) == 1


@_bug("O-18", "a pin's artifact envelope can read any JSON path (supervisor.py:129-144)")
def test_O18_wired_scalar_confines_artifact_reads(tmp_path):
    secret = tmp_path / "secret.json"
    secret.write_text(json.dumps({"api_key": "SHOULD-NOT-LEAK"}))
    assert _wired_scalar({"kind": "artifact", "format": "json",
                          "path": str(secret)}) is None
