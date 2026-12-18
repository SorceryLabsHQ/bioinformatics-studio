# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""cast_from — re-run `from` a node downstream (ROUTER_AND_OPTIMIZER §8).

The mirror of cast_node: sub-plan = descendants(from) ∪ {from},
boundary inputs resolve through the ancestor chain, overrides travel
as pins, trigger_detail='from:<id>'.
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


# a → b → c → d, where b has a tunable 'mult' port (unwired, param-covered)
def chain_doc():
    return doc([
        script_node("a", "@node\ndef f():\n    return {'out': 1}\n"),
        script_node("b", "@node\ndef f(v, mult):\n"
                         "    return {'out': v * mult}\n",
                    in_=[{"id": "v", "dtype": "int", "required": True},
                         {"id": "mult", "dtype": "int"}],
                    params={"code": "@node\ndef f(v, mult):\n"
                                    "    return {'out': v * mult}\n",
                            "mult": 2}),
        script_node("c", "@node\ndef f(v):\n    return {'out': v * 10}\n",
                    in_=[{"id": "v", "dtype": "int", "required": True}]),
        script_node("d", "@node\ndef f(v):\n    return {'out': v}\n",
                    in_=[{"id": "v", "dtype": "int", "required": True}]),
    ], [edge("a.out", "b.v"), edge("b.out", "c.v"), edge("c.out", "d.v")])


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


def art_body(svc, run_id, node_id, port="out"):
    row = svc.rt.store.read_one(
        "SELECT path FROM artifacts WHERE run_id=? AND node_id=? "
        "AND port_id=? ORDER BY created_at DESC LIMIT 1",
        (run_id, node_id, port))
    assert row, f"no artifact {node_id}.{port} in {run_id}"
    return json.loads(Path(row["path"]).read_text())


def test_downstream_only_reruns(svc):
    """cast_from 'b' re-executes b,c,d — 'a' is upstream of the cone
    boundary and only feeds b via the resume chain."""
    d = chain_doc()
    run1 = svc.cast_doc(d, "cf.runbook")
    assert wait_terminal(svc, run1["id"])["state"] == "completed"
    assert art_body(svc, run1["id"], "d") == 20        # (1*2)*10

    run2 = svc.cast_from_doc(d, "b", "cf.runbook",
                             resume_from=[run1["id"]])
    agg = wait_terminal(svc, run2["id"])
    assert agg["state"] == "completed"

    ran = {r["node_id"] for r in svc.rt.node_runs(run2["id"])}
    assert ran == {"b", "c", "d"}                    # a never re-ran
    assert svc.rt.get_run(run2["id"])["trigger_detail"] == "from:b"

    # b's boundary input came from the parent run
    b_in = svc.rt.node_inputs(run2["id"], "b")
    assert {r["port_id"] for r in b_in} == {"v", "mult"}
    v_row = next(r for r in b_in if r["port_id"] == "v")
    assert v_row["source"] == "resume" and v_row["src_run_id"] == run1["id"]

    # downstream consumed THIS run's artifacts, not the parent's
    c_in = svc.rt.node_inputs(run2["id"], "c")
    assert c_in[0]["source"] == "artifact"
    assert c_in[0]["src_run_id"] == run2["id"]
    assert art_body(svc, run2["id"], "d") == 20


def test_overrides_travel_as_pins(svc):
    """the controller's overrides are pins on tunable (unwired) ports."""
    d = chain_doc()
    run1 = svc.cast_doc(d, "cf2.runbook")
    wait_terminal(svc, run1["id"])
    assert art_body(svc, run1["id"], "d") == 20

    run2 = svc.cast_from_doc(d, "b", "cf2.runbook",
                             pins={"b": {"mult": 5}},
                             resume_from=[run1["id"]])
    assert wait_terminal(svc, run2["id"])["state"] == "completed"
    assert art_body(svc, run2["id"], "d") == 50      # (1*5)*10

    pin = svc.rt.node_inputs(run2["id"], "b")
    assert next(r for r in pin if r["port_id"] == "mult")["source"] == "pin"


def test_depth2_chain(svc):
    """run3 = cast_from 'c' — 'b' lives only in run2, not run1's
    downstream view: the chain [run2, run1] picks the nearest hit."""
    d = chain_doc()
    run1 = svc.cast_doc(d, "cf3.runbook")
    wait_terminal(svc, run1["id"])
    run2 = svc.cast_from_doc(d, "b", "cf3.runbook",
                             resume_from=[run1["id"]])
    wait_terminal(svc, run2["id"])

    run3 = svc.cast_from_doc(d, "c", "cf3.runbook",
                             resume_from=[run2["id"], run1["id"]])
    assert wait_terminal(svc, run3["id"])["state"] == "completed"
    c_in = svc.rt.node_inputs(run3["id"], "c")
    assert c_in[0]["source"] == "resume" and c_in[0]["src_run_id"] == run2["id"]
    assert svc.rt.get_state(run3["id"], "resume_chain") == [
        run2["id"], run1["id"]]


def test_from_leaf_reruns_itself_only(svc):
    d = chain_doc()
    run1 = svc.cast_doc(d, "cf4.runbook")
    wait_terminal(svc, run1["id"])
    run2 = svc.cast_from_doc(d, "d", "cf4.runbook",
                             resume_from=[run1["id"]])
    assert wait_terminal(svc, run2["id"])["state"] == "completed"
    ran = {r["node_id"] for r in svc.rt.node_runs(run2["id"])}
    assert ran == {"d"}


def test_no_ancestor_fails_cleanly(svc):
    """no resume chain and no prior run → the boundary input is simply
    unbound; the node fails, nothing is invented."""
    d = chain_doc()
    run = svc.cast_from_doc(d, "b", "cf5.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["state"] == "failed"


def test_unknown_from_node_raises(svc):
    with pytest.raises(ValueError, match="no node"):
        svc.cast_from_doc(chain_doc(), "nope", "cf6.runbook")


def test_param_pin_reemits_data_node(svc):
    """A pin landing on a sys:data node's `value` PARAM: the child
    reruns `from` the data node itself, it re-emits the pinned literal,
    downstream consumes it, provenance records source='pin' — and the
    parent's artifact (the original molecule) is untouched."""
    d = doc([
        {"id": "mol", "kind": "tool", "ref": "sys:data:string",
         "params": {"value": "CCO"},
         "in": [], "out": [{"id": "value", "dtype": "string"}],
         "ui": {"x": 0, "y": 0}},
        script_node("b", "@node\ndef f(v):\n    return {'out': v + '!'}\n",
                    in_=[{"id": "v", "dtype": "string",
                          "required": True}]),
    ], [edge("mol.value", "b.v")])

    run1 = svc.cast_doc(d, "pp.runbook")
    assert wait_terminal(svc, run1["id"])["state"] == "completed"
    assert art_body(svc, run1["id"], "mol", "value") == "CCO"

    run2 = svc.cast_from_doc(d, "mol", "pp.runbook",
                             pins={"mol": {"value": "c1ccncc1"}},
                             resume_from=[run1["id"]])
    assert wait_terminal(svc, run2["id"])["state"] == "completed"
    # the 'from' node re-emitted the pin; the wired consumer saw it
    assert art_body(svc, run2["id"], "mol", "value") == "c1ccncc1"
    assert art_body(svc, run2["id"], "b") == "c1ccncc1!"
    # provenance: the pin is recorded like a port pin
    mol_in = svc.rt.node_inputs(run2["id"], "mol")
    assert any(r["port_id"] == "value" and r["source"] == "pin"
               for r in mol_in)
    # and the original run's molecule never moved
    assert art_body(svc, run1["id"], "mol", "value") == "CCO"
