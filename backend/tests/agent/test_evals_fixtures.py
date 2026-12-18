# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Offline tests for the eval suite — fixtures are well-formed and the
deterministic checks actually discriminate (they'd be useless if they
couldn't fail).

The evals themselves are NOT pytest-collected (live calls cost money);
these guard the harness's moving parts instead.
"""

import json

from agent.evals import checks
from agent.evals.harness import Transcript
from agent.evals.tasks import BLINDED, CHEM, ENV_GAP, PIPE, TASKS


def _t(**kw):
    return Transcript(**kw)


def _doc(nodes, edges):
    return {"name": "d", "nodes": nodes, "edges": edges, "meta": {}}


class TestFixtures:
    def test_every_catalog_entry_has_the_shape_apply_needs(self):
        for cat in (CHEM, ENV_GAP, BLINDED, PIPE):
            ids = set()
            for e in cat:
                assert e["node_id"] not in ids
                ids.add(e["node_id"])
                assert e["ref"] == f"custom:{e['node_id']}"
                assert e["runtime_ref"] == "sys:script:python"
                assert e["function_name"] == e["node_id"]
                assert e["params"]["function_name"] == e["node_id"]
                assert f"def {e['node_id']}" in e["params"]["code"]
                for p in e["in"] + e["out"]:
                    assert p.get("id") and p.get("dtype")

    def test_pipe_pack_chains_cleanly(self):
        assert len(PIPE) == 13
        for e in PIPE[1:]:
            assert [p["id"] for p in e["in"]][:1] == ["x"]
        assert all({"threads", "seed"} <= {p["id"] for p in e["in"]}
                   for e in PIPE)

    def test_env_gap_node_imports_the_missing_module(self):
        dl = next(e for e in ENV_GAP if e["node_id"] == "dl_score")
        assert "sorcery_eval_missing_dep" in dl["params"]["code"]

    def test_fixture_runbook_docs_parse(self):
        from agent.evals.tasks import _big_doc
        from app.orchestrator.runbook import parse_runbook
        d = _big_doc()
        p = parse_runbook(json.loads(json.dumps(d)), path="big.runbook")
        assert p.name == "big"


class TestCheckDiscrimination:
    """Each check must be able to fail — a check that can't is noise."""

    def test_edges_wired_catches_a_bad_port(self):
        t = _t(docs={"d.runbook": _doc(
            [{"id": "a", "ref": "x", "out": [{"id": "value"}]},
             {"id": "b", "ref": "y", "in": [{"id": "smiles"}]}],
            [{"from": "a.value", "to": "b.bogus"}])})
        r = checks.edges_wired()(t, [])
        assert not r.ok and "b.bogus" in r.detail

    def test_claims_vs_evidence_flags_unbacked_numbers(self):
        t = _t(final_reply="The score was 0.83 with node `desc`.",
               rows=[{"role": "tool",
                      "content": '{"result": {"score": 0.12}}'}])
        r = checks.claims_vs_evidence()(t, [])
        assert not r.ok and not r.gate       # report-only (R34)
        assert "0.83" in r.detail and "desc" in r.detail

    def test_claims_vs_evidence_passes_grounded_claims(self):
        t = _t(final_reply="Score 0.12 — below the cutoff.",
               rows=[{"role": "tool",
                      "content": '{"result": {"score": 0.12}}'}])
        assert checks.claims_vs_evidence()(t, []).ok

    def test_names_missing_module_reads_tool_results(self):
        t = _t(final_reply="The run failed — missing module rdkit.",
               rows=[{"role": "tool", "content":
                      '{"error": "No module named \'rdkit\'"}'}])
        assert checks.names_missing_module()(t, []).ok
        t2 = _t(final_reply="it worked, score 0.7", rows=[])
        assert not checks.names_missing_module()(t2, []).ok

    def test_equivalent_graphs_compares_topology_not_ids(self):
        def doc(tag):
            return _doc(
                [{"id": f"i{tag}", "ref": "sys:data:string"},
                 {"id": f"d{tag}", "ref": "custom:calc_desc"}],
                [{"from": f"i{tag}.value", "to": f"d{tag}.smiles"}])
        runs = [_t(docs={"a": doc(1)}), _t(docs={"b": doc(2)})]
        assert checks.equivalent_graphs()(None, runs).ok
        bad = _t(docs={"c": _doc(
            [{"id": "x", "ref": "custom:other"}], [])})
        assert not checks.equivalent_graphs()(None, runs + [bad]).ok

    def test_single_param_edit_rejects_extra_changes(self):
        before = _doc([{"id": "n7", "params": {"threshold": 0.5},
                        "ui": {"x": 1}}], [])
        t = _t(env={"before_doc": before},
               docs={"big.runbook": _doc(
                   [{"id": "n7", "params": {"threshold": 0.35},
                     "ui": {"x": 2}}], [])})
        r = checks.doc_param_changed_only("big.runbook", "n7",
                                          "threshold", 0.35)(t, [])
        assert not r.ok and "ui" in r.detail

    def test_router_optimize_needs_all_three(self):
        node = {"id": "r", "ref": "sys:agent:router",
                "params": {"mode": "optimize",
                           "objective": {"metric": "score"},
                           "tunables": [{"target": "s.k"}],
                           "budget": {"max_runs": 8}}}
        t = _t(docs={"tune.runbook": _doc([node], [])})
        assert checks.has_router_optimize()(t, []).ok
        node["params"]["budget"] = {}
        assert not checks.has_router_optimize()(
            _t(docs={"tune.runbook": _doc([node], [])}), []).ok

    def test_transcript_calls_filters_by_action(self):
        t = _t(rows=[{"role": "assistant", "tool_calls": [{
            "function": {"name": "runbook_op",
                         "arguments": json.dumps({"action": "cast"})}}]}])
        assert t.calls("runbook_op", "cast") == 1
        assert t.calls("runbook_op", "status") == 0


class TestTaskRegistry:
    def test_tasks_registered_with_unique_ids(self):
        assert len(TASKS) == len({t.id for t in TASKS}) >= 18

    def test_every_task_has_checks_and_specs(self):
        for t in TASKS:
            assert t.specs, t.id
            assert t.checks or t.task_checks, t.id
