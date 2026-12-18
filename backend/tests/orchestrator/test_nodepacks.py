# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Node packs — the palette ⚙ upload path:

  - validate_pack analyzes each node statically (no execution) and
    reports health: derived handles vs declared metadata
  - every node in the real rdkit corpus validates healthy
  - broken specs produce named issues, never exceptions
  - install persists only healthy nodes; re-upload replaces
"""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.orchestrator.nodepacks import (  # noqa: E402
    CustomNodeStore, validate_node_spec, validate_pack)

RDKIT = Path("/app/extension-hub-repos/rdkit/rdkit.json")
HAVE_RDKIT = RDKIT.exists()
NODES = json.loads(RDKIT.read_text()) if HAVE_RDKIT else []

GOOD = {
    "node_id": "hub_upper",
    "title": "Shout",
    "function_name": "shout",
    "language": "python",
    "source_code": "def shout(value, tail=\"!\"):\n"
                   "    return {\"shouted\": value.upper() + tail}\n",
    "inputs": [{"id": "input_0", "name": "value", "type": "string",
                "description": "text to shout"}],
    "outputs": [{"id": "output_0", "name": "shouted", "type": "string"}],
}


# ── validation ─────────────────────────────────────────────────────────────

def test_valid_node_reports_derived_handles():
    r = validate_node_spec(GOOD)
    assert r["ok"] and not r["issues"]
    assert r["derived"]["in"] == [
        {"name": "value", "dtype": "any"},   # unannotated, undeclared-default
        {"name": "tail", "dtype": "string"},
    ]
    assert [o["name"] for o in r["derived"]["out"]] == ["shouted"]
    # installable node: derived ports enriched with declared metadata —
    # declared "string" lands where the analyzer could only say "any"
    n = r["node"]
    assert n["ref"] == "sys:script:python"
    assert n["params"]["function_name"] == "shout"
    assert n["params"]["code"] == GOOD["source_code"]
    assert n["in"][0]["description"] == "text to shout"
    assert n["in"][0]["dtype"] == "string"


def test_input_defaults_persist_into_installable_ports():
    """the analyzer reads signature literals (tail="!") — the merged
    installable port must carry them, or the canvas's convert-defaults
    feature has nothing true to externalize"""
    r = validate_node_spec(GOOD)
    assert r["ok"]
    ports = {p["name"]: p for p in r["node"]["in"]}
    assert ports["tail"]["default"] == "!"
    # no-default params keep the key absent — None is ambiguous (no
    # default vs literal None) and neither is worth a socket
    assert "default" not in ports["value"]


def test_declared_vs_derived_drift_is_an_issue():
    spec = dict(GOOD, inputs=[{"name": "missing_param", "type": "string"}])
    r = validate_node_spec(spec)
    assert not r["ok"]
    assert any(i["code"] == "declared_input_missing" for i in r["issues"])


def test_output_drift_flagged():
    spec = dict(GOOD, outputs=[{"name": "nope", "type": "string"}])
    r = validate_node_spec(spec)
    assert any(i["code"] == "declared_output_missing" for i in r["issues"])


def test_broken_specs_never_raise():
    for spec in ({"source_code": "def f():\n"},            # no function_name
                 {"function_name": "f", "language": "cobol",
                  "source_code": "x"},
                 {"function_name": "f", "source_code": ""},
                 {"function_name": "gone",
                  "source_code": "def other():\n    pass\n"}):
        r = validate_node_spec(spec)
        assert not r["ok"] and r["issues"]


def test_pack_report_counts():
    report = validate_pack({"pack": "t", "nodes": [GOOD, {"bad": 1}]})
    assert report["total"] == 2 and report["healthy"] == 1
    assert not report["ok"]


def test_pack_shape_guards():
    assert not validate_pack("junk")["nodes"]
    assert not validate_pack({"nodes": "junk"})["nodes"]


# ── the real corpus ─────────────────────────────────────────────────────────

@pytest.mark.skipif(not HAVE_RDKIT, reason="rdkit hub corpus not present")
@pytest.mark.parametrize("spec", NODES, ids=[n["function_name"] for n in NODES])
def test_rdkit_corpus_all_healthy(spec):
    r = validate_node_spec(spec)
    assert r["ok"], f"{spec['function_name']}: {r['issues']}"
    # derived out-ports cover every declared output
    declared_out = {p.get("name") or p.get("id") for p in spec.get("outputs", [])}
    derived_out = {p["name"] for p in r["node"]["out"]}
    assert declared_out <= derived_out


# ── persistence ──────────────────────────────────────────────────────────────

def test_custom_node_store_roundtrip(store):
    cn = CustomNodeStore(store)
    assert cn.list() == []
    entries = [{"node_id": "n1", "title": "One", "in": [], "out": []},
               {"node_id": "n2", "title": "Two", "in": [], "out": []}]
    cn.put_many(entries)
    assert [e["node_id"] for e in cn.list()] == ["n1", "n2"]
    assert cn.get("n1")["title"] == "One"
    assert cn.get("n1")["installed_at"]

    # re-upload replaces the same id (recompile semantics)
    cn.put_many([{"node_id": "n1", "title": "One v2", "in": [], "out": []}])
    assert cn.get("n1")["title"] == "One v2"
    assert len(cn.list()) == 2

    assert cn.delete("n1") and not cn.delete("n1")
    assert [e["node_id"] for e in cn.list()] == ["n2"]


# ── search ───────────────────────────────────────────────────────────────────

def _search_fixture(cn: CustomNodeStore) -> None:
    cn.put_many([
        {"node_id": "dl", "title": "Drug Likeness", "pack": "rdkit",
         "language": "python", "function_name": "drug_likeness",
         "description": "QED + Lipinski RO5",
         "tags": ["chem", "qsar"], "in": [], "out": []},
        {"node_id": "vol", "title": "Volume", "pack": "rdkit",
         "language": "python", "function_name": "calc_volume",
         "description": "molecular volume estimate",
         "tags": ["chem"], "in": [], "out": []},
        {"node_id": "lm", "title": "Linear Model", "pack": "stats",
         "language": "r", "function_name": "lm",
         "description": "fits a linear model",
         "tags": ["stats"], "in": [], "out": []},
    ])


def test_search_matches_every_field(store):
    cn = CustomNodeStore(store)
    _search_fixture(cn)
    for q, want in [
        ("likeness", ["dl"]),          # title
        ("lipinski", ["dl"]),          # description
        ("rdkit", ["dl", "vol"]),      # pack
        ("calc_volume", ["vol"]),      # function_name
        ("python", ["dl", "vol"]),     # language
        ("qsar", ["dl"]),              # tag
        ("dl", ["dl"]),                # node_id
    ]:
        assert {e["node_id"] for e in cn.search(q)} == set(want)


def test_search_terms_AND_and_title_hits_rank_first(store):
    cn = CustomNodeStore(store)
    _search_fixture(cn)
    # multi-term: every term must appear somewhere — "python chem"
    # narrows to python nodes tagged chem, dropping the r node and
    # the python node that lacks a chem mention
    assert [e["node_id"] for e in cn.search("python stats")] == []
    assert {e["node_id"] for e in cn.search("python rdkit")} == {"dl", "vol"}
    # a term that only a tag carries still participates
    assert [e["node_id"] for e in cn.search("python qsar")] == ["dl"]
    # ranking: a title hit outranks a description/pack hit
    assert cn.search("model")[0]["node_id"] == "lm"
    assert cn.search("likeness")[0]["node_id"] == "dl"


def test_search_empty_query_lists_all(store):
    cn = CustomNodeStore(store)
    _search_fixture(cn)
    assert len(cn.search("")) == 3
    assert len(cn.search("   ")) == 3
