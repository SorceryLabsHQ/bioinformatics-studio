# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=nodes — compact digests, ranked OR search, batched discovery.

The catalog below mimics what installed packs really look like: every
entry carries its whole script in params.code (~3k chars), which is what
made the old full-entry search cost ~15k tokens per call."""

import json

import pytest

from app.agent.catalog import CatalogError, dispatch
from app.orchestrator.nodepacks import CustomNodeStore

CODE = "def f(x):\n" + "    y = x  # filler line to mimic a real script\n" * 60


def _node(nid, title, desc, pack, ins, outs, tags=(), lang="python"):
    return {
        "node_id": nid, "ref": f"custom:{nid}", "runtime_ref":
        "sys:script:python", "title": title, "function_name": nid,
        "language": lang, "description": desc, "kind": "script",
        "params": {"code": CODE, "function_name": nid}, "env": {},
        "in": ins, "out": outs, "pack": pack, "tags": list(tags),
    }


def _p(pid, dtype="string", **kw):
    return {"id": pid, "name": pid, "dtype": dtype, **kw}


NODES = [
    _node("calc_desc", "Calculate Descriptors",
          "Compute a battery of molecular descriptors: MW, LogP, TPSA. "
          "Second sentence that must be cut.", "rdkit",
          [_p("smiles", description="SMILES of the molecule")],
          [_p("descriptors", "dict", fields=[
              "MolWt", "MolLogP", "TPSA", "NumHDonors", "NumHAcceptors",
              "NumRotatableBonds", "RingCount", "FractionCSP3"])],
          tags=["rdkit", "descriptors", "properties"]),
    _node("admet_pred", "ADMET: Predict",
          "Predict absorption, distribution, metabolism, excretion and "
          "toxicity endpoints.", "admet",
          [_p("smiles"), _p("threshold", "float", default=0.5)],
          [_p("predictions", "dict", fields=["hERG", "AMES"])],
          tags=["admet", "toxicity"]),
    _node("admet_screen", "ADMET: Screen & Flag",
          "Flag a molecule that violates ADMET thresholds.", "admet",
          [_p("predictions", "dict")], [_p("flags", "dict")],
          tags=["admet", "screen"]),
    _node("bwa_mem", "BWA-MEM Align", "Align sequencing reads to a "
          "reference genome.", "dna",
          [_p("reads", "file"), _p("threads", "int", default=4)],
          [_p("bam", "file")], tags=["alignment", "bwa"]),
    _node("macs_peaks", "MACS3 Call Peaks", "Call ChIP-seq peaks.",
          "chipseq", [_p("bam", "file")], [_p("peaks", "file")],
          tags=["chipseq", "peaks", "macs3"]),
]


@pytest.fixture()
def seeded(ctx):
    CustomNodeStore(ctx.store).put_many(json.loads(json.dumps(NODES)))
    return ctx


def q(ctx, op, **params):
    return dispatch(ctx, "nodes", op, params or None)["result"]


class TestCompactSearch:
    def test_hits_are_digests_without_source(self, seeded):
        hits = q(seeded, "search", query="descriptors")
        top = hits[0]
        assert top["node_id"] == "calc_desc"
        assert "code" not in json.dumps(top) and "filler" not in json.dumps(top)
        assert "params" not in top or "code" not in top["params"]
        assert len(json.dumps(top)) < 600       # vs ~3.5k for the full entry

    def test_digest_shows_typed_ports_defaults_and_output_fields(
            self, seeded):
        d = q(seeded, "search", query="admet predict")[0]
        assert d["node_id"] == "admet_pred"
        assert "threshold:float=0.5" in d["in"]
        out = q(seeded, "search", query="descriptors")[0]["out"][0]
        assert out.startswith("descriptors:dict{MolWt,MolLogP,TPSA")
        assert out.endswith("…}")               # more fields than shown

    def test_description_is_first_sentence_only(self, seeded):
        d = q(seeded, "search", query="descriptors")[0]
        assert "Second sentence" not in d["desc"]

    def test_default_limit_and_full_detail_are_bounded(self, seeded):
        assert len(q(seeded, "search", query="", limit=3)) == 3
        full = q(seeded, "search", query="descriptors", detail="full")
        assert "code" in full[0]["params"]       # legacy opt-in still works

    def test_compact_search_is_far_smaller_than_full(self, seeded):
        compact = json.dumps(q(seeded, "search", query="", limit=25))
        full = json.dumps(q(seeded, "search", query="", limit=25,
                            detail="full"))
        assert len(compact) * 3 < len(full)

    def test_empty_query_lists_compactly(self, seeded):
        hits = q(seeded, "search", query="", limit=25)
        assert all("code" not in json.dumps(h) for h in hits)


class TestRanking:
    def test_or_fallback_finds_nodes_the_and_search_missed(self, seeded):
        """'align reads' used to need BOTH words literally; one wrong
        word meant zero hits."""
        hits = q(seeded, "search", query="align the sequencing reads fast")
        assert hits and hits[0]["node_id"] == "bwa_mem"

    def test_synonyms_bridge_user_words_to_node_words(self, seeded):
        assert q(seeded, "search", query="toxicity")[0]["node_id"] in (
            "admet_pred", "admet_screen")
        assert q(seeded, "search", query="peaks")[0]["node_id"] == "macs_peaks"
        assert q(seeded, "search", query="mapping")[0]["node_id"] == "bwa_mem"

    def test_stemming(self, seeded):
        assert q(seeded, "search", query="descriptor")[0]["node_id"] == "calc_desc"
        assert q(seeded, "search", query="predictions")[0]["node_id"] == "admet_pred"

    def test_port_names_and_output_fields_are_searchable(self, seeded):
        assert q(seeded, "search", query="TPSA")[0]["node_id"] == "calc_desc"
        assert q(seeded, "search", query="hERG")[0]["node_id"] == "admet_pred"

    def test_full_coverage_outranks_partial(self, seeded):
        hits = q(seeded, "search", query="admet screen flag")
        assert hits[0]["node_id"] == "admet_screen"

    def test_builtin_variable_nodes_still_surface(self, seeded):
        ids = [h["node_id"] for h in q(seeded, "search", query="string")]
        assert "sys:data:string" in ids

    def test_nothing_matches_returns_empty_not_error(self, seeded):
        assert q(seeded, "search", query="zzzxqj") == []

    def test_pack_filter(self, seeded):
        hits = q(seeded, "search", query="", pack="admet", limit=25)
        assert {h["node_id"] for h in hits} == {"admet_pred", "admet_screen"}


class TestDedupeAndWordBoundaries:
    def test_same_node_from_two_packs_is_one_hit_with_an_also(self, seeded):
        twin = json.loads(json.dumps(NODES[1]))
        twin["node_id"], twin["ref"] = "admet_pred2", "custom:admet_pred2"
        twin["pack"] = "rudra/admet"
        CustomNodeStore(seeded.store).put_many([twin])
        hits = q(seeded, "search", query="admet predict")
        titles = [h["title"] for h in hits]
        assert titles.count("ADMET: Predict") == 1
        top = next(h for h in hits if h["title"] == "ADMET: Predict")
        assert len(top["also"]) == 1

    def test_short_synonyms_do_not_match_inside_longer_words(self, seeded):
        # 'convert molecule format' expands to 'mol'; 'molecular' in the
        # descriptors description must not count as a 'mol' hit
        from app.agent.catalog.nodes import _has
        assert not _has("compute molecular descriptors", "mol")
        assert _has("mol file reader", "mol")
        assert _has("longer words match as substrings", "word")


class TestSearchMany:
    def test_one_call_answers_every_capability(self, seeded):
        r = q(seeded, "search_many",
              queries=["molecular descriptors", "admet prediction",
                       "a string variable"])
        assert r["no_match"] == []
        assert r["queries"]["molecular descriptors"][0] == "custom:calc_desc"
        assert r["queries"]["admet prediction"][0] == "custom:admet_pred"
        assert r["queries"]["a string variable"][0] == "sys:data:string"
        for refs in r["queries"].values():
            for ref in refs:
                assert ref in r["nodes"]

    def test_nodes_found_by_several_queries_appear_once(self, seeded):
        r = q(seeded, "search_many", queries=["admet", "toxicity"])
        refs = [x for v in r["queries"].values() for x in v]
        assert len(refs) > len(set(refs))        # overlap exists…
        assert len(r["nodes"]) == len(set(refs))  # …but digests are deduped

    def test_reports_queries_with_no_match(self, seeded):
        r = q(seeded, "search_many", queries=["descriptors", "zzzxqj"])
        assert r["no_match"] == ["zzzxqj"]
        assert r["queries"]["zzzxqj"] == []

    def test_accepts_a_single_string(self, seeded):
        r = q(seeded, "search_many", queries="descriptors")
        assert list(r["queries"]) == ["descriptors"]

    def test_rejects_empty_and_oversized_batches(self, seeded):
        with pytest.raises(CatalogError) as e:
            q(seeded, "search_many", queries=[])
        assert e.value.code == "bad_args"
        with pytest.raises(CatalogError):
            q(seeded, "search_many", queries=[f"q{i}" for i in range(13)])


class TestGet:
    def test_get_omits_source_by_default_but_reports_its_size(self, seeded):
        e = q(seeded, "get", node_id="calc_desc")
        assert "code" not in e and "code" not in e["params"]
        assert e["code_chars"] == len(CODE)
        assert e["in"][0]["id"] == "smiles"

    def test_get_include_code_returns_source(self, seeded):
        e = q(seeded, "get", node_id="calc_desc", include_code=True)
        assert e["code"] == CODE

    def test_source_is_capped(self, seeded):
        big = _node("big", "Big", "x", "p", [], [])
        big["params"]["code"] = "x" * 20000
        CustomNodeStore(seeded.store).put_many([big])
        e = q(seeded, "get", node_id="big", include_code=True)
        assert len(e["code"]) < 6100 and e["code"].endswith("truncated")
        assert e["code_chars"] == 20000

    def test_get_does_not_mutate_the_store(self, seeded):
        q(seeded, "get", node_id="calc_desc")
        assert CustomNodeStore(seeded.store).get(
            "calc_desc")["params"]["code"] == CODE

    def test_get_many_with_nearest_for_misses(self, seeded):
        r = q(seeded, "get_many",
              node_ids=["calc_desc", "sys:data:string", "custom:admet_predict"])
        assert set(r["nodes"]) == {"calc_desc", "sys:data:string"}
        near = r["missing"]["custom:admet_predict"]
        assert near and near[0]["ref"] == "custom:admet_pred"

    def test_get_accepts_the_custom_ref_form(self, seeded):
        assert q(seeded, "get", node_id="custom:calc_desc")["title"] \
            == "Calculate Descriptors"

    def test_get_many_validates_input(self, seeded):
        with pytest.raises(CatalogError):
            q(seeded, "get_many", node_ids=[])


class TestListAndPacks:
    def test_list_is_compact_and_paged(self, seeded):
        page = q(seeded, "list", limit=3)
        assert len(page) == 3 and all("params" not in p or
                                      "code" not in p["params"] for p in page)
        rest = q(seeded, "list", limit=100, offset=3)
        assert not ({p["node_id"] for p in page}
                    & {p["node_id"] for p in rest})

    def test_by_pack_counts(self, seeded):
        counts = q(seeded, "by_pack")
        assert counts["admet"] == 2 and counts["system"] >= 10
