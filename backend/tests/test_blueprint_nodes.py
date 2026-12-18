# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Blueprint family — Loop / Blueprint / Gate / Notebook end-to-end.

The matrix the production plan demands:
  loop    — sequential, parallel xargs, stop/continue, ordered results,
            manifest rows, batch_size, caps, scope isolation
  bp      — standalone execution, definition-carrier skip, input/output
            maps, iface item_slot
  gate    — wait, approve, wired/unwired reject, feedback, idempotent
            resolve, timeout abort/continue, join-over-branches
  notebook— append / replace-once / stamp naming, captures, failure
            capture via when:always, path confinement, external-write
            conflict sibling
  compiler— implicit tag deps + cycles, param validation, body-hash fold
"""

import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.orchestrator.flags import OrchestratorFlags          # noqa: E402
from app.orchestrator.service import OrchestratorService      # noqa: E402
from _auth_util import login_as as _login


# -- builders ---------------------------------------------------------------

def _doc(nodes, edges):
    return {"format": "sorcery-runbook", "format_version": 2,
            "name": "t", "nodes": nodes, "edges": edges}


def _edge(frm, to):
    return {"id": f"e_{frm}_{to}".replace(".", "_"),
            "from": frm, "to": to}


def _data(nid, val, dtype="int"):
    return {"id": nid, "kind": "tool", "ref": f"sys:data:{dtype}",
            "params": {"value": val}, "in": [],
            "out": [{"id": "value", "dtype": dtype}],
            "ui": {"x": 0, "y": 0}}


def _script(nid, code, in_=None, out=None, dtype="int"):
    return {"id": nid, "kind": "script", "ref": "sys:script:python",
            "params": {"code": code}, "in": in_ or [],
            "out": out or [{"id": "out", "dtype": dtype}],
            "ui": {"x": 0, "y": 0}}


def _bp(nid, path, input_map=None, output_map=None, extra=None,
        ins=None):
    # socket-kind input_map entries wire into in-ports named by the
    # SLOT id ("sq.x") — same convention the frontend serializes
    ins = ins if ins is not None else [
        s for s, m in (input_map or {}).items()
        if (m or {}).get("kind", "socket") == "socket"]
    outs = [{"id": m["name"], "dtype": m.get("dtype", "any")}
            for m in (output_map or [])]
    return {"id": nid, "kind": "tool", "ref": "sys:blueprint:runbook",
            "params": {"path": path, "input_map": input_map or {},
                       "output_map": output_map or [],
                       "extra_inputs": extra or []},
            "in": [{"id": s, "dtype": "any"} for s in ins],
            "out": outs,
            "ui": {"x": 0, "y": 0}}


def _gate(nid, **params):
    return {"id": nid, "kind": "tool", "ref": "sys:blueprint:gate",
            "params": params,
            "in": [{"id": "in", "dtype": "any", "required": True}],
            "out": [{"id": "approved", "dtype": "any"},
                    {"id": "rejected", "dtype": "any"},
                    {"id": "feedback", "dtype": "string"}],
            "ui": {"x": 0, "y": 0}}


def _nb(nid, path, captures=None, **params):
    return {"id": nid, "kind": "tool", "ref": "sys:blueprint:notebook",
            "params": {"path": path, "captures": captures or [],
                       **params},
            "in": [{"id": "in", "dtype": "any"}],
            "out": [{"id": "path", "dtype": "string"}],
            "ui": {"x": 0, "y": 0}}


SQUARE_BODY = {
    "format": "sorcery-runbook", "format_version": 2, "name": "sq",
    "nodes": [_script("sq", "@node\ndef f(x):\n"
                           "    return {'out': x * x}\n",
                      in_=[{"id": "x", "dtype": "int", "required": True}])],
    "edges": [],
}

PASS_BODY = {
    "format": "sorcery-runbook", "format_version": 2, "name": "pass",
    "nodes": [_script("p", "@node\ndef f(x):\n"
                          "    return {'out': x}\n",
                      in_=[{"id": "x", "dtype": "any", "required": True}])],
    "edges": [],
}

FLIP_BODY = {
    # deterministic per-item failure: even ok, odd raises
    "format": "sorcery-runbook", "format_version": 2, "name": "flip",
    "nodes": [_script("p", "@node\ndef f(x):\n"
                          "    if x % 2:\n"
                          "        raise SystemExit(2)\n"
                          "    return {'out': x}\n",
                      in_=[{"id": "x", "dtype": "int", "required": True}])],
    "edges": [],
}


def _write_body(tmp_path, name, doc):
    p = tmp_path / name
    p.write_text(json.dumps(doc))
    return name


@pytest.fixture()
def ws(tmp_path):
    d = tmp_path / "ws"
    d.mkdir()
    return d


@pytest.fixture()
def svc(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path / "data",
        flags=OrchestratorFlags(max_parallel_nodes=8, log_flush_ms=0,
                                gate_poll_s=0.05))
    yield s
    s.shutdown()


def _wait(svc, run_id, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        st = svc.status(run_id)["state"]
        if st in ("completed", "failed", "cancelled", "interrupted"):
            return st
        time.sleep(0.05)
    raise TimeoutError(f"run {run_id} stuck at {st}")


def _wait_gate(svc, run_id, node_id, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for g in svc.rt.gates_for_run(run_id):
            if g["node_id"] == node_id and g["status"] == "pending":
                return g
        time.sleep(0.05)
    raise TimeoutError(f"gate {node_id} never went pending")


def _wait_log(svc, run_id, node_id, pred, timeout=15):
    """the gate row lands before its rule-report lines — poll the node
    log until the expected text appears instead of reading once"""
    deadline = time.monotonic() + timeout
    lines: list = []
    while time.monotonic() < deadline:
        try:
            lines = svc.node_logs(run_id, node_id)["lines"]
        except Exception:
            lines = []
        if pred(lines):
            return lines
        time.sleep(0.05)
    return lines


def _cast(svc, doc, ws):
    run = svc.cast_doc(doc, "t.runbook", ws_root=str(ws))
    return run["id"]


def _results(svc, run_id, loop_id="l1"):
    art = svc.artifacts.for_node(run_id, loop_id, "")
    res = next(a for a in art if a["port_id"] == "results")
    return json.loads(Path(res["path"]).read_text())


# ============================================================================
# LOOP
# ============================================================================


# ============================================================================
# BLUEPRINT (standalone + as loop body)
# ============================================================================

# item → tail ← slow : `tail` waits on a fast node AND a slow one. The slow
# node is the last task in flight and finishes during a scheduler pass that
# dispatched nothing — the scoped scheduler used to quit right there and
# sweep `tail` to "skipped" while the loop reported every item ok.
DIAMOND_TAIL_BODY = {
    "format": "sorcery-runbook", "format_version": 2, "name": "dt",
    "nodes": [
        _script("item", "@node\ndef f(x):\n    return {'out': x}\n",
                in_=[{"id": "x", "dtype": "int", "required": True}]),
        _script("slow", "@node\ndef f():\n    import time\n"
                        "    time.sleep(0.7)\n    return {'out': 100}\n"),
        _script("tail", "@node\ndef f(a, b):\n    return {'out': a + b}\n",
                in_=[{"id": "a", "dtype": "int"},
                     {"id": "b", "dtype": "int"}]),
    ],
    "edges": [_edge("item.out", "tail.a"), _edge("slow.out", "tail.b")],
}


class TestBlueprint:
    def test_standalone_output_map(self, svc, ws):
        """A blueprint with a mapped output wired downstream executes
        its body and surfaces the value on the socket."""
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        doc = _doc(
            [_data("src", 7),
             _bp("bp", "sq.runbook",
                 input_map={"sq.x": {"kind": "socket"}},
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}]),
             _script("sink", "@node\ndef f(v):\n"
                            "    return {'out': v + 1}\n",
                     in_=[{"id": "v", "dtype": "int",
                           "required": True}])],
            [_edge("src.value", "bp.sq.x"),      # feeds sq.x via map
             _edge("bp.out", "sink.v")])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        arts = svc.artifacts.for_node(rid, "sink", "")
        assert json.loads(Path(arts[0]["path"]).read_text()) == 50

    def test_iface_slot_unmapped_is_implicit_socket(self, svc, ws):
        """An iface input absent from input_map behaves as `socket` —
        the canvas renders exactly that default, so a wired edge must
        reach the inner port even with an empty map."""
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 ins=["sq.x"])
        bp["params"]["iface"] = {
            "inputs": [{"slot": "sq.x", "node": "sq", "title": "sq",
                        "port": "x", "dtype": "int", "required": True}],
            "outs": []}
        doc = _doc(
            [_data("src", 7), bp,
             _script("sink", "@node\ndef f(v):\n"
                            "    return {'out': v + 1}\n",
                     in_=[{"id": "v", "dtype": "int",
                           "required": True}])],
            [_edge("src.value", "bp.sq.x"),
             _edge("bp.out", "sink.v")])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        arts = svc.artifacts.for_node(rid, "sink", "")
        assert json.loads(Path(arts[0]["path"]).read_text()) == 50

    def test_hidden_iface_slot_stays_unbound(self, svc, ws):
        """A hidden slot is NOT implicitly fed — the body's own
        default wins even when a stale edge targets the old socket."""
        body = {"format": "sorcery-runbook", "format_version": 2,
                "name": "add",
                "nodes": [_script("s",
                                  "@node\ndef f(a, b=100):\n"
                                  "    return {'out': a + b}\n",
                                  in_=[{"id": "a", "dtype": "int",
                                        "required": True},
                                       {"id": "b", "dtype": "int"}])],
                "edges": []}
        _write_body(ws, "add.runbook", body)
        bp = _bp("bp", "add.runbook",
                 output_map=[{"name": "out", "node": "s",
                              "port": "out"}],
                 ins=["s.a", "s.b"])
        bp["params"]["iface"] = {
            "inputs": [
                {"slot": "s.a", "node": "s", "title": "s",
                 "port": "a", "dtype": "int", "required": True},
                {"slot": "s.b", "node": "s", "title": "s",
                 "port": "b", "dtype": "int", "required": False}],
            "outs": []}
        bp["params"]["hidden_inputs"] = ["s.b"]
        doc = _doc(
            [_data("src", 5), _data("stale", 999), bp,
             _script("sink", "@node\ndef f(v):\n"
                            "    return {'out': v}\n",
                     in_=[{"id": "v", "dtype": "int",
                           "required": True}])],
            [_edge("src.value", "bp.s.a"),
             _edge("stale.value", "bp.s.b"),   # stale edge — no socket
             _edge("bp.out", "sink.v")])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        arts = svc.artifacts.for_node(rid, "sink", "")
        assert json.loads(Path(arts[0]["path"]).read_text()) == 105


    def test_const_input_map(self, svc, ws):
        body = {"format": "sorcery-runbook", "format_version": 2,
                "name": "add",
                "nodes": [_script("s",
                                  "@node\ndef f(a, b):\n"
                                  "    return {'out': a * 10 + b}\n",
                                  in_=[{"id": "a", "dtype": "int",
                                        "required": True},
                                       {"id": "b", "dtype": "int",
                                        "required": True}])],
                "edges": []}
        _write_body(ws, "add.runbook", body)
        doc = _doc(
            [_data("src", 5),
             _bp("bp", "add.runbook",
                 input_map={"s.a": {"kind": "socket"},
                            "s.b": {"kind": "const", "value": 3}},
                 output_map=[{"name": "out", "node": "s",
                              "port": "out"}]),
             _script("sink", "@node\ndef f(v):\n"
                            "    return {'out': v}\n",
                     in_=[{"id": "v", "dtype": "int",
                           "required": True}])],
            [_edge("src.value", "bp.s.a"),       # slot-named socket
             _edge("bp.out", "sink.v")])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        arts = svc.artifacts.for_node(rid, "sink", "")
        assert json.loads(Path(arts[0]["path"]).read_text()) == 53


# ============================================================================
# GATE
# ============================================================================

class TestGate:
    def _doc_with_gate(self, downstream_wired=True, **gp):
        nodes = [
            _data("src", 42),
            _gate("g1", **gp),
            _script("ok_path", "@node\ndef f(v):\n"
                              "    return {'out': v}\n",
                    in_=[{"id": "v", "dtype": "any", "required": True}]),
        ]
        edges = [_edge("src.value", "g1.in"),
                 _edge("g1.approved", "ok_path.v")]
        if downstream_wired:
            nodes.append(
                _script("no_path", "@node\ndef f(v):\n"
                                  "    return {'out': 0}\n",
                        in_=[{"id": "v", "dtype": "any",
                              "required": True}]))
            edges.append(_edge("g1.rejected", "no_path.v"))
        return _doc(nodes, edges)

    def test_approve_flows_to_approved_branch(self, svc, ws):
        rid = _cast(svc, self._doc_with_gate(), ws)
        g = _wait_gate(svc, rid, "g1")
        row = svc.resolve_gate(rid, "g1", g["id"],
                               decision="approved", by="reviewer",
                               comment="looks good")
        assert row["status"] == "approved"
        assert _wait(svc, rid) == "completed"
        statuses = {r["node_id"]: r["status"]
                    for r in svc.rt.node_runs(rid)}
        assert statuses["ok_path"] == "completed"
        assert statuses["no_path"] == "skipped"   # dead branch
        arts = svc.artifacts.for_node(rid, "ok_path", "")
        assert json.loads(Path(arts[0]["path"]).read_text()) == 42

    def test_reject_flows_to_rejected_branch(self, svc, ws):
        rid = _cast(svc, self._doc_with_gate(), ws)
        g = _wait_gate(svc, rid, "g1")
        svc.resolve_gate(rid, "g1", g["id"], decision="rejected",
                         by="reviewer", comment="bad data")
        assert _wait(svc, rid) == "completed"
        statuses = {r["node_id"]: r["status"]
                    for r in svc.rt.node_runs(rid)}
        assert statuses["no_path"] == "completed"
        assert statuses["ok_path"] == "skipped"
        # feedback socket carried the comment
        arts = [a for a in svc.artifacts.for_node(rid, "g1", "")
                if a["port_id"] == "feedback"]
        assert json.loads(Path(arts[0]["path"]).read_text()) == \
            "bad data"

    def test_unwired_reject_fails_run(self, svc, ws):
        rid = _cast(svc, self._doc_with_gate(downstream_wired=False),
                    ws)
        g = _wait_gate(svc, rid, "g1")
        svc.resolve_gate(rid, "g1", g["id"], decision="rejected",
                         by="reviewer")
        assert _wait(svc, rid) == "failed"

    def test_auto_rules_approve(self, svc, ws):
        """rules pass → instant auto-approve; no human wait, decision
        recorded as by='auto' with the rule trace in the comment."""
        doc = self._doc_with_gate(
            rules=[{"node": "src", "path": "value.risk",
                    "op": "is", "value": "High"},
                   {"node": "src", "path": "value.count",
                    "op": "ge", "value": "3"}],
            rules_mode="all", when_true="approve")
        # src must emit a dict — swap the scalar for one
        doc["nodes"][0]["params"]["value"] = {"risk": "High", "count": 5}
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        statuses = {r["node_id"]: r["status"]
                    for r in svc.rt.node_runs(rid)}
        assert statuses["ok_path"] == "completed"
        assert statuses["no_path"] == "skipped"
        g = svc.rt.gates_for_run(rid)[0]
        assert g["status"] == "approved" and g["decision_by"] == "auto"
        assert "risk is High" in g["comment"] and "count ≥ 3" in g["comment"]

    def test_auto_rules_reject(self, svc, ws):
        """rules fail + when_false=reject → the rejected branch runs
        without ever waiting on a human."""
        doc = self._doc_with_gate(
            rules=[{"node": "src", "path": "value.risk",
                    "op": "is", "value": "High"}],
            when_true="approve", when_false="reject")
        doc["nodes"][0]["params"]["value"] = {"risk": "Low"}
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        statuses = {r["node_id"]: r["status"]
                    for r in svc.rt.node_runs(rid)}
        assert statuses["no_path"] == "completed"
        assert statuses["ok_path"] == "skipped"
        assert svc.rt.gates_for_run(rid)[0]["status"] == "rejected"

    def test_auto_rules_fail_then_ask(self, svc, ws):
        """rules fail + when_false=ask (default) → falls through to the
        human wait; a human approval still completes the run."""
        doc = self._doc_with_gate(
            rules=[{"node": "src", "path": "value.risk",
                    "op": "is", "value": "High"}])
        doc["nodes"][0]["params"]["value"] = {"risk": "Low"}
        rid = _cast(svc, doc, ws)
        g = _wait_gate(svc, rid, "g1")      # auto-rules deferred
        svc.resolve_gate(rid, "g1", g["id"], decision="approved",
                         by="reviewer")
        assert _wait(svc, rid) == "completed"
        assert svc.rt.gates_for_run(rid)[0]["decision_by"] == "reviewer"

    def test_auto_rules_default_to_wired_source(self, svc, ws):
        """a rule with no node reads whatever is wired into the gate's
        `in` — score → gate needs the source named once, not twice."""
        doc = self._doc_with_gate(
            rules=[{"node": "", "path": "value.HBA",
                    "op": "gt", "value": "0.5"}],
            when_true="approve")
        doc["nodes"][0]["params"]["value"] = {"HBA": 2}
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        g = svc.rt.gates_for_run(rid)[0]
        assert g["status"] == "approved" and g["decision_by"] == "auto"

    def test_auto_rules_solo_gate_run(self, svc, ws):
        """the Gate's own ▶ is a solo cast — a sub-plan holding only the
        gate; the scoring script upstream is NOT in it. The rule must
        still read that script's artifact from the prior run and
        auto-decide instead of falling back to a human."""
        score = _script("score", "@node\ndef f():\n"
                                 "    return {'out': {'HBA': 0,"
                                 " 'Pass': True}}\n")
        gate = _gate("g1", rules=[{"node": "", "path": "HBA",
                                   "op": "is", "value": "0"}],
                     when_true="approve", when_false="reject")
        ok = _script("ok_path", "@node\ndef f(v):\n"
                                "    return {'out': 1}\n",
                     in_=[{"id": "v", "dtype": "any", "required": True}])
        no = _script("no_path", "@node\ndef f(v):\n"
                                "    return {'out': 0}\n",
                     in_=[{"id": "v", "dtype": "any", "required": True}])
        doc = _doc([score, gate, ok, no],
                   [_edge("score.out", "g1.in"),
                    _edge("g1.approved", "ok_path.v"),
                    _edge("g1.rejected", "no_path.v")])
        # prior run — the "Run all" the user already did
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        # now the gate's own ▶
        run = svc.cast_node_doc(doc, "g1", "t.runbook",
                                ws_root=str(ws))
        assert _wait(svc, run["id"]) == "completed"
        g = svc.rt.gates_for_run(run["id"])[0]
        assert g["status"] == "approved" and g["decision_by"] == "auto"

    def test_solo_run_survives_editing_the_gate(self, svc, ws):
        """the reported bug: run the scorer, EDIT the gate's rule,
        re-run the gate alone. The plan_hash moved (params changed) but
        the upstream cone didn't — the scorer's artifact must still be
        reused instead of 'has no output yet'."""
        score = _script("score", "@node\ndef f():\n"
                                 "    return {'out': {'HBA': 0}}\n")
        gate = _gate("g1", rules=[{"node": "", "path": "HBA",
                                   "op": "is", "value": "0"}],
                     when_true="approve", when_false="reject")
        doc = _doc([score, gate], [_edge("score.out", "g1.in")])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        # only the gate's params change — different plan_hash, same cone
        gate2 = _gate("g1", rules=[{"node": "", "path": "HBA",
                                    "op": "ge", "value": "0"}],
                      when_true="approve", when_false="reject")
        doc2 = _doc([score, gate2], [_edge("score.out", "g1.in")])
        run = svc.cast_node_doc(doc2, "g1", "t.runbook",
                                ws_root=str(ws))
        assert _wait(svc, run["id"]) == "completed"
        g = svc.rt.gates_for_run(run["id"])[0]
        assert g["status"] == "approved" and g["decision_by"] == "auto"

    def test_solo_run_never_reuses_a_stale_cone(self, svc, ws):
        """safety: the UPSTREAM node changed since its last run → its
        stored output is stale → the gate asks a human rather than
        auto-deciding on old data."""
        score = _script("score", "@node\ndef f():\n"
                                 "    return {'out': {'HBA': 0}}\n")
        gate = _gate("g1", rules=[{"node": "", "path": "HBA",
                                   "op": "is", "value": "0"}],
                     when_true="approve", when_false="reject")
        doc = _doc([score, gate], [_edge("score.out", "g1.in")])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        # scorer's code changed → cone sig differs → no resume match
        score2 = _script("score", "@node\ndef f():\n"
                                  "    return {'out': {'HBA': 9}}\n")
        doc2 = _doc([score2, gate], [_edge("score.out", "g1.in")])
        run = svc.cast_node_doc(doc2, "g1", "t.runbook",
                                ws_root=str(ws))
        g = _wait_gate(svc, run["id"], "g1")   # asked, did NOT auto-decide
        lines = _wait_log(svc, run["id"], "g1",
                          lambda ls: any("no output yet" in ln
                                         for ln in ls))
        assert any("no output yet" in ln for ln in lines)
        svc.resolve_gate(run["id"], "g1", g["id"], decision="approved",
                         by="reviewer")
        assert _wait(svc, run["id"]) == "completed"

    def test_rule_bare_field_reads_name_wrapped_output(self, svc, ws):
        """a script that returns {'drug_likeness': {...}} — wrapped
        under the port's NAME — still resolves the bare field `MW`:
        the first-segment miss descends into the wrapper."""
        score = _script(
            "score", "@node\ndef f():\n    return {'drug_likeness': "
                     "{'MW': 72.151, 'QED': 0.47}}\n",
            out=[{"id": "result", "name": "drug_likeness",
                  "dtype": "dict"}])
        gate = _gate("g1", rules=[{"node": "", "path": "MW",
                                   "op": "is", "value": "72.151"}],
                     when_true="approve", when_false="reject")
        doc = _doc([score, gate], [_edge("score.result", "g1.in")])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        g = svc.rt.gates_for_run(rid)[0]
        assert g["status"] == "approved" and g["decision_by"] == "auto"
        assert any("MW is 72.151 (got 72.151)" in ln
                   for ln in svc.node_logs(rid, "g1")["lines"])

    def test_gate_decision_visible_in_node_log(self, svc, ws):
        """an auto-resolved gate must not be silent — the decision and
        its rule trace land in the node log the Output panel reads, and
        the row's log counter reflects it."""
        doc = self._doc_with_gate(
            rules=[{"node": "src", "path": "value.risk", "op": "is",
                    "value": "High"}], when_true="approve")
        doc["nodes"][0]["params"]["value"] = {"risk": "High"}
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        lines = svc.node_logs(rid, "g1")["lines"]
        assert any("approved by rules" in ln and "risk is High" in ln
                   for ln in lines)
        row = next(r for r in svc.rt.node_runs(rid)
                   if r["node_id"] == "g1")
        assert row["log_lines"] >= 1

    def test_plausibility_ops_approve_good_output(self, svc, ws):
        """non_empty + unique + finite + in_range all pass on a clean
        result table → auto-approve with a readable trace."""
        doc = self._doc_with_gate(
            rules=[{"node": "src", "path": "value.rows",
                    "op": "non_empty"},
                   {"node": "src", "path": "value.rows",
                    "op": "unique"},
                   {"node": "src", "path": "value.score",
                    "op": "finite"},
                   {"node": "src", "path": "value.score",
                    "op": "in_range", "value": "0,1"}],
            rules_mode="all", when_true="approve")
        doc["nodes"][0]["params"]["value"] = {
            "rows": [{"id": "a", "v": 1}, {"id": "b", "v": 2}],
            "score": 0.83}
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        g = svc.rt.gates_for_run(rid)[0]
        assert g["status"] == "approved" and g["decision_by"] == "auto"
        lines = svc.node_logs(rid, "g1")["lines"]
        assert any("unique rows" in ln for ln in lines)

    def test_plausibility_ops_flag_bad_output(self, svc, ws):
        """the failure case: an empty table and a NaN score fail
        non_empty/finite — with when_false=reject the bad output takes
        the rejected branch instead of reaching the user."""
        doc = self._doc_with_gate(
            rules=[{"node": "src", "path": "value.rows",
                    "op": "non_empty"},
                   {"node": "src", "path": "value.score",
                    "op": "finite"},
                   {"node": "src", "path": "value.rows",
                    "op": "unique"}],
            rules_mode="all", when_true="approve", when_false="reject")
        doc["nodes"][0]["params"]["value"] = {
            "rows": [], "score": float("nan")}
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        statuses = {r["node_id"]: r["status"]
                    for r in svc.rt.node_runs(rid)}
        assert statuses["no_path"] == "completed"
        assert statuses["ok_path"] == "skipped"
        assert svc.rt.gates_for_run(rid)[0]["status"] == "rejected"

    def test_plausibility_ops_semantics(self):
        """unit-level op truth table — _gate_rule_eval is pure."""
        from app.orchestrator.bp_exec import _gate_rule_eval as ev
        # non_empty: containers by len, scalars by presence
        assert ev("non_empty", [1], False, None) is True
        assert ev("non_empty", [], False, None) is False
        assert ev("non_empty", "", False, None) is False
        assert ev("non_empty", {"a": 1}, False, None) is True
        assert ev("non_empty", 0, False, None) is True
        # finite: parses numerics, rejects NaN/inf/non-numeric
        assert ev("finite", 3.5, False, None) is True
        assert ev("finite", "0.25", False, None) is True
        assert ev("finite", float("nan"), False, None) is False
        assert ev("finite", float("inf"), False, None) is False
        assert ev("finite", "high", False, None) is False
        # in_range: list or "lo,hi" bounds, open sides allowed
        assert ev("in_range", 0.5, False, "0,1") is True
        assert ev("in_range", 1.5, False, "0,1") is False
        assert ev("in_range", 0.5, False, [0, 1]) is True
        assert ev("in_range", 99, False, "0,") is True
        assert ev("in_range", 0.5, False, "bogus") is False
        assert ev("in_range", "x", False, "0,1") is False
        # unique: list rows must not repeat (dicts compare by content)
        assert ev("unique", [{"a": 1}, {"a": 2}], False, None) is True
        assert ev("unique", [{"a": 1}, {"a": 1}], False, None) is False
        assert ev("unique", [1, 2, 3], False, None) is True
        assert ev("unique", "notalist", False, None) is False

    def test_gate_report_names_the_failed_rule(self, svc, ws):
        """when rules send the run to a human, the log says WHICH rule
        failed and what value it saw — one line per rule, pass or fail,
        plus a tally and the resulting action."""
        doc = self._doc_with_gate(
            rules=[{"node": "src", "path": "value.risk", "op": "is",
                    "value": "High"},
                   {"node": "src", "path": "value.score", "op": "ge",
                    "value": "0.9"}],
            rules_mode="all", when_false="ask")
        doc["nodes"][0]["params"]["value"] = {"risk": "High",
                                              "score": 0.4}
        rid = _cast(svc, doc, ws)
        g = _wait_gate(svc, rid, "g1")
        lines = _wait_log(
            svc, rid, "g1",
            lambda ls: any("1/2 rules passed" in ln for ln in ls))
        lines = [ln for ln in lines if ln.startswith("[gate]")]
        assert any("rule 1 ✓" in ln and "risk is High" in ln
                   for ln in lines)
        assert any("rule 2 ✗" in ln and "≥ 0.9" in ln and "got 0.4" in ln
                   for ln in lines)
        assert any("1/2 rules passed (all required)" in ln
                   and "asking a human" in ln for ln in lines)
        svc.resolve_gate(rid, "g1", g["id"], decision="approved",
                         by="reviewer")
        assert _wait(svc, rid) == "completed"

    @pytest.mark.parametrize("path", ["HBA", "drug_likeness.HBA",
                                      "result.HBA"])
    def test_rule_path_forms_all_resolve(self, svc, ws, path):
        """the card shows a port's NAME (drug_likeness) while the
        artifact lives under its id (result) — `HBA`, `<name>.HBA` and
        `<id>.HBA` must all read the same field."""
        score = _script(
            "score", "@node\ndef f():\n    return {'drug_likeness': "
                     "{'HBA': 0, 'QED': 0.47}}\n",
            out=[{"id": "result", "name": "drug_likeness",
                  "dtype": "dict"}])
        gate = _gate("g1", rules=[{"node": "", "path": path,
                                   "op": "is", "value": "0"}],
                     when_true="approve")
        doc = _doc([score, gate], [_edge("score.result", "g1.in")])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        g = svc.rt.gates_for_run(rid)[0]
        assert g["status"] == "approved" and g["decision_by"] == "auto"
        assert any("HBA is 0 (got 0)" in ln
                   for ln in svc.node_logs(rid, "g1")["lines"])

    def test_typo_field_asks_instead_of_failing(self, svc, ws):
        """a field that doesn't exist is a mapping mistake — it must
        ask a human (and list the real fields), never count as a failed
        rule that could auto-reject."""
        score = _script(
            "score", "@node\ndef f():\n    return {'out': "
                     "{'HBA': 0, 'QED': 0.47}}\n", dtype="dict")
        gate = _gate("g1", rules=[{"node": "", "path": "HBB",
                                   "op": "is", "value": "0"}],
                     when_true="approve", when_false="reject")
        doc = _doc([score, gate], [_edge("score.out", "g1.in"),
                                   _edge("g1.rejected", "score.zz")]
                   if False else [_edge("score.out", "g1.in")])
        rid = _cast(svc, doc, ws)
        g = _wait_gate(svc, rid, "g1")      # asked, NOT auto-rejected
        lines = _wait_log(
            svc, rid, "g1",
            lambda ls: any("field 'HBB' not found" in ln for ln in ls))
        assert any("rule 1 ?" in ln and "field 'HBB' not found" in ln
                   and "Available: HBA, QED" in ln for ln in lines)
        svc.resolve_gate(rid, "g1", g["id"], decision="approved",
                         by="reviewer")
        assert _wait(svc, rid) == "completed"

    def test_gate_report_unreadable_rule(self, svc, ws):
        """a rule that can't be read is reported as '?' with the reason
        and never auto-decides."""
        doc = self._doc_with_gate(
            rules=[{"node": "src", "path": "never.x", "op": "is",
                    "value": "1"}], when_true="approve")
        doc["nodes"][0]["out"].append({"id": "never", "dtype": "any"})
        rid = _cast(svc, doc, ws)
        g = _wait_gate(svc, rid, "g1")
        lines = _wait_log(
            svc, rid, "g1",
            lambda ls: any("could not be read" in ln for ln in ls))
        assert any("rule 1 ?" in ln and "no output yet" in ln
                   for ln in lines)
        assert any("could not be read" in ln for ln in lines)
        svc.resolve_gate(rid, "g1", g["id"], decision="approved",
                         by="reviewer")
        assert _wait(svc, rid) == "completed"

    def test_auto_rules_no_node_no_wire_rejected(self, svc, ws):
        """…but with nothing wired in there is no default — the compile
        error names the missing node."""
        doc = self._doc_with_gate(
            rules=[{"node": "", "path": "value.x", "op": "is",
                    "value": "1"}])
        doc["edges"] = [e for e in doc["edges"]
                        if not e["to"].startswith("g1.")]
        with pytest.raises(Exception, match="node is required"):
            _cast(svc, doc, ws)

    def test_auto_rules_bad_ref_rejected(self, svc, ws):
        """a rule naming a node that doesn't exist fails at compile —
        the compiler lifts rule sources into real deps."""
        doc = self._doc_with_gate(
            rules=[{"node": "ghost", "path": "out.x",
                    "op": "is", "value": "1"}])
        with pytest.raises(Exception, match="ghost"):
            _cast(svc, doc, ws)

    def test_auto_rules_unresolvable_asks(self, svc, ws):
        """a rule whose source produced no artifact on that port can't
        be decided — safe fallback is the human path, not a guess."""
        doc = self._doc_with_gate(
            rules=[{"node": "src", "path": "never.x",
                    "op": "is", "value": "1"}],
            when_true="approve")
        # src declares a second out port it never commits
        doc["nodes"][0]["out"].append({"id": "never", "dtype": "any"})
        rid = _cast(svc, doc, ws)
        g = _wait_gate(svc, rid, "g1")
        svc.resolve_gate(rid, "g1", g["id"], decision="approved",
                         by="reviewer")
        assert _wait(svc, rid) == "completed"

    def test_auto_rules_any_and_ops(self, svc, ws):
        """any-mode + op coverage: contains/missing/is_not/lt."""
        doc = self._doc_with_gate(
            rules=[{"node": "src", "path": "value.tags",
                    "op": "contains", "value": "hit"},
                   {"node": "src", "path": "value.score",
                    "op": "lt", "value": "0.5"}],
            rules_mode="any", when_true="approve")
        doc["nodes"][0]["params"]["value"] = {
            "tags": ["miss"], "score": 0.9}
        rid = _cast(svc, doc, ws)
        # neither rule passed and when_false defaults to ask — so the
        # run must have waited; approve it to finish
        g = _wait_gate(svc, rid, "g1")
        svc.resolve_gate(rid, "g1", g["id"], decision="approved",
                         by="reviewer")
        assert _wait(svc, rid) == "completed"

        doc = self._doc_with_gate(
            rules=[{"node": "src", "path": "value.sponsor",
                    "op": "missing"}],
            when_true="reject")
        doc["nodes"][0]["params"]["value"] = {"risk": "Low"}
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        assert svc.rt.gates_for_run(rid)[0]["status"] == "rejected"

    def test_auto_rules_implicit_dep(self, svc, ws):
        """a rule's source node becomes a real dep — the gate can't
        evaluate before the source finishes (the artifact exists)."""
        doc = self._doc_with_gate(
            rules=[{"node": "src", "path": "risk",
                    "op": "is", "value": "High"}],
            when_true="approve")
        doc["nodes"][0]["params"]["value"] = {"risk": "High"}
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        g = svc.rt.gates_for_run(rid)[0]
        assert g["status"] == "approved" and g["decision_by"] == "auto"

    def test_idempotent_resolve(self, svc, ws):
        rid = _cast(svc, self._doc_with_gate(), ws)
        g = _wait_gate(svc, rid, "g1")
        first = svc.resolve_gate(rid, "g1", g["id"],
                                 decision="approved", by="a")
        second = svc.resolve_gate(rid, "g1", g["id"],
                                  decision="rejected", by="b")
        # first decision wins — the second call returns the stored row
        assert first["status"] == "approved"
        assert second["status"] == "approved"
        assert _wait(svc, rid) == "completed"

    def test_timeout_abort(self, store, tmp_path, ws):
        s = OrchestratorService(
            store, tmp_path / "g2",
            flags=OrchestratorFlags(gate_poll_s=0.05))
        try:
            doc = self._doc_with_gate(timeout=0.01, on_timeout="abort")
            rid = s.cast_doc(doc, "t.runbook", ws_root=str(ws))["id"]
            assert _wait(s, rid) == "failed"
            g = s.rt.gates_for_run(rid)[0]
            assert g["status"] == "expired"
        finally:
            s.shutdown()

    def test_timeout_continue(self, store, tmp_path, ws):
        s = OrchestratorService(
            store, tmp_path / "g3",
            flags=OrchestratorFlags(gate_poll_s=0.05))
        try:
            doc = self._doc_with_gate(timeout=0.01,
                                      on_timeout="continue")
            rid = s.cast_doc(doc, "t.runbook", ws_root=str(ws))["id"]
            assert _wait(s, rid) == "completed"
            g = s.rt.gates_for_run(rid)[0]
            assert g["status"] == "expired"
            statuses = {r["node_id"]: r["status"]
                        for r in s.rt.node_runs(rid)}
            assert statuses["ok_path"] == "completed"
        finally:
            s.shutdown()

    def test_gate_durability_row(self, svc, ws):
        """The pending request persists — a 'restart' (service object
        swap) doesn't lose it."""
        rid = _cast(svc, self._doc_with_gate(message="review please"),
                    ws)
        g = _wait_gate(svc, rid, "g1")
        # read it back cold — straight from the store, not memory
        cold = svc.gate_get(g["id"])
        assert cold["status"] == "pending"
        assert cold["message"] == "review please"
        assert cold["node_id"] == "g1"
        svc.resolve_gate(rid, "g1", g["id"], decision="approved",
                         by="x")
        assert _wait(svc, rid) == "completed"

    def test_comment_capped(self, svc, ws):
        rid = _cast(svc, self._doc_with_gate(), ws)
        g = _wait_gate(svc, rid, "g1")
        row = svc.resolve_gate(rid, "g1", g["id"], decision="approved",
                               by="a", comment="x" * 100_000)
        assert len(row["comment"]) <= svc.flags.max_gate_comment_chars
        _wait(svc, rid)


# ============================================================================
# NOTEBOOK
# ============================================================================

def _nbk_doc(path):
    return json.loads(Path(path).read_text())


def _nbk_text(path):
    doc = _nbk_doc(path)
    return json.dumps(doc)


class TestNotebook:
    def test_append_captures(self, svc, ws):
        doc = _doc(
            [_data("src", 99),
             _nb("nb", "log.nbk", title="Run log",
                 captures=[{"label": "source", "node": "src"}])],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        p = ws / "log.nbk"
        assert p.exists()
        d = _nbk_doc(p)
        assert d["format"] == "sorcery-studio/notebook"
        txt = _nbk_text(p)
        assert "source" in txt and "99" in txt
        # second run appends — one file, two sections
        rid2 = _cast(svc, doc, ws)
        _wait(svc, rid2)
        assert _nbk_text(p).count("Run log") >= 2

    def test_nbook_extension_accepted(self, svc, ws):
        """.nbook is the same notebook format — the recorder accepts
        either extension."""
        doc = _doc([_data("src", 7),
                    _nb("nb", "log.nbook",
                        captures=[{"node": "src"}])],
                   [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        p = ws / "log.nbook"
        assert p.exists()
        assert _nbk_doc(p)["format"] == "sorcery-studio/notebook"

    def test_capture_orders_after_source(self, svc, ws):
        """The implicit tag dep means the recorder can't fire before
        its captures settle — even with no edge."""
        doc = _doc(
            [_script("slow", "@node\ndef f():\n"
                            "    import time; time.sleep(0.3)\n"
                            "    return {'out': 'late'}\n",
                     dtype="string"),
             _nb("nb", "ord.nbk",
                 captures=[{"node": "slow"}])],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        assert "late" in _nbk_text(ws / "ord.nbk")

    def test_replace_once_per_run(self, svc, ws):
        doc = _doc(
            [_data("src", 1),
             _nb("nb", "rep.nbk", title="T",
                 captures=[{"node": "src"}], mode="replace")],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        first = _nbk_text(ws / "rep.nbk")
        rid2 = _cast(svc, doc, ws)
        _wait(svc, rid2)
        second = _nbk_text(ws / "rep.nbk")
        # replace rebuilt — no doubling of the section
        assert second.count("Run log") == 0 or \
            _nbk_doc(ws / "rep.nbk")["doc"]["content"].__len__() < 10
        assert "1" in second

    def test_stamp_prefix_new_file_each_run(self, svc, ws):
        doc = _doc(
            [_data("src", 5),
             _nb("nb", "daily.nbk", stamp="prefix",
                 captures=[{"node": "src"}])],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        stamped = [p for p in ws.iterdir()
                   if p.name.endswith("_daily.nbk")]
        assert len(stamped) == 1
        assert not (ws / "daily.nbk").exists()
        # the node's `path` output reports the resolved name
        arts = [a for a in svc.artifacts.for_node(rid, "nb", "")
                if a["port_id"] == "path"]
        assert json.loads(Path(arts[0]["path"]).read_text()) == \
            stamped[0].name

    def test_stamp_suffix(self, svc, ws):
        doc = _doc(
            [_data("src", 5),
             _nb("nb", "daily.nbk", stamp="suffix",
                 captures=[{"node": "src"}])],
            [])
        rid = _cast(svc, doc, ws)
        _wait(svc, rid)
        stamped = [p for p in ws.iterdir()
                   if p.name.startswith("daily_")]
        assert len(stamped) == 1

    def test_records_failed_node(self, svc, ws):
        """when:always default — the recorder captures a failed dep
        instead of skipping with it."""
        doc = _doc(
            [_script("boom", "@node\ndef f():\n"
                            "    raise SystemExit(3)\n"),
             _nb("nb", "fail.nbk", captures=[{"node": "boom"}],
                 title="F")],
            [])
        rid = _cast(svc, doc, ws)
        # the run fails — boom has the default fail_fast policy — but
        # when:always means the recorder still wrote the failure note
        assert _wait(svc, rid) == "failed"
        txt = _nbk_text(ws / "fail.nbk")
        assert "boom" in txt and "failed" in txt

    def test_wired_in_capture(self, svc, ws):
        doc = _doc(
            [_data("src", 77),
             _nb("nb", "wired.nbk", title="W")],
            [_edge("src.value", "nb.in")])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        assert "77" in _nbk_text(ws / "wired.nbk")


    def test_path_escape_rejected(self, svc, ws):
        doc = _doc([_data("src", 1),
                    _nb("nb", "../evil.nbk",
                        captures=[{"node": "src"}])],
                   [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "failed"
        assert not (ws.parent / "evil.nbk").exists()

    def test_conflict_sibling(self, svc, ws):
        """An external writer racing our lock lands the run's content
        in a .conflict sibling instead of clobbering."""
        from app.orchestrator import nbk as nbk_mod
        doc = _doc(
            [_data("src", 1),
             _nb("nb", "c.nbk", title="C",
                 captures=[{"node": "src"}], mode="append")],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        p = ws / "c.nbk"
        # simulate an outside editor touching the file after our write
        p.write_text(json.dumps({"format": "sorcery-studio/notebook",
                                 "version": 1, "title": "edited",
                                 "doc": {"type": "doc",
                                         "content": []}}))
        rid2 = _cast(svc, doc, ws)
        _wait(svc, rid2)
        conflicts = list(ws.glob("c.conflict-*.nbk"))
        assert conflicts, "external edit should divert to a sibling"
        # the edited file is untouched
        assert _nbk_doc(p)["title"] == "edited"

    def test_ai_parse_off_never_fires(self, svc, ws):
        calls = []
        svc.orch.fire_agent = lambda ref, payload: (
            calls.append((ref, payload)) or {"ok": True})
        doc = _doc([_data("src", 7),
                    _nb("nb", "x.nbk", captures=[{"node": "src"}])],
                   [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        assert calls == []

    def test_ai_parse_fires_agent_with_section(self, svc, ws):
        calls = []
        svc.orch.fire_agent = lambda ref, payload: (
            calls.append((ref, payload))
            or {"ok": True, "agent": "Analyst", "run": "r9"})
        doc = _doc(
            [_data("src", 7),
             _nb("nb", "x.nbk", title="J",
                 captures=[{"node": "src"}],
                 ai_parse=True, ai_agent="analyst")],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        assert len(calls) == 1
        ref, payload = calls[0]
        assert ref == "analyst"
        assert payload["kind"] == "notebook_ai_parse"
        assert payload["ai_mode"] == "append"   # default
        assert payload["run_id"] == rid
        assert payload["node_id"] == "nb"
        assert payload["path"].endswith("x.nbk")
        assert payload["section"].startswith("J — ")
        assert {c["node"] for c in payload["captures"]} == {"src"}
        # the deterministic capture still stands on its own
        assert "7" in _nbk_text(ws / "x.nbk")

    def test_ai_parse_overwrite_mode(self, svc, ws):
        calls = []
        svc.orch.fire_agent = lambda ref, payload: (
            calls.append(payload)
            or {"ok": True, "agent": "Analyst", "run": "r9"})
        doc = _doc(
            [_data("src", 7),
             _nb("nb", "x.nbk", captures=[{"node": "src"}],
                 ai_parse=True, ai_agent="analyst",
                 ai_mode="overwrite")],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        assert calls[0]["ai_mode"] == "overwrite"
        assert "author the whole section" in calls[0]["hint"]
        # the captured values ride the trigger inline — the agent
        # authors the section from the data, not the log
        arts = calls[0]["captures"][0]["artifacts"]
        assert arts and "7" in arts[0]["preview"]
        # the dispatch fired → the section is heading-only; the
        # agent writes the content, no raw JSON dump lands
        doc = _nbk_doc(ws / "x.nbk")
        blocks = doc["doc"]["content"]
        assert len(blocks) == 1 and blocks[0]["type"] == "heading"

    def test_ai_parse_overwrite_pickle_digest_and_export(self, svc, ws):
        """the oversized-artifact path — a pickled output never crosses
        the trigger as bytes. The agent gets 'digest' (the value's
        shape+head, decoded server-side) plus 'file' (a workspace-
        relative export it can notebook_op-ingest into blocks)."""
        calls = []
        svc.orch.fire_agent = lambda ref, payload: (
            calls.append(payload)
            or {"ok": True, "agent": "Analyst", "run": "r9"})
        rows = [{"name": f"m{i}", "ic50": i * 1.5}
                for i in range(300)]   # >8KB → pickled artifact
        doc = _doc(
            [_script("src",
                     "@node\ndef f():\n"
                     f"    return {{'out': {json.dumps(rows)}}}\n"),
             _nb("nb", "x.nbk", captures=[{"node": "src"}],
                 ai_parse=True, ai_agent="analyst",
                 ai_mode="overwrite")],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        a = calls[0]["captures"][0]["artifacts"][0]
        assert a["preview"] is None       # binary — nothing mojibake
        assert a["file"] and a["file"].endswith(".pkl")
        assert (ws / a["file"]).is_file()  # real ws-relative export
        dig = json.loads(a["digest"])
        assert "ic50" in str(dig) or "name" in str(dig)
        assert "ingest" in calls[0]["hint"]

    def test_ai_parse_waits_and_streams_replies(self, svc, ws):
        svc.orch.fire_agent = lambda ref, payload: {
            "ok": True, "agent": "Analyst", "run": "rr1"}
        polls = {"n": 0}

        def feed(run_id, after):
            polls["n"] += 1
            # first poll: the agent is mid-turn with a partial reply;
            # second: settled — the node must wait for it
            if polls["n"] == 1:
                return {"status": "running",
                        "replies": ["wrote a results table"],
                        "reply_count": 1}
            return {"status": "completed", "replies": [], "reply_count": 1}

        svc.orch.agent_feed = feed
        doc = _doc(
            [_data("src", 7),
             _nb("nb", "x.nbk", captures=[{"node": "src"}],
                 ai_parse=True, ai_agent="analyst")],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        lines = _wait_log(
            svc, rid, "nb",
            lambda ls: any("ai parse done" in l for l in ls))
        # the agent's output was mirrored into the node's Output panel
        assert any("wrote a results table" in l for l in lines)
        # raw capture stands (append default)
        assert "7" in _nbk_text(ws / "x.nbk")

    def test_ai_parse_overwrite_agent_fails_falls_back(self, svc, ws):
        svc.orch.fire_agent = lambda ref, payload: {
            "ok": True, "agent": "Analyst", "run": "rr1"}
        svc.orch.agent_feed = lambda run_id, after: {
            "status": "failed", "error": "model blew up",
            "replies": [], "reply_count": 0}
        doc = _doc(
            [_data("src", 7),
             _nb("nb", "x.nbk", captures=[{"node": "src"}],
                 ai_parse=True, ai_agent="analyst",
                 ai_mode="overwrite")],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        # the fired agent died mid-run → the raw capture lands as the
        # record rather than leaving a heading-only section
        assert "7" in _nbk_text(ws / "x.nbk")
        lines = _wait_log(
            svc, rid, "nb",
            lambda ls: any("ai parse run failed" in l for l in ls))
        assert any("model blew up" in l for l in lines)

    def test_ai_parse_overwrite_fallback_raw(self, svc, ws):
        # dispatch couldn't fire → the raw capture still lands so
        # the run logs everything
        svc.orch.fire_agent = lambda ref, payload: {
            "ok": False, "reason": "agent 'ghost' not found"}
        doc = _doc(
            [_data("src", 7),
             _nb("nb", "x.nbk", captures=[{"node": "src"}],
                 ai_parse=True, ai_agent="ghost",
                 ai_mode="overwrite")],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        assert "7" in _nbk_text(ws / "x.nbk")
        lines = _wait_log(
            svc, rid, "nb",
            lambda ls: any("raw capture" in l for l in ls))
        assert any("raw capture" in l for l in lines)

    def test_ai_parse_fail_open(self, svc, ws):
        svc.orch.fire_agent = lambda ref, payload: {
            "ok": False, "reason": "agent 'ghost' not found"}
        doc = _doc(
            [_data("src", 7),
             _nb("nb", "x.nbk", captures=[{"node": "src"}],
                 ai_parse=True, ai_agent="ghost")],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        assert (ws / "x.nbk").exists()
        lines = _wait_log(
            svc, rid, "nb", lambda ls: any("ai parse" in l for l in ls))
        assert any("not found" in l for l in lines)

    def test_ai_parse_no_agent_warns(self, svc, ws):
        calls = []
        svc.orch.fire_agent = lambda ref, payload: (
            calls.append((ref, payload)) or {"ok": True})
        doc = _doc(
            [_data("src", 7),
             _nb("nb", "x.nbk", captures=[{"node": "src"}],
                 ai_parse=True)],
            [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        assert calls == []
        lines = _wait_log(
            svc, rid, "nb",
            lambda ls: any("no agent" in l.lower() for l in ls))
        assert any("ai_parse" in l for l in lines)


# ============================================================================
# COMPILER
# ============================================================================

class TestCompiler:
    def test_capture_creates_dep(self, svc):
        doc = _doc([_data("a", 1), _data("b", 2),
                    _nb("nb", "x.nbk", captures=[{"node": "a"}])],
                   [])
        plan = svc.compile_doc(doc)
        assert plan.ok, plan.errors
        assert "a" in plan.node("nb").deps
        assert "b" not in plan.node("nb").deps

    def test_capture_cycle_detected(self, svc):
        # nb captures a; a's input is nb.path — a genuine cycle through
        # the tag dep must fail topo, not slip through
        a = _script("a", "@node\ndef f(v):\n    return {'out': v}\n",
                    in_=[{"id": "v", "dtype": "string"}])
        nb = _nb("nb", "x.nbk", captures=[{"node": "a"}])
        doc = _doc([a, nb], [_edge("nb.path", "a.v")])
        plan = svc.compile_doc(doc)
        assert not plan.ok
        assert any(e["code"] == "cycle" for e in plan.errors)

    def test_tagged_node_missing_is_error(self, svc):
        doc = _doc([_data("a", 1),
                    _nb("nb", "x.nbk", captures=[{"node": "ghost"}])],
                   [])
        plan = svc.compile_doc(doc)
        assert not plan.ok
        assert any("ghost" in e["message"] for e in plan.errors)


    def test_notebook_when_defaults_always(self, svc):
        doc = _doc([_data("a", 1),
                    _nb("nb", "x.nbk", captures=[{"node": "a"}])], [])
        plan = svc.compile_doc(doc)
        assert plan.node("nb").policy["when"] == "always"

    def test_runbook_requires_path(self, svc):
        doc = _doc([_bp("bp", "")], [])
        plan = svc.compile_doc(doc)
        assert not plan.ok

    def test_gate_timeout_validation(self, svc):
        doc = _doc([_data("a", 1),
                    _gate("g", on_timeout="maybe", timeout=-5)],
                   [_edge("a.value", "g.in")])
        plan = svc.compile_doc(doc)
        assert not plan.ok


# ============================================================================
# DEEPER MATRIX — nesting, cancellation, pause, recorder-in-body
# ============================================================================

class TestNesting:


    def test_blueprint_depth_cap(self, store, tmp_path, ws):
        """Self-referencing bodies can't recurse past the cap — the
        depth counter, not the stack, stops it."""
        s = OrchestratorService(store, tmp_path / "dc",
                                flags=OrchestratorFlags(
                                    max_blueprint_depth=1,
                                    max_loop_nesting=1))
        try:
            # body that contains a blueprint pointing at itself
            body = _doc(
                [_bp("bp", "self.runbook",
                     output_map=[{"name": "x", "node": "n",
                                  "port": "o"}]),
                 _script("sink", "@node\ndef f(v):\n"
                                "    return {'out': v}\n",
                         in_=[{"id": "v", "dtype": "any",
                               "required": True}])],
                [_edge("bp.x", "sink.v")])
            _write_body(ws, "self.runbook", body)
            doc = _doc(
                [_bp("top", "self.runbook",
                     output_map=[{"name": "x", "node": "sink",
                                  "port": "out"}]),
                 _script("end", "@node\ndef f(v):\n"
                               "    return {'out': v}\n",
                         in_=[{"id": "v", "dtype": "any",
                               "required": True}])],
                [_edge("top.x", "end.v")])
            rid = s.cast_doc(doc, "t.runbook", ws_root=str(ws))["id"]
            assert _wait(s, rid) == "failed"
            errs = " ".join(str(r.get("error")) for r in
                            s.rt.node_runs(rid) if r.get("error"))
            assert "depth" in errs
        finally:
            s.shutdown()


class TestCancelAndPause:

    def test_gate_pauses_run(self, svc, ws):
        """A run whose only live work is a human shows 'paused', and
        resolving returns it to running → completed."""
        doc = _doc([_data("src", 1), _gate("g1")],
                   [_edge("src.value", "g1.in")])
        rid = _cast(svc, doc, ws)
        g = _wait_gate(svc, rid, "g1")
        # wait for the pause transition to land
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if svc.status(rid)["state"] == "paused":
                break
            time.sleep(0.05)
        assert svc.status(rid)["state"] == "paused"
        svc.resolve_gate(rid, "g1", g["id"], decision="approved",
                         by="x")
        assert _wait(svc, rid) == "completed"


class TestRestartRecovery:
    def test_interrupted_marks_everything(self, store, tmp_path):
        """A 'dead process' — a live run + pending gate left in the DB —
        settles as interrupted on the next service boot; the gate
        resolves cancelled, not pending-forever."""
        s1 = OrchestratorService(store, tmp_path / "a")
        # simulate a dead run: fake rows straight into the store
        from app.core.security import new_id
        rid = f"run_{new_id()[:12]}"
        s1.rt.store.write(
            "INSERT INTO runs (id, runbook_path, plan_hash, status) "
            "VALUES (?, 't.runbook', 'h', 'running')", (rid,))
        s1.rt.store.write(
            "INSERT INTO node_runs (id, run_id, node_id, status) "
            "VALUES (?, ?, 'n1', 'running')",
            (f"nr_{new_id()[:8]}", rid))
        s1.rt.gate_create(rid, "g1", message="approve?")
        s1.shutdown()

        s2 = OrchestratorService(store, tmp_path / "a")
        try:
            run = s2.rt.get_run(rid)
            assert run["status"] == "interrupted"
            assert all(g["status"] == "cancelled"
                       for g in s2.rt.gates_for_run(rid))
            assert all(r["status"] == "cancelled"
                       for r in s2.rt.node_runs(rid))
        finally:
            s2.shutdown()


# ============================================================================
# HTTP surface — /inspect, /gates resolve, /scopes, approver auth
# ============================================================================

@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    from app.main import app
    from fastapi.testclient import TestClient
    with TestClient(app) as c:
        c.app.state.users.create("root", "root-password-1", is_admin=True)
        r = _login(c, "root")
        assert r.status_code == 200, r.text
        c.state = {"root_token": r.json()["token"],
                   "root_id": r.json()["user"]["id"]}
        c.headers["Authorization"] = f"Bearer {r.json()['token']}"
        yield c


def _ws_id(client) -> str:
    folders = client.get("/api/workspaces").json()
    assert folders
    return folders[0]["id"]


def _wait_http(client, run_id, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        st = client.get(f"/api/orch/runs/{run_id}").json()
        if st["state"] in ("completed", "failed", "cancelled"):
            return st
        time.sleep(0.1)
    raise TimeoutError(run_id)


def _wait_waiting_node(client, run_id, node_id, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        st = client.get(f"/api/orch/runs/{run_id}").json()
        for n in st["nodes"]:
            if n["node_id"] == node_id and n["status"] == "waiting":
                return st
        time.sleep(0.05)
    raise TimeoutError(f"{node_id} never waited")


class TestHttpSurface:
    def test_inspect_endpoint(self, client):
        ws = _ws_id(client)
        body = _doc([_script("sq", "@node\ndef f(x):\n"
                                  "    return {'out': x * x}\n",
                             in_=[{"id": "x", "dtype": "int",
                                   "required": True}])], [])
        r = client.put(f"/api/files/{ws}/file",
                       params={"path": "sq.runbook"},
                       json={"content": json.dumps(body)})
        assert r.status_code in (200, 201), r.text
        r = client.get("/api/orch/inspect",
                       params={"ws": ws, "path": "sq.runbook"})
        assert r.status_code == 200, r.text
        j = r.json()
        assert j["hash"] and len(j["hash"]) == 16
        assert [i["slot"] for i in j["inputs"]] == ["sq.x"]
        assert {o["port"] for o in j["outs"]} == {"out"}

    def test_inspect_optional_ports(self, client):
        """wolf.blueprint shape — Structure's file_path is OPTIONAL
        (the param field is the fallback) but it's still a feedable
        socket and must show as an interface input."""
        ws = _ws_id(client)
        body = {
            "format": "sorcery-blueprint", "format_version": 2,
            "nodes": [
                {"id": "structure", "ref": "sys:data:structure",
                 "kind": "tool", "title": "Structure", "params": {},
                 "in": [{"id": "file_path", "dtype": "file"}],
                 "out": [{"id": "structure", "dtype": "structure"}]},
                {"id": "ngl", "ref": "sys:view:ngl", "kind": "tool",
                 "title": "NGL", "params": {},
                 "in": [{"id": "structures", "dtype": "structure",
                         "required": True, "multi": True}],
                 "out": []},
            ],
            "edges": [{"from": "structure.structure",
                       "to": "ngl.structures"}],
        }
        r = client.put(f"/api/files/{ws}/file",
                       params={"path": "wolf.blueprint"},
                       json={"content": json.dumps(body)})
        assert r.status_code in (200, 201), r.text
        r = client.get("/api/orch/inspect",
                       params={"ws": ws, "path": "wolf.blueprint"})
        assert r.status_code == 200, r.text
        j = r.json()
        # optional but unwired → feedable; fed required port → hidden;
        # a value-carrier's `value` param is a feedable slot too
        assert [i["slot"] for i in j["inputs"]] == ["structure.file_path",
                                                  "structure.value"]
        assert j["inputs"][0]["required"] is False
        assert {o["port"] for o in j["outs"]} == {"structure"}

    def test_inspect_declared_interface(self, client):
        """A .blueprint's declared interface.in wins over derivation —
        maps_to names the inner socket, id is the public name."""
        ws = _ws_id(client)
        body = {
            "format": "sorcery-blueprint", "format_version": 2,
            "nodes": [_script("sq", "@node\ndef f(x):\n"
                                    "    return {'out': x}\n",
                              in_=[{"id": "x", "dtype": "int"}])],
            "edges": [],
            "interface": {
                "in": [{"id": "value", "dtype": "int",
                        "maps_to": "sq.x"}],
                "out": [{"id": "result", "dtype": "int",
                         "maps_to": "sq.out"}],
            },
        }
        r = client.put(f"/api/files/{ws}/file",
                       params={"path": "decl.blueprint"},
                       json={"content": json.dumps(body)})
        assert r.status_code in (200, 201), r.text
        r = client.get("/api/orch/inspect",
                       params={"ws": ws, "path": "decl.blueprint"})
        assert r.status_code == 200, r.text
        j = r.json()
        assert len(j["inputs"]) == 1
        i = j["inputs"][0]
        assert i["slot"] == "sq.x" and i["name"] == "value"
        assert i["dtype"] == "int" and i["required"] is True

    def test_inspect_plug_marks(self, client):
        """Plugged inner handles tag the iface — the card filters on
        `plugged`. A plugged input surfaces even when the body wires it
        internally (plug = override-capable)."""
        ws = _ws_id(client)
        src = _script("src", "@node\ndef f():\n    return {'v': 1}\n",
                      out=[{"id": "v", "dtype": "int"}])
        sink = _script("sink", "@node\ndef g(x):\n    return {'o': x}\n",
                       in_=[{"id": "x", "dtype": "int"}],
                       out=[{"id": "o", "dtype": "int"},
                            {"id": "tail", "dtype": "int"}])
        sink["ui"] = {"plugs_in": ["x"], "plugs_out": ["o"]}
        body = _doc([src, sink],
                    [{"from": "src.v", "to": "sink.x"}])
        r = client.put(f"/api/files/{ws}/file",
                       params={"path": "plugged.runbook"},
                       json={"content": json.dumps(body)})
        assert r.status_code in (200, 201), r.text
        r = client.get("/api/orch/inspect",
                       params={"ws": ws, "path": "plugged.runbook"})
        assert r.status_code == 200, r.text
        j = r.json()
        ins = {i["slot"]: i for i in j["inputs"]}
        # sink.x is body-wired but plugged → still surfaces, flagged
        assert ins["sink.x"]["plugged"] is True
        assert ins["sink.x"]["wired"] is True
        outs = {f"{o['node']}.{o['port']}": o for o in j["outs"]}
        assert outs["sink.o"]["plugged"] is True
        assert outs["sink.tail"]["plugged"] is False

    def test_inspect_escape_rejected(self, client):
        ws = _ws_id(client)
        r = client.get("/api/orch/inspect",
                       params={"ws": ws, "path": "../etc/passwd"})
        assert r.status_code in (400, 403, 404)

    def test_gate_resolve_http(self, client):
        ws = _ws_id(client)
        doc = _doc([_data("src", 1), _gate("g1")],
                   [_edge("src.value", "g1.in")])
        r = client.post("/api/orch/cast",
                        json={"ws": ws, "path": "t.runbook",
                              "doc": doc})
        assert r.status_code == 200, r.text
        rid = r.json()["id"]
        _wait_waiting_node(client, rid, "g1")
        r = client.post(f"/api/orch/runs/{rid}/gates/g1",
                        json={"decision": "approved",
                              "comment": "ok"})
        assert r.status_code == 200, r.text
        assert r.json()["status"] == "approved"
        st = _wait_http(client, rid)
        assert st["state"] == "completed"

    def test_gate_approver_auth(self, client):
        """Named approvers: a non-approver gets 403, the named user
        resolves — cross-service lookup proves the multi-user path."""
        # second user
        client.app.state.users.create("bob", "bob-password-1")
        r = _login(client, "bob")
        bob_tok = r.json()["token"]
        bob_id = r.json()["user"]["id"]

        ws = _ws_id(client)
        doc = _doc([_data("src", 1),
                    _gate("g1", approvers=[bob_id])],
                   [_edge("src.value", "g1.in")])
        r = client.post("/api/orch/cast",
                        json={"ws": ws, "path": "t.runbook",
                              "doc": doc})
        rid = r.json()["id"]
        _wait_waiting_node(client, rid, "g1")
        # root (not an approver) → 403
        r = client.post(f"/api/orch/runs/{rid}/gates/g1",
                        json={"decision": "approved"})
        assert r.status_code == 403, r.text
        # bob → resolves
        r = client.post(
            f"/api/orch/runs/{rid}/gates/g1",
            json={"decision": "approved"},
            headers={"Authorization": f"Bearer {bob_tok}"})
        assert r.status_code == 200, r.text
        assert _wait_http(client, rid)["state"] == "completed"


# ============================================================================
# RDKIT extension-hub integration — real lab nodes in loops + blueprints
# ============================================================================

RDKIT_PY = "/opt/conda/envs/rdkit-biostudio/bin/python"
HUB_JSON = Path("/app/extension-hub-repos/rdkit/rdkit.json")
HAVE_RDKIT = Path(RDKIT_PY).exists() and HUB_JSON.exists()


def _hub_node(nid, fn_name, required_ins=()):
    from app.orchestrator.hubnode import hub_to_node
    specs = json.loads(HUB_JSON.read_text())
    specs = specs.get("nodes", specs) if isinstance(specs, dict) \
        else specs
    spec = next(s for s in specs if s["function_name"] == fn_name)
    node = hub_to_node(spec, node_id=nid, interpreter=RDKIT_PY)
    for p in node["in"]:
        if p["id"] in required_ins:
            p["required"] = True
    return node


@pytest.mark.skipif(not HAVE_RDKIT,
                    reason="rdkit-biostudio env / hub corpus absent")
class TestRdkitIntegration:
    """Real extension-hub nodes inside loops and blueprints — the
    canonical 'screen a batch of SMILES' campaign, fast nodes only."""

    SMILES = ["CCO", "c1ccccc1", "CC(=O)Oc1ccccc1C(=O)O"]


    def test_blueprint_standalone_rdkit(self, svc, ws):
        """Blueprint wraps smiles_to_molecule; output_map surfaces the
        InChIKey on the blueprint's own socket."""
        body = _doc([_hub_node("mol", "smiles_to_molecule",
                               required_ins=("smiles",))], [])
        _write_body(ws, "mol.runbook", body)
        doc = _doc(
            [_data("src", "CCO", "string"),
             _bp("bp", "mol.runbook",
                 input_map={"mol.smiles": {"kind": "socket"}},
                 output_map=[{"name": "key", "node": "mol",
                              "port": "inchikey"}]),
             _script("sink", "@node\ndef f(v):\n"
                            "    return {'out': v[:4]}\n",
                     in_=[{"id": "v", "dtype": "string",
                           "required": True}], dtype="string")],
            [_edge("src.value", "bp.mol.smiles"),
             _edge("bp.key", "sink.v")])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid, timeout=120) == "completed"
        arts = svc.artifacts.for_node(rid, "sink", "")
        # ethanol's InChIKey starts LFQSCWFLJHTTHZ
        assert json.loads(Path(arts[0]["path"]).read_text()) == "LFQS"


class TestBlueprintSideEffectBody:
    def test_notebook_sink_runs_body_without_demanded_output(
            self, svc, ws, tmp_path):
        """A blueprint runbook node with nothing wired out of it used to
        'complete' instantly — its body never ran, so a
        sys:blueprint:notebook inside never wrote. The body must
        execute for its side effects (§9 exception)."""
        body = {
            "format": "sorcery-runbook", "format_version": 2,
            "name": "body",
            "nodes": [
                _data("src", 7),
                _nb("nb", "inner.nbk", title="Inner log",
                    captures=[{"node": "src"}]),
            ],
            "edges": [],
        }
        bp = ws / "body.runbook"
        bp.write_text(json.dumps(body))
        doc = _doc([_bp("b", "body.runbook")], [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        nbk = ws / "inner.nbk"
        assert nbk.exists(), "blueprint body never executed"
        assert "7" in _nbk_text(nbk)

    def test_carrier_body_without_sink_still_instant(
            self, svc, ws):
        """No side-effect sinks → the definition-carrier fast path
        stays: completes without executing the body."""
        body = {
            "format": "sorcery-runbook", "format_version": 2,
            "name": "body",
            "nodes": [_script("sq",
                              "@node\ndef f(x):\n"
                              "    return {'out': x}\n",
                              in_=[{"id": "x", "dtype": "int"}])],
            "edges": [],
        }
        (ws / "body.runbook").write_text(json.dumps(body))
        doc = _doc([_bp("b", "body.runbook")], [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        # the marker is a blueprint-def artifact at the caller scope,
        # not a scoped node_run for 'sq'
        scoped = [r for r in svc.rt.node_runs(rid)
                  if r["node_id"] == "sq"]
        assert scoped == []

    def test_scoped_logs_roll_up_to_blueprint_card(self, svc, ws):
        """The blueprint node keeps no stdout of its own — opening its
        console must show the scoped descendants' logs, labeled by the
        inner id, or the card reads 'no output' forever."""
        body = {
            "format": "sorcery-runbook", "format_version": 2,
            "name": "body",
            "nodes": [
                _script("sq",
                        "@node\ndef f():\n"
                        "    print('hello from inner')\n"
                        "    return {'out': 1}\n",
                        out=[{"id": "out", "dtype": "int"}]),
                _nb("nb", "inner.nbk", captures=[{"node": "sq"}]),
            ],
            "edges": [],
        }
        (ws / "body.runbook").write_text(json.dumps(body))
        rid = _cast(svc, _doc([_bp("b", "body.runbook")], []), ws)
        assert _wait(svc, rid) == "completed"
        res = svc.node_logs(rid, "b", tail=True)
        assert any("hello from inner" in ln for ln in res["lines"])
        assert any(ln.startswith("[sq]") for ln in res["lines"])

    def test_child_log_lines_surface_on_aggregate(self, svc, ws):
        """run_aggregate feeds the canvas's console auto-open — the
        blueprint node's own row writes no stdout, so the SCOPED
        children's log_lines must roll up under it or the card can
        never know inner output exists."""
        body = {
            "format": "sorcery-runbook", "format_version": 2,
            "name": "body",
            "nodes": [
                _script("sq",
                        "@node\ndef f():\n"
                        "    print('inner says hi')\n"
                        "    return {'out': 1}\n",
                        out=[{"id": "out", "dtype": "int"}]),
                _nb("nb", "inner.nbk", captures=[{"node": "sq"}]),
            ],
            "edges": [],
        }
        (ws / "body.runbook").write_text(json.dumps(body))
        rid = _cast(svc, _doc([_bp("b", "body.runbook")], []), ws)
        assert _wait(svc, rid) == "completed"
        agg = svc.rt.run_aggregate(rid)
        bp = next(n for n in agg["nodes"] if n["node_id"] == "b")
        assert bp["child_log_lines"] > 0


# ============================================================================
# TRACE — .tracebook index + .minitrace detail
# ============================================================================

def _jsonl(path):
    p = Path(path)
    return [json.loads(ln) for ln in p.read_text().splitlines()
            if ln.strip()]


class TestTrace:


    def test_blueprint_loop_trace_single_campaign(self, svc, ws):
        """sys:blueprint:runbook + params.loop.trace — the CONFIG
        surface's path journals the body run as a one-iteration
        campaign; real repetition just emits more iterations."""
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 input_map={"sq.x": {"kind": "socket"}},
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}])
        bp["params"]["loop"] = {"trace": "audit", "max_iterations": 50}
        doc = _doc(
            [_data("src", 7),
             bp,
             _script("sink", "@node\ndef f(v):\n"
                            "    return {'out': v + 1}\n",
                     in_=[{"id": "v", "dtype": "int",
                           "required": True}])],
            [_edge("src.value", "bp.sq.x"),
             _edge("bp.out", "sink.v")])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"

        idx = _jsonl(ws / "audit.tracebook")
        sec = next(r for r in idx if r["t"] == "section")
        assert sec["node_id"] == "bp"
        iters = [r for r in idx if r["t"] == "span"
                 and r["kind"] == "iteration"]
        assert len(iters) == 1 and iters[0]["seq"] == 0
        # binds provenance: an edge-fed input records the artifact's
        # content sha, a const would record the value inline
        assert iters[0]["input"]["sq.x"]["sha"]
        close = idx[-1]
        assert close["t"] == "close" and close["status"] == "completed"

        det = _jsonl(next((ws / "audit").glob(f"{rid}-bp-it0000.minitrace")))
        calls = [r for r in det if r["t"] == "span"
                 and r["kind"] == "node_call"]
        assert [c["name"] for c in calls] == ["sq"]

