# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Blueprint campaign — params.loop + params.optimizer driving the
constraint_design engine end-to-end:

  foreach   — count/items/range sources bind values per iteration
  search    — grid/random policies propose domains; energy ranks
  rules     — reject vetoes cheap (remaining body nodes skipped),
              stop votes end the loop
  artifacts — results rows, keep-ranked best, manifest
  seeds     — a prior blueprint's results seed the next stage
  trace     — .tracebook index spans + per-iteration .minitrace
"""

import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.orchestrator.flags import OrchestratorFlags          # noqa: E402
from app.orchestrator.service import OrchestratorService      # noqa: E402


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


def _bp(nid, path, input_map=None, output_map=None,
        loop=None, optimizer=None, ins=None, extra_outs=None):
    ins = ins if ins is not None else [
        s for s, m in (input_map or {}).items()
        if (m or {}).get("kind", "socket") == "socket"]
    outs = [{"id": m["name"], "dtype": m.get("dtype", "any")}
            for m in (output_map or [])]
    outs += [{"id": p, "dtype": d} for p, d in (extra_outs or [])]
    params = {"path": path, "input_map": input_map or {},
              "output_map": output_map or [], "extra_inputs": [],
              "hidden_inputs": []}
    if loop is not None:
        params["loop"] = loop
    if optimizer is not None:
        params["optimizer"] = optimizer
    return {"id": nid, "kind": "tool", "ref": "sys:blueprint:runbook",
            "params": params,
            "in": [{"id": s, "dtype": "any"} for s in ins],
            "out": outs + [{"id": "blueprint", "dtype": "runbook"}],
            "ui": {"x": 0, "y": 0}}


# body: score = x*x on in-port x
SQUARE_BODY = {
    "format": "sorcery-runbook", "format_version": 2, "name": "sq",
    "nodes": [
        _script("sq", "@node\ndef f(x):\n    return {'out': x * x}\n",
                in_=[{"id": "x", "dtype": "int", "required": True}]),
    ],
    "edges": [],
}

# gate body: a cheap scorer feeding an "expensive" node that fails
# loudly when reached — the reject rule must abort before it runs
GATE_BODY = {
    "format": "sorcery-runbook", "format_version": 2, "name": "gate",
    "nodes": [
        _script("cheap", "@node\ndef g(x):\n    return {'val': x}\n",
                in_=[{"id": "x", "dtype": "int", "required": True}],
                out=[{"id": "val", "dtype": "int"}]),
        _script("slow", "@node\ndef h(v):\n"
                        "    raise SystemExit('expensive — should have "
                        "been rejected')\n",
                in_=[{"id": "v", "dtype": "int", "required": True}],
                out=[{"id": "out", "dtype": "int"}]),
    ],
    "edges": [{"id": "e1", "from": "cheap.val", "to": "slow.v"}],
}

PASS_BODY = {
    "format": "sorcery-runbook", "format_version": 2, "name": "pass",
    "nodes": [_script("p", "@node\ndef f(x):\n    return {'out': x}\n",
                      in_=[{"id": "x", "dtype": "any", "required": True}])],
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
        flags=OrchestratorFlags(max_parallel_nodes=8, log_flush_ms=0))
    yield s
    s.shutdown()


def _cast(svc, doc, ws):
    (ws / "t.runbook").write_text(json.dumps(doc))
    run = svc.cast_doc(doc, "t.runbook", ws_root=str(ws))
    return run["id"]


def _wait(svc, run_id, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        st = svc.status(run_id)["state"]
        if st in ("completed", "failed", "cancelled", "interrupted"):
            return st
        time.sleep(0.05)
    raise TimeoutError(f"run {run_id} stuck at {st}")


def _art(svc, run_id, node_id, port, scope=""):
    for a in svc.artifacts.for_node(run_id, node_id, scope):
        if a.get("port_id") == port:
            return json.loads(Path(a["path"]).read_text())
    return None


def _jsonl(path):
    return [json.loads(ln) for ln in Path(path).read_text().splitlines()
            if ln.strip()]


class TestForeach:
    def test_count_binds_index_and_ranks(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "count", "count": 4,
                       "binds": [{"slot": "sq.x"}],
                       "keep": 2, "max_iterations": 10},
                 optimizer={"scores": [{"out": "out", "weight": 1}],
                            "direction": "min"})
        doc = _doc([bp], [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"

        rows = _art(svc, rid, "bp", "results")
        assert len(rows) == 4
        assert [r["iter"] for r in rows] == [0, 1, 2, 3]
        assert [r["bindings"]["sq.x"] for r in rows] == [0, 1, 2, 3]
        assert all(r["outcome"] == "accepted" for r in rows)
        # energy = weighted score — direction min keeps it literal
        assert [r["energy"] for r in rows] == [0, 1, 4, 9]

        best = _art(svc, rid, "bp", "best")
        assert [r["bindings"]["sq.x"] for r in best] == [0, 1]

        man = _art(svc, rid, "bp", "manifest")
        assert man["iterations"] == 4
        assert man["outcomes"]["accepted"] == 4
        assert man["kept"] == 2

    def test_items_dict_feed_named_binds(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "items",
                       "items": [{"k": 5}, {"k": 6}],
                       "binds": [{"slot": "sq.x", "name": "k"}],
                       "max_iterations": 10})
        doc = _doc([bp], [])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert [r["outs"]["out"] for r in rows] == [25, 36]

    def test_range_source(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "range",
                       "range": {"start": 1, "stop": 3, "step": 1},
                       "binds": [{"slot": "sq.x"}]})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert [r["bindings"]["sq.x"] for r in rows] == [1, 2, 3]

    def test_no_binds_legacy_item_target(self, svc, ws):
        """No binds at all → the body's lone unwired required input is
        the item target, like the old Loop node."""
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "items", "items": [2, 4]})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert [r["outs"]["out"] for r in rows] == [4, 16]


class TestSearch:
    def test_grid_enumerates_domain_and_best_wins(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "step", "decider": "search",
                       "binds": [{"slot": "sq.x"}],
                       "keep": 1, "max_iterations": 10},
                 optimizer={"policy": "grid",
                            "tunables": [{"target": "sq.x",
                                          "values": [3, 2, 4]}],
                            "scores": [{"out": "out", "weight": 1}],
                            "direction": "min"})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"

        rows = _art(svc, rid, "bp", "results")
        # grid exhausts the 3-combo space then seals — not max_it
        assert len(rows) == 3
        assert sorted(r["bindings"]["sq.x"] for r in rows) == [2, 3, 4]
        assert all(r["proposed_by"] == "policy:grid" for r in rows)

        best = _art(svc, rid, "bp", "best")
        assert len(best) == 1
        assert best[0]["bindings"]["sq.x"] == 2
        assert best[0]["outs"]["out"] == 4

    def test_random_policy_deterministic_replay(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        opt = {"policy": "random", "seed": 42,
               "tunables": [{"target": "sq.x",
                             "values": [1, 2, 3, 4, 5]}],
               "scores": [{"out": "out", "weight": 1}]}
        mk = lambda: _bp("bp", "sq.runbook",
                         output_map=[{"name": "out", "node": "sq",
                                      "port": "out"}],
                         loop={"source": "step", "decider": "search",
                               "binds": [{"slot": "sq.x"}],
                               "max_iterations": 4},
                         optimizer=opt)
        rid1 = _cast(svc, _doc([mk()], []), ws)
        assert _wait(svc, rid1) == "completed"
        rid2 = _cast(svc, _doc([mk()], []), ws)
        assert _wait(svc, rid2) == "completed"
        r1 = _art(svc, rid1, "bp", "results")
        r2 = _art(svc, rid2, "bp", "results")
        assert [r["bindings"] for r in r1] == \
               [r["bindings"] for r in r2]

    def test_iter_domain_binds_index(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "step", "decider": "search",
                       "binds": [{"slot": "sq.x"}],
                       "max_iterations": 3},
                 optimizer={"policy": "grid",
                            "tunables": [{"target": "sq.x",
                                          "iter": True}]})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert [r["bindings"]["sq.x"] for r in rows] == [0, 1, 2]

    def test_mcmc_replays_deterministically(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        opt = {"policy": "mcmc", "seed": 7,
               "tunables": [{"target": "sq.x",
                             "values": [1, 2, 3, 4, 5]}],
               "scores": [{"out": "out", "weight": 1}],
               "mcmc": {"proposals": 2, "max_temp": 1.0,
                        "min_temp": 0.01, "temp_schedule": "linear"}}
        mk = lambda: _bp("bp", "sq.runbook",
                         output_map=[{"name": "out", "node": "sq",
                                      "port": "out"}],
                         loop={"source": "step", "decider": "search",
                               "binds": [{"slot": "sq.x"}],
                               "max_iterations": 6},
                         optimizer=opt)
        rid1 = _cast(svc, _doc([mk()], []), ws)
        assert _wait(svc, rid1) == "completed"
        rid2 = _cast(svc, _doc([mk()], []), ws)
        assert _wait(svc, rid2) == "completed"
        r1, r2 = (_art(svc, r, "bp", "results") for r in (rid1, rid2))
        assert len(r1) == 6
        assert [r["bindings"] for r in r1] == \
               [r["bindings"] for r in r2]
        assert all(r["bindings"]["sq.x"] in {1, 2, 3, 4, 5}
                   for r in r1)
        assert all(r["proposed_by"] == "policy:mcmc" for r in r1)

    def test_evolutionary_replays_deterministically(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        opt = {"policy": "evolutionary", "seed": 3,
               "tunables": [{"target": "sq.x",
                             "values": [1, 2, 3, 4, 5]}],
               "scores": [{"out": "out", "weight": 1}],
               "evolutionary": {"population": 4,
                                "crossover_rate": 0.8,
                                "mutation_rate": 0.5,
                                "parent_selection": "tournament"}}
        mk = lambda: _bp("bp", "sq.runbook",
                         output_map=[{"name": "out", "node": "sq",
                                      "port": "out"}],
                         loop={"source": "step", "decider": "search",
                               "binds": [{"slot": "sq.x"}],
                               "max_iterations": 8},
                         optimizer=opt)
        rid1 = _cast(svc, _doc([mk()], []), ws)
        assert _wait(svc, rid1) == "completed"
        rid2 = _cast(svc, _doc([mk()], []), ws)
        assert _wait(svc, rid2) == "completed"
        r1, r2 = (_art(svc, r, "bp", "results") for r in (rid1, rid2))
        assert len(r1) == 8
        assert [r["bindings"] for r in r1] == \
               [r["bindings"] for r in r2]
        assert all(r["proposed_by"] == "policy:evolutionary"
                   for r in r1)

    def test_seq_domain_proposals_match_pattern(self, svc, ws):
        _write_body(ws, "pass.runbook", PASS_BODY)
        bp = _bp("bp", "pass.runbook",
                 output_map=[{"name": "out", "node": "p",
                              "port": "out"}],
                 loop={"source": "step", "decider": "search",
                       "binds": [{"slot": "p.x"}],
                       "max_iterations": 3},
                 optimizer={"policy": "random", "seed": 1,
                            "tunables": [{
                                "target": "p.x",
                                "seq": {"alphabet": "dna",
                                        "spans": [
                                            {"kind": "fixed",
                                             "seq": "ATG"},
                                            {"kind": "var",
                                             "len": 6,
                                             "strategy":
                                                 "random-nt"}]}}]})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        for r in rows:
            seq = r["bindings"]["p.x"]
            assert seq.startswith("ATG") and len(seq) == 9
            assert set(seq[3:]) <= set("ACGT")

    def test_step_without_policy_errors(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 loop={"source": "step", "decider": "search",
                       "binds": [{"slot": "sq.x"}]})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "failed"

    def test_ai_enabled_refuses_to_run_silently(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 loop={"source": "count", "count": 2,
                       "binds": [{"slot": "sq.x"}]})
        bp["params"]["ai"] = {"enabled": True, "agent": "a",
                              "prompt": ""}
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "failed"


class TestAiProposer:
    """decider 'agent' — the routine proposes {done,bindings} per
    iteration via decide_fn; declared domains are hard constraints."""

    @staticmethod
    def _ai_bp(nid="bp", **loop_kw):
        bp = _bp(nid, "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "step", "decider": "agent",
                       "binds": [{"slot": "sq.x"}],
                       "max_iterations": 10, **loop_kw})
        bp["params"]["ai"] = {"enabled": True, "agent": "quill",
                              "prompt": "pick x"}
        return bp

    def test_agent_proposes_and_is_attributed(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        replies = iter([{"bindings": {"sq.x": 3}},
                        {"bindings": {"sq.x": 5}},
                        {"done": True}])
        calls = []
        def fake(req):
            calls.append(req)
            return json.dumps(next(replies))
        svc.orch.decide_fn = fake
        rid = _cast(svc, _doc([self._ai_bp()], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert [r["bindings"]["sq.x"] for r in rows] == [3, 5]
        assert all(r["proposed_by"] == "ai:quill" for r in rows)
        assert [r["outs"]["out"] for r in rows] == [9, 25]
        assert len(calls) == 3
        # the routine saw the declared domain + prior history
        brief = json.loads(calls[1]["prompt"])
        assert brief["history"] and brief["iteration"] == 1

    def test_out_of_domain_proposal_rejects_pre_body(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        replies = iter([{"bindings": {"sq.x": 99}},
                        {"done": True}])
        svc.orch.decide_fn = lambda req: json.dumps(next(replies))
        bp = self._ai_bp()
        bp["params"]["optimizer"] = {
            "tunables": [{"target": "sq.x", "values": [1, 2, 3]}]}
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert len(rows) == 1
        assert rows[0]["outcome"] == "rejected"
        assert rows[0]["rejected_by"] == "out_of_domain:sq.x"
        # the body never ran — no scoped node rows exist
        assert svc.scoped_runs(rid)["rows"] == []

    def test_max_llm_calls_seals_the_loop(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        svc.orch.decide_fn = \
            lambda req: json.dumps({"bindings": {"sq.x": 1}})
        bp = self._ai_bp(max_llm_calls=2)
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert len(rows) == 2
        man = _art(svc, rid, "bp", "manifest")
        assert man["llm_calls"] == 2

    def test_plan_source_expands_items_once(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        svc.orch.decide_fn = lambda req: json.dumps(
            {"items": [{"x": 1}, {"x": 4}]})
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "plan",
                       "binds": [{"slot": "sq.x", "name": "x"}],
                       "max_iterations": 10})
        bp["params"]["ai"] = {"enabled": True, "agent": "quill",
                              "prompt": "plan it"}
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert [r["outs"]["out"] for r in rows] == [1, 16]
        assert _art(svc, rid, "bp", "manifest")["llm_calls"] == 1

    def test_agent_decider_without_service_fails(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        rid = _cast(svc, _doc([self._ai_bp()], []), ws)
        assert _wait(svc, rid) == "failed"

    def test_disabled_ai_never_calls_the_routine(self, svc, ws):
        """ai.enabled=false must gate the call — decider 'agent' left
        in the params used to keep proposing through the routine."""
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        svc.orch.decide_fn = lambda req: (_ for _ in ()).throw(
            AssertionError("decide_fn called with ai disabled"))
        bp = self._ai_bp()
        bp["params"]["ai"]["enabled"] = False
        bp["params"]["optimizer"] = {
            "policy": "grid",
            "tunables": [{"target": "sq.x", "values": [1, 2]}],
            "scores": [{"out": "out", "weight": 1}]}
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        # deterministic fallback — the grid enumerates, nothing ai
        assert sorted(r["bindings"]["sq.x"] for r in rows) == [1, 2]
        assert all(r["proposed_by"] == "policy:grid" for r in rows)

    def test_disabled_ai_without_policy_fails_loud(self, svc, ws):
        """agent off + no optimizer.policy — the search fallback has
        nothing to enumerate; fail explaining the fallback, not a
        bare 'search needs policy'."""
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = self._ai_bp()
        bp["params"]["ai"]["enabled"] = False
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "failed"
        err = str(svc.rt.get_run(rid).get("error") or "")
        assert "optimizer.policy" in err
        assert "ai disabled" in err

    def test_plan_source_needs_ai_enabled(self, svc, ws):
        """source 'plan' is inherently an ai expansion — with the
        routine off it must refuse, not silently run zero items."""
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        svc.orch.decide_fn = lambda req: (_ for _ in ()).throw(
            AssertionError("decide_fn called with ai disabled"))
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "plan",
                       "binds": [{"slot": "sq.x", "name": "x"}],
                       "max_iterations": 10})
        bp["params"]["ai"] = {"enabled": False, "agent": "quill"}
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "failed"
        err = str(svc.rt.get_run(rid).get("error") or "")
        assert "plan" in err and "ai" in err


class TestRules:
    def test_reject_skips_remaining_body(self, svc, ws):
        """cheap.val ≥ 5 rejects after `cheap` lands — `slow` (which
        would fail loudly) is cancelled/skipped, outcome=rejected."""
        _write_body(ws, "gate.runbook", GATE_BODY)
        bp = _bp("bp", "gate.runbook",
                 output_map=[{"name": "val", "node": "cheap",
                              "port": "val"}],
                 loop={"source": "items", "items": [9],
                       "binds": [{"slot": "cheap.x"}],
                       "rules": [{"slot": "cheap.val", "op": ">=",
                                  "value": 5, "action": "reject"}],
                       "max_iterations": 5})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert len(rows) == 1
        assert rows[0]["outcome"] == "rejected"
        assert rows[0]["rejected_by"].startswith("rules[")
        # the expensive node never ran to its SystemExit
        node_states = {r["node_id"]: r["status"]
                       for r in svc.scoped_runs(rid)["rows"]
                       if r["scope_path"] == "bp[0]"}
        assert node_states.get("slow") in ("skipped", "cancelled")

    def test_rejected_candidate_gets_inf_energy(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "count", "count": 2,
                       "binds": [{"slot": "sq.x"}],
                       "rules": [{"slot": "out", "op": ">=",
                                  "value": 0, "action": "reject"}],
                       "keep": 1},
                 optimizer={"scores": [{"out": "out", "weight": 1}]})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert all(r["outcome"] == "rejected" for r in rows)
        # inf can't win the keep pool — best is empty
        assert _art(svc, rid, "bp", "best") == []

    def test_stop_rule_ends_loop(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "count", "count": 6,
                       "binds": [{"slot": "sq.x"}],
                       "rules": [{"slot": "out", "op": ">=",
                                  "value": 9, "action": "stop"}],
                       "combine": "any"})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        # out = x²: iters 0,1,2 give 0,1,4; iter 3 → 9 ≥ 9 → stop
        assert len(rows) == 4

    def test_stop_combine_all_waits_for_every_rule(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "count", "count": 6,
                       "binds": [{"slot": "sq.x"}],
                       "rules": [
                           {"slot": "out", "op": ">=", "value": 4,
                            "action": "stop"},
                           {"slot": "out", "op": ">=", "value": 9,
                            "action": "stop"}],
                       "combine": "all"})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        # 'all' needs BOTH — out≥4 holds at iter2 (4) but out≥9 only
        # at iter3 → 4 iterations, same as 'any' on the weaker rule
        # alone... verify they coincide: iter3 = 9 satisfies both
        assert len(rows) == 4


# a body that fails on x == 1 — for on_error / failure-outcome tests
FAIL_ON_ONE = {
    "format": "sorcery-runbook", "format_version": 2, "name": "fo1",
    "nodes": [
        _script("g", "@node\ndef f(x):\n    assert x != 1, 'bad x'\n"
                     "    return {'out': x}\n",
                in_=[{"id": "x", "dtype": "int", "required": True}]),
    ],
    "edges": [],
}

# batch body — x arrives as the whole chunk list
SUM_BODY = {
    "format": "sorcery-runbook", "format_version": 2, "name": "sum",
    "nodes": [
        _script("s", "@node\ndef f(x):\n    return {'out': sum(x)}\n",
                in_=[{"id": "x", "dtype": "any", "required": True}]),
    ],
    "edges": [],
}


class TestGuards:
    def test_on_error_continue_records_failed_row(self, svc, ws):
        _write_body(ws, "fo1.runbook", FAIL_ON_ONE)
        bp = _bp("bp", "fo1.runbook",
                 output_map=[{"name": "out", "node": "g",
                              "port": "out"}],
                 loop={"source": "items", "items": [0, 1, 2],
                       "binds": [{"slot": "g.x"}],
                       "on_error": "continue"})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert [r["outcome"] for r in rows] == \
            ["accepted", "failed", "accepted"]
        assert rows[1]["energy"] == float("inf")
        man = _art(svc, rid, "bp", "manifest")
        assert man["outcomes"] == {"accepted": 2, "rejected": 0,
                                   "failed": 1}

    def test_on_error_stop_is_the_default(self, svc, ws):
        _write_body(ws, "fo1.runbook", FAIL_ON_ONE)
        bp = _bp("bp", "fo1.runbook",
                 output_map=[{"name": "out", "node": "g",
                              "port": "out"}],
                 loop={"source": "items", "items": [0, 1, 2],
                       "binds": [{"slot": "g.x"}]})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "failed"
        rows = _art(svc, rid, "bp", "results")
        assert [r["outcome"] for r in rows] == ["accepted", "failed"]
        # iter 2 never launched — the manifest's item row says skipped
        items = _art(svc, rid, "bp", "manifest")["items"]
        assert {i["idx"]: i["status"] for i in items}[2] == "skipped"

    def test_batch_groups_items(self, svc, ws):
        _write_body(ws, "sum.runbook", SUM_BODY)
        bp = _bp("bp", "sum.runbook",
                 output_map=[{"name": "out", "node": "s",
                              "port": "out"}],
                 loop={"source": "items", "items": [1, 2, 3, 4],
                       "batch": 2, "binds": [{"slot": "s.x"}]})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert len(rows) == 2
        assert [r["bindings"]["s.x"] for r in rows] == [[1, 2], [3, 4]]
        assert [r["outs"]["out"] for r in rows] == [3, 7]

    def test_parallel_xargs_same_results(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "items", "items": [0, 1, 2, 3, 4, 5],
                       "binds": [{"slot": "sq.x"}],
                       "parallel": True, "xargs": 4})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        # results stay iter-ordered and complete — 6 distinct scopes
        assert [r["iter"] for r in rows] == list(range(6))
        assert [r["outs"]["out"] for r in rows] == \
            [0, 1, 4, 9, 16, 25]
        scopes = {r["scope_path"]
                  for r in svc.scoped_runs(rid)["rows"]}
        assert scopes == {f"bp[{i}]" for i in range(6)}

    def test_max_seconds_caps_the_loop(self, svc, ws):
        sleepy = {
            "format": "sorcery-runbook", "format_version": 2,
            "name": "sleepy",
            "nodes": [
                _script("s", "@node\ndef f(x):\n"
                             "    import time\n"
                             "    time.sleep(0.05)\n"
                             "    return {'out': x}\n",
                        in_=[{"id": "x", "dtype": "int",
                              "required": True}]),
            ],
            "edges": [],
        }
        _write_body(ws, "sleepy.runbook", sleepy)
        bp = _bp("bp", "sleepy.runbook",
                 output_map=[{"name": "out", "node": "s",
                              "port": "out"}],
                 loop={"source": "count", "count": 100,
                       "binds": [{"slot": "s.x"}],
                       "max_seconds": 0.5})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        # ~0.5s budget ÷ ≥0.05s per body — far short of 100
        assert 1 <= len(rows) < 100

    def test_scoped_node_run_cap_errors(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        tight = OrchestratorService(
            svc.store, ws.parent / "tight_data",
            flags=OrchestratorFlags(max_scoped_node_runs_per_run=3,
                                    log_flush_ms=0))
        try:
            bp = _bp("bp", "sq.runbook",
                     loop={"source": "count", "count": 10,
                           "binds": [{"slot": "sq.x"}]})
            rid = _cast(tight, _doc([bp], []), ws)
            assert _wait(tight, rid) == "failed"
        finally:
            tight.shutdown()


class TestSeeds:
    def test_prior_results_seed_the_next_stage(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp1 = _bp("bp1", "sq.runbook",
                  output_map=[{"name": "out", "node": "sq",
                               "port": "out"}],
                  loop={"source": "step", "decider": "search",
                        "binds": [{"slot": "sq.x"}],
                        "keep": 2, "max_iterations": 4},
                  optimizer={"policy": "grid",
                             "tunables": [{"target": "sq.x",
                                           "values": [1, 2]}],
                             "scores": [{"out": "out", "weight": 1}]})
        bp2 = _bp("bp2", "sq.runbook",
                  output_map=[{"name": "out", "node": "sq",
                               "port": "out"}],
                  loop={"source": "step", "decider": "search",
                        "binds": [{"slot": "sq.x"}], "seeds": "bp1",
                        "keep": 1, "max_iterations": 4},
                  optimizer={"policy": "grid",
                             "tunables": [{"target": "sq.x",
                                           "values": [1, 2, 3]}],
                             "scores": [{"out": "out", "weight": 1}]})
        doc = _doc([bp1, bp2, _data("d", 1)],
                   [_edge("d.value", "bp2.seedz"),  # no-op edge to order
                    _edge("bp1.blueprint", "bp2.blueprint")])
        # bp2 must run AFTER bp1 — wire a real dep through a dummy port
        bp2["in"].append({"id": "seedz", "dtype": "any"})
        doc["edges"] = [_edge("bp1.out", "bp2.seedz")]
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp2", "results")
        # bp1 tried 1 and 2 — grid only enumerates the untried 3
        assert [r["bindings"]["sq.x"] for r in rows] == [3]


class TestTrace:
    def test_campaign_writes_proposals_scores_select(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "count", "count": 3,
                       "binds": [{"slot": "sq.x"}], "keep": 2,
                       "trace": "audit"},
                 optimizer={"scores": [{"out": "out", "weight": 1}]})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"

        idx = _jsonl(ws / "audit.tracebook")
        sec = next(r for r in idx if r["t"] == "section")
        assert sec["node_id"] == "bp"
        iters = [r for r in idx if r["t"] == "span"
                 and r["kind"] == "iteration"]
        assert len(iters) == 3
        assert {r["attrs"]["outcome"] for r in iters} == {"accepted"}
        assert all("energy" in r["attrs"] for r in iters)
        props = [r for r in idx if r["t"] == "span"
                 and r["kind"] == "proposal"]
        assert len(props) == 3
        assert props[0]["attrs"]["bindings"]["sq.x"] == 0
        scores = [r for r in idx if r["t"] == "score"]
        assert scores and all(s["span"].startswith("sp_bp[")
                              for s in scores)
        sel = next(r for r in idx if r["t"] == "span"
                   and r["kind"] == "select")
        assert len(sel["attrs"]["kept"]) == 2
        loop_span = next(r for r in idx if r["t"] == "span"
                         and r["kind"] == "loop")
        assert loop_span["status"] == "completed"
        assert all(r["parent"] == "sp_bp" for r in iters)
        assert idx[-1]["t"] == "close"
        assert idx[-1]["status"] == "completed"
        assert idx[-1]["iters"] == 3

        dets = sorted((ws / "audit").glob(f"{rid}-bp-it*.minitrace"))
        assert len(dets) == 3
        det = _jsonl(dets[0])
        assert det[0]["format"] == "sorcery-minitrace"
        calls = [r for r in det if r["t"] == "span"
                 and r["kind"] == "node_call"]
        assert [c["name"] for c in calls] == ["sq"]

    def test_trace_every_gates_iteration_spans(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "count", "count": 6,
                       "binds": [{"slot": "sq.x"}],
                       "trace": "audit", "trace_every": 3})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        idx = _jsonl(ws / "audit.tracebook")
        iters = [r["seq"] for r in idx if r["t"] == "span"
                 and r["kind"] == "iteration"]
        assert iters == [0, 3]
        # results still record every candidate — data ≠ trace
        rows = _art(svc, rid, "bp", "results")
        assert len(rows) == 6
        dets = list((ws / "audit").glob("*.minitrace"))
        assert len(dets) == 2

    def test_reject_writes_decision_span(self, svc, ws):
        _write_body(ws, "gate.runbook", GATE_BODY)
        bp = _bp("bp", "gate.runbook",
                 output_map=[{"name": "val", "node": "cheap",
                              "port": "val"}],
                 loop={"source": "items", "items": [9],
                       "binds": [{"slot": "cheap.x"}],
                       "rules": [{"slot": "val", "op": ">=",
                                  "value": 5, "action": "reject"}],
                       "trace": "audit"})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        idx = _jsonl(ws / "audit.tracebook")
        dec = next(r for r in idx if r["t"] == "span"
                   and r["kind"] == "decision")
        assert dec["name"].startswith("reject:")
        it = next(r for r in idx if r["t"] == "span"
                  and r["kind"] == "iteration")
        assert it["attrs"]["outcome"] == "rejected"


class TestDemandedOuts:
    def test_winner_outputs_emit_downstream(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "step", "decider": "search",
                       "binds": [{"slot": "sq.x"}],
                       "keep": 1, "max_iterations": 6},
                 optimizer={"policy": "grid",
                            "tunables": [{"target": "sq.x",
                                          "values": [5, 2]}],
                            "scores": [{"out": "out", "weight": 1}],
                            "direction": "min"})
        sink = _script("sink", "@node\ndef f(v):\n"
                               "    return {'out': v + 1000}\n",
                       in_=[{"id": "v", "dtype": "int",
                             "required": True}])
        doc = _doc([bp, sink], [_edge("bp.out", "sink.v")])
        rid = _cast(svc, doc, ws)
        assert _wait(svc, rid) == "completed"
        out = _art(svc, rid, "sink", "out")
        # winner = x=2 → out 4 → sink sees 4, not the last-run 25
        assert out == 1004


# -- generator bodies -----------------------------------------------------
# gen.runbook: mk(x) → out = x*10 — materialize's candidate factory
GEN_BODY = {
    "format": "sorcery-runbook", "format_version": 2, "name": "gen",
    "nodes": [
        _script("mk", "@node\ndef f(x):\n    return {'out': x * 10}\n",
                in_=[{"id": "x", "dtype": "any", "required": True}]),
    ],
    "edges": [],
}

# inc.runbook: g(prev) → out = prev+1 — propose-from-last feed
GEN_INC_BODY = {
    "format": "sorcery-runbook", "format_version": 2, "name": "inc",
    "nodes": [
        _script("g", "@node\ndef f(prev):\n"
                    "    return {'out': (prev or 0) + 1}\n",
                in_=[{"id": "prev", "dtype": "any", "required": False}]),
    ],
    "edges": [],
}

# once.runbook: g() → out = [2,3,4] — the zippable list producer
GEN_LIST_BODY = {
    "format": "sorcery-runbook", "format_version": 2, "name": "lst",
    "nodes": [
        _script("g", "@node\ndef f():\n    return {'out': [2, 3, 4]}\n"),
    ],
    "edges": [],
}

# boom.runbook: g(x) raises — the failed generator
GEN_FAIL_BODY = {
    "format": "sorcery-runbook", "format_version": 2, "name": "boom",
    "nodes": [
        _script("g", "@node\ndef f(x):\n"
                    "    raise ValueError('gen boom')\n",
                in_=[{"id": "x", "dtype": "any", "required": False}]),
    ],
    "edges": [],
}

# void.runbook: g() → out = None — the empty-output generator
GEN_EMPTY_BODY = {
    "format": "sorcery-runbook", "format_version": 2, "name": "void",
    "nodes": [
        _script("g", "@node\ndef f():\n    return {'out': None}\n"),
    ],
    "edges": [],
}


class TestGenerator:
    """params.generator — a runbook inside the loop that materializes
    candidates: proposer picks its inputs (materialize), it proposes
    itself (propose/decider 'generator'), or one up-front run zips a
    list (once). proto's Generator: decide intent, deterministic code
    constructs."""

    @staticmethod
    def _gen_bp(gen_params, loop_kw=None, optimizer=None, ai=None):
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop=loop_kw,
                 optimizer=optimizer)
        bp["params"]["generator"] = gen_params
        if ai is not None:
            bp["params"]["ai"] = ai
        return bp

    def test_materialize_policy_params_become_candidates(
            self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        _write_body(ws, "gen.runbook", GEN_BODY)
        bp = self._gen_bp(
            {"enabled": True, "path": "gen.runbook",
             "mode": "materialize", "feed": "proposer",
             "in": [{"slot": "mk.x", "from": "feed"}],
             "out": [{"port": "mk.out", "to": "sq.x"}]},
            loop_kw={"source": "step", "decider": "search",
                     "binds": [{"slot": "sq.x"}],
                     "max_iterations": 5},
            optimizer={"policy": "grid",
                       "scores": [{"out": "out", "weight": 1}],
                       "tunables": [{"target": "mk.x",
                                     "values": [1, 2, 3]}]})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        # the policy enumerated mk.x — the generator built sq.x
        assert [r["bindings"]["sq.x"] for r in rows] == [10, 20, 30]
        assert [r["outs"]["out"] for r in rows] == [100, 400, 900]
        assert all(r["proposed_by"] == "policy:grid+gen:gen"
                   for r in rows)

    def test_materialize_ai_picks_gen_inputs(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        _write_body(ws, "gen.runbook", GEN_BODY)
        replies = iter([{"bindings": {"mk.x": 2}}, {"done": True}])
        calls = []

        def fake(req):
            calls.append(req)
            return json.dumps(next(replies))
        svc.orch.decide_fn = fake
        bp = self._gen_bp(
            {"enabled": True, "path": "gen.runbook",
             "mode": "materialize", "feed": "proposer",
             "in": [{"slot": "mk.x", "from": "feed"}],
             "out": [{"port": "mk.out", "to": "sq.x"}]},
            loop_kw={"source": "step", "decider": "agent",
                     "binds": [{"slot": "sq.x"}],
                     "max_iterations": 5},
            ai={"enabled": True, "agent": "quill", "prompt": "pick"})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert [r["bindings"]["sq.x"] for r in rows] == [20]
        assert rows[0]["proposed_by"] == "ai:quill+gen:gen"
        # the contract asked for gen input names, not body slots —
        # the ai picks intent; the runbook constructs
        brief = json.loads(calls[0]["prompt"])
        assert brief["binds"] == ["mk.x"]

    def test_propose_feed_last_increments(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        _write_body(ws, "inc.runbook", GEN_INC_BODY)
        bp = self._gen_bp(
            {"enabled": True, "path": "inc.runbook",
             "mode": "propose", "feed": "last",
             "in": [{"slot": "g.prev",
                     "from": "feed:bindings.sq.x"}],
             "out": [{"port": "g.out", "to": "sq.x"}]},
            loop_kw={"source": "step", "decider": "generator",
                     "binds": [{"slot": "sq.x"}],
                     "max_iterations": 3})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        # cold start → 1; each next sees the last binding
        assert [r["bindings"]["sq.x"] for r in rows] == [1, 2, 3]
        assert all(r["proposed_by"] == "gen:inc" for r in rows)

    def test_once_list_output_zips(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        _write_body(ws, "lst.runbook", GEN_LIST_BODY)
        bp = self._gen_bp(
            {"enabled": True, "path": "lst.runbook",
             "mode": "once", "feed": "none",
             "in": [],
             "out": [{"port": "g.out", "to": "sq.x"}]},
            loop_kw={"source": "items", "items": [],
                     "binds": [{"slot": "sq.x"}],
                     "max_iterations": 10})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert [r["bindings"]["sq.x"] for r in rows] == [2, 3, 4]
        assert [r["outs"]["out"] for r in rows] == [4, 9, 16]

    def test_decider_generator_needs_gen_config(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "step", "decider": "generator",
                       "binds": [{"slot": "sq.x"}]})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "failed"

    def test_generator_failure_rejects_not_kills(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        _write_body(ws, "boom.runbook", GEN_FAIL_BODY)
        bp = self._gen_bp(
            {"enabled": True, "path": "boom.runbook",
             "mode": "propose", "feed": "none",
             "in": [],
             "out": [{"port": "g.out", "to": "sq.x"}]},
            loop_kw={"source": "step", "decider": "generator",
                     "binds": [{"slot": "sq.x"}],
                     "max_iterations": 2, "on_error": "continue"})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert all(r["outcome"] == "rejected" for r in rows)
        assert all(r["rejected_by"] == "gen_failed" for r in rows)

    def test_generator_empty_stop_seals(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        _write_body(ws, "void.runbook", GEN_EMPTY_BODY)
        bp = self._gen_bp(
            {"enabled": True, "path": "void.runbook",
             "mode": "propose", "feed": "none",
             "in": [],
             "out": [{"port": "g.out", "to": "sq.x"}],
             "on_empty": "stop"},
            loop_kw={"source": "step", "decider": "generator",
                     "binds": [{"slot": "sq.x"}],
                     "max_iterations": 5})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert rows == []   # empty output sealed at iter 0

    def test_generator_empty_skip_rejects_row(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        _write_body(ws, "void.runbook", GEN_EMPTY_BODY)
        bp = self._gen_bp(
            {"enabled": True, "path": "void.runbook",
             "mode": "propose", "feed": "none",
             "in": [],
             "out": [{"port": "g.out", "to": "sq.x"}],
             "on_empty": "skip"},
            loop_kw={"source": "step", "decider": "generator",
                     "binds": [{"slot": "sq.x"}],
                     "max_iterations": 2})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert all(r["outcome"] == "rejected" for r in rows)
        assert all(r["rejected_by"] == "gen_empty" for r in rows)

    def test_materialize_list_output_is_loud(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        _write_body(ws, "lst.runbook", GEN_LIST_BODY)
        bp = self._gen_bp(
            {"enabled": True, "path": "lst.runbook",
             "mode": "materialize", "feed": "proposer",
             "in": [],
             "out": [{"port": "g.out", "to": "sq.x"}]},
            loop_kw={"source": "step", "decider": "search",
                     "binds": [{"slot": "sq.x"}],
                     "max_iterations": 2},
            optimizer={"policy": "grid",
                       "scores": [{"out": "out", "weight": 1}],
                       "tunables": [{"target": "sq.y",
                                     "values": [1]}]})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "failed"

    def test_agent_off_generator_takes_the_seat(self, svc, ws):
        """decider 'agent' + ai off + generator configured → the
        generator proposes (feed-driven), no search/policy needed."""
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        _write_body(ws, "inc.runbook", GEN_INC_BODY)
        svc.orch.decide_fn = lambda req: (_ for _ in ()).throw(
            AssertionError("decide_fn called with ai disabled"))
        bp = self._gen_bp(
            {"enabled": True, "path": "inc.runbook",
             "mode": "propose", "feed": "last",
             "in": [{"slot": "g.prev",
                     "from": "feed:bindings.sq.x"}],
             "out": [{"port": "g.out", "to": "sq.x"}]},
            loop_kw={"source": "step", "decider": "agent",
                     "binds": [{"slot": "sq.x"}],
                     "max_iterations": 2})
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        rows = _art(svc, rid, "bp", "results")
        assert [r["bindings"]["sq.x"] for r in rows] == [1, 2]
        assert all(r["proposed_by"] == "gen:inc" for r in rows)


class TestGeneratorTrace:
    """The generator's scoped run is journaled — a `generate` span
    with its inputs/outs plus the gen body's node_call subtree, in
    both the index .tracebook and the per-iteration .minitrace."""

    def test_generate_span_and_gen_calls_journal(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        _write_body(ws, "gen.runbook", GEN_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "step", "decider": "search",
                       "binds": [{"slot": "sq.x"}],
                       "max_iterations": 3, "trace": "audit"},
                 optimizer={"policy": "grid",
                            "scores": [{"out": "out", "weight": 1}],
                            "tunables": [{"target": "mk.x",
                                          "values": [1, 2, 3]}]})
        bp["params"]["generator"] = {
            "enabled": True, "path": "gen.runbook",
            "mode": "materialize", "feed": "proposer",
            "in": [{"slot": "mk.x", "from": "feed"}],
            "out": [{"port": "mk.out", "to": "sq.x"}]}
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"

        idx = _jsonl(ws / "audit.tracebook")
        sec = next(r for r in idx if r["t"] == "section")
        assert sec["meta"]["generator"] == "gen.runbook"
        gens = [r for r in idx if r["t"] == "span"
                and r["kind"] == "generate"]
        assert len(gens) == 3
        assert gens[0]["attrs"]["outs"]["sq.x"] == 10
        # gen body calls hang under the generate span
        calls = [r for r in idx if r["t"] == "span"
                 and r["kind"] == "node_call"
                 and r["scope"].endswith(".gen[0]")]
        assert len(calls) == 1
        assert calls[0]["parent"].endswith("/generate")
        # and the body call stays under the iteration span
        body = [r for r in idx if r["t"] == "span"
                and r["kind"] == "node_call"
                and r["scope"].endswith("bp[0]")]
        assert len(body) == 1

        dets = sorted((ws / "audit").glob(f"{rid}-bp-it*.minitrace"))
        assert len(dets) == 3
        det = _jsonl(dets[0])
        gk = [r for r in det if r["t"] == "span"
              and r["kind"] == "generate"]
        assert len(gk) == 1
        gcalls = [r for r in det if r["t"] == "span"
                  and r["kind"] == "node_call"
                  and str(r.get("scope") or "").endswith(".gen[0]")]
        assert len(gcalls) == 1

    def test_once_writes_generate_span_under_loop(self, svc, ws):
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        _write_body(ws, "lst.runbook", GEN_LIST_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "items", "items": [],
                       "binds": [{"slot": "sq.x"}], "trace": "audit"})
        bp["params"]["generator"] = {
            "enabled": True, "path": "lst.runbook",
            "mode": "once", "feed": "none",
            "in": [], "out": [{"port": "g.out", "to": "sq.x"}]}
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"
        idx = _jsonl(ws / "audit.tracebook")
        gens = [r for r in idx if r["t"] == "span"
                and r["kind"] == "generate"]
        assert len(gens) == 1
        assert gens[0]["parent"] == "sp_bp"
        iters = [r for r in idx if r["t"] == "span"
                 and r["kind"] == "iteration"]
        assert len(iters) == 3

    def test_generate_stress_ordering(self, svc, ws):
        """8-iteration materialize campaign — the journal's chronology
        per iteration is propose → generate(+gen calls) → iteration
        (+body calls); every span carries run_id and a sane parent."""
        _write_body(ws, "sq.runbook", SQUARE_BODY)
        _write_body(ws, "gen.runbook", GEN_BODY)
        bp = _bp("bp", "sq.runbook",
                 output_map=[{"name": "out", "node": "sq",
                              "port": "out"}],
                 loop={"source": "step", "decider": "search",
                       "binds": [{"slot": "sq.x"}],
                       "max_iterations": 8, "trace": "audit"},
                 optimizer={"policy": "grid",
                            "scores": [{"out": "out", "weight": 1}],
                            "tunables": [{"target": "mk.x",
                                          "values": list(range(8))}]})
        bp["params"]["generator"] = {
            "enabled": True, "path": "gen.runbook",
            "mode": "materialize", "feed": "proposer",
            "in": [{"slot": "mk.x", "from": "feed"}],
            "out": [{"port": "mk.out", "to": "sq.x"}]}
        rid = _cast(svc, _doc([bp], []), ws)
        assert _wait(svc, rid) == "completed"

        idx = _jsonl(ws / "audit.tracebook")
        spans = [r for r in idx if r["t"] == "span"]
        # every span is run-attributed
        assert all(r["run_id"] == rid for r in spans)
        # per-iteration chronology: proposal, generate, gen call,
        # body call, iteration — all under one iter span
        for i in range(8):
            it = f"sp_bp[{i}]"
            prop = next(r for r in spans
                        if r["span"] == f"{it}/propose")
            gen = next(r for r in spans
                       if r["span"] == f"{it}/generate")
            gcall = next(r for r in spans
                         if r["parent"] == f"{it}/generate")
            bcall = next(r for r in spans
                         if r["parent"] == it
                         and r["kind"] == "node_call")
            ver = next(r for r in spans
                       if r["span"] == it and r["kind"] == "iteration")
            assert prop["attrs"]["proposed_by"] == \
                "policy:grid+gen:gen"
            assert gen["attrs"]["outs"]["sq.x"] == (i * 10)
            assert gcall["scope"].endswith(f".gen[{i}]")
            assert bcall["scope"].endswith(f"bp[{i}]")
            assert ver["attrs"]["scores"]["out"] == (i * 10) ** 2
        dets = sorted((ws / "audit").glob("*.minitrace"))
        assert len(dets) == 8
