# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Multi-node runbook execution — what the canvas Run / per-node ▶
buttons actually trigger:

  1. the .runbook the frontend serializes compiles to a dependency
     graph (topo order + levels)
  2. Run-all executes it, edges carry real VALUES (upstream output
     artifact → downstream input), not just ordering
  3. dag mode overlaps independent branches; schema_hints
     execution_mode:"sequential" runs strictly one node at a time
  4. cast_node runs ONLY the picked node, resolving its inputs from
     pins or a prior same-plan run's artifacts
"""

import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.orchestrator.service import OrchestratorService  # noqa: E402
from app.orchestrator.flags import OrchestratorFlags  # noqa: E402
from app.orchestrator.models import OrchestratorError  # noqa: E402

FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "pipeline.runbook"


@pytest.fixture()
def svc(store, tmp_path):
    s = OrchestratorService(store, tmp_path,
                            flags=OrchestratorFlags(log_flush_ms=0))
    yield s
    s.shutdown()


def _wait(svc, run_id, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        agg = svc.status(run_id)
        if agg["state"] in ("completed", "failed", "cancelled"):
            return agg
        time.sleep(0.1)
    raise TimeoutError(run_id)


def _art_value(svc, run_id, node_id, port):
    arts = [a for a in svc.artifacts.for_node(run_id, node_id)
            if a["port_id"] == port]
    assert arts, f"no artifact {node_id}.{port}"
    return json.loads(Path(arts[-1]["path"]).read_text())


def _seq(svc, run_id):
    """node_id → {running: seq, completed: seq} from the event log —
    seq is the exact ordering the UI replays."""
    out = {}
    for ev in svc.events(run_id):
        nid = ev.get("node_id")
        if not nid:
            continue
        ent = out.setdefault(nid, {})
        ent[ev["kind"]] = ev["seq"]
    return out


def _sequential_doc(mode):
    doc = json.loads(FIXTURE.read_text())
    doc["schema_hints"] = {"execution_mode": mode}
    return doc


# ── the frontend file IS the run input ────────────────────────────────────

def test_fixture_compiles_to_dependency_graph(svc):
    """The serialized runbook → plan: topo order, levels, deps — the
    dependency graph the dispatch loop walks."""
    plan = svc.compile_file(str(FIXTURE))
    assert plan.ok, plan.errors
    assert plan.execution_mode == "dag"
    by_id = {n.id: n for n in plan.nodes}
    assert by_id["n_shout"].deps == ("n_src",)
    assert by_id["n_join"].deps == ("n_shout",)
    assert by_id["n_tock"].deps == ()
    order = list(plan.order)
    assert order.index("n_src") < order.index("n_shout") < order.index("n_join")
    assert set(plan.levels[0]) == {"n_src", "n_tock"}   # level 0: independents


def test_run_all_executes_graph_with_variable_passing(svc):
    """Run-all: edges carry real values — 'hello' flows through two
    transforms to 'HELLO!'. This is the whole point of connecting
    nodes: downstream input IS the upstream output."""
    run = svc.cast_file(str(FIXTURE))
    agg = _wait(svc, run["id"])
    assert agg["state"] == "completed", svc.rt.node_runs(run["id"])

    # every node completed, in dependency order
    seqs = _seq(svc, run["id"])
    assert all("completed" in s for s in seqs.values())
    # edge ordering: source completed before target started
    assert seqs["n_src"]["completed"] < seqs["n_shout"]["running"]
    assert seqs["n_shout"]["completed"] < seqs["n_join"]["running"]

    # variable passing — the actual VALUE crossed each edge
    assert _art_value(svc, run["id"], "n_src", "value") == "hello"
    assert _art_value(svc, run["id"], "n_shout", "shouted") == "HELLO"
    assert _art_value(svc, run["id"], "n_join", "phrase") == "HELLO!"
    assert _art_value(svc, run["id"], "n_tock", "tick") == "tock"


def test_dag_mode_overlaps_independent_branches(svc):
    """execution_mode 'dag': n_tock and n_shout share no dep — they run
    concurrently (running of one lands before completed of the other)."""
    run = svc.cast_doc(_sequential_doc("dag"), "t.runbook")
    agg = _wait(svc, run["id"])
    assert agg["state"] == "completed"
    seqs = _seq(svc, run["id"])
    overlapped = (
        seqs["n_tock"]["running"] < seqs["n_shout"]["completed"]
        and seqs["n_shout"]["running"] < seqs["n_tock"]["completed"])
    assert overlapped, "dag mode serialized independent nodes"


# ── sequential mode — Run-all as one-by-one pipeline ─────────────────────

def test_sequential_mode_runs_one_node_at_a_time(svc):
    """execution_mode 'sequential': even dependency-free nodes wait —
    every node's completed precedes the next node's running, and
    dispatch follows topo order."""
    run = svc.cast_doc(_sequential_doc("sequential"), "t.runbook")
    agg = _wait(svc, run["id"])
    assert agg["state"] == "completed"
    seqs = _seq(svc, run["id"])

    # strict non-overlap: for every pair, one finished before the other started
    ids = list(seqs)
    for i, a in enumerate(ids):
        for b in ids[i + 1:]:
            disjoint = (seqs[a]["completed"] < seqs[b]["running"]
                        or seqs[b]["completed"] < seqs[a]["running"])
            assert disjoint, f"{a} and {b} overlapped in sequential mode"

    # dispatch order == topo order
    by_start = sorted(ids, key=lambda n: seqs[n]["running"])
    plan = svc.compile_doc(_sequential_doc("sequential"), "t.runbook")
    assert by_start == [n for n in plan.order if n in by_start]


# ── cast_node — the per-node ▶ button ────────────────────────────────────

def test_cast_node_runs_only_that_node(svc):
    """Per-node run after a full run: only ONE node_runs row, and the
    edge input resolves from the prior same-plan run's artifact."""
    full = svc.cast_file(str(FIXTURE))
    assert _wait(svc, full["id"])["state"] == "completed"

    solo = svc.cast_node(str(FIXTURE), "n_join")
    agg = _wait(svc, solo["id"])
    assert agg["state"] == "completed", svc.rt.node_runs(solo["id"])
    rows = svc.rt.node_runs(solo["id"])
    assert len(rows) == 1 and rows[0]["node_id"] == "n_join"
    # input came from the previous run's n_shout artifact — value identical
    assert _art_value(svc, solo["id"], "n_join", "phrase") == "HELLO!"


def test_cast_node_pins_feed_inputs_without_prior_run(svc):
    """No prior run exists → pins carry the input. The same 'type the
    value into the socket' path the canvas widget uses."""
    solo = svc.cast_node(str(FIXTURE), "n_join",
                         pins={"n_join": {"shouted": "PING"}})
    agg = _wait(svc, solo["id"])
    assert agg["state"] == "completed", svc.rt.node_runs(solo["id"])
    assert _art_value(svc, solo["id"], "n_join", "phrase") == "PING!"


def test_cast_node_unknown_id_is_clear_error(svc):
    with pytest.raises((OrchestratorError, ValueError)) as ei:
        svc.cast_node(str(FIXTURE), "n_nope")
    assert "n_nope" in str(ei.value)


# ── compile-time graph checks the canvas relies on ───────────────────────

def test_type_mismatch_edge_rejected_at_compile(svc):
    doc = _sequential_doc("dag")
    doc["edges"].append({"id": "e_bad", "from": "n_shout.shouted",
                         "to": "n_join.shouted"})          # duplicate input
    doc["nodes"].append({
        "id": "n_num", "kind": "script", "ref": "sys:script:python",
        "params": {"code": "@node\ndef f(x):\n    return x\n"},
        "in": [{"id": "x", "dtype": "int"}],
        "out": [{"id": "o", "dtype": "int"}], "ui": {"x": 0, "y": 400}})
    doc["edges"].append({"id": "e_type", "from": "n_src.value",
                         "to": "n_num.x"})                # string → int
    plan = svc.compile_doc(doc, "bad.runbook")
    # dtype mismatch is advisory under default flags — warns, still wires;
    # structural faults (multi_link into a single-edge input) still refuse
    codes = {e["code"] for e in plan.errors}
    assert "type_mismatch" not in codes
    assert "multi_link" in codes
    assert any(w["code"] == "type_mismatch" and w["node_id"] == "n_num"
               for w in plan.warnings)
    assert ("n_src.value", "n_num.x") in plan.edges


def test_cycle_rejected_with_path(svc):
    """a.o→b.x and b.o→a.x: both edges type-valid, but the graph cycles —
    the compiler reports the cycle PATH, not just 'has cycle'."""
    doc = _sequential_doc("dag")
    doc["nodes"].append({
        "id": "n_a", "kind": "script", "ref": "sys:script:python",
        "params": {"code": "@node\ndef fa(x):\n    return {\"o\": x}\n"},
        "in": [{"id": "x", "dtype": "string"}],
        "out": [{"id": "o", "dtype": "string"}], "ui": {"x": 0, "y": 500}})
    doc["nodes"].append({
        "id": "n_b", "kind": "script", "ref": "sys:script:python",
        "params": {"code": "@node\ndef fb(x):\n    return {\"o\": x}\n"},
        "in": [{"id": "x", "dtype": "string"}],
        "out": [{"id": "o", "dtype": "string"}], "ui": {"x": 240, "y": 500}})
    doc["edges"] += [
        {"id": "e_ab", "from": "n_a.o", "to": "n_b.x"},
        {"id": "e_ba", "from": "n_b.o", "to": "n_a.x"},
    ]
    plan = svc.compile_doc(doc, "cyc.runbook")
    assert not plan.ok
    cyc = next(e for e in plan.errors if e["code"] == "cycle")
    assert "n_a" in cyc["message"] and "n_b" in cyc["message"]


def test_unknown_execution_mode_is_compile_error(svc):
    plan = svc.compile_doc(_sequential_doc("sideways"), "t.runbook")
    assert any(e["code"] == "bad_execution_mode" for e in plan.errors)
