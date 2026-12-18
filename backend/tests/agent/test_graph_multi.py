# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Multi-graph knowledge store — the agent-facing contract. Written as
the questions an agent actually asks: where does X live, do these two
investigations overlap, merge them, record a complex, add a fact."""

import httpx
import pytest

from app.agent.catalog import CatalogError, dispatch as cat
from app.agent.context import _graph_lines
from app.agent.tools import dispatch
from tests.agent.test_extract import UNIPROT_RECORD, STRING_NETWORK
from tests.agent.test_web_cron import _patch_http


def q(ctx, op, **p):
    return cat(ctx, "graph", op, p)["result"]


def err(ctx, op, **p):
    with pytest.raises(CatalogError) as e:
        cat(ctx, "graph", op, p)
    return e.value


def node(i, label, t="protein"):
    return {"id": i, "label": label, "node_type": t}


def edge(a, b, rel="interacts_with", **kw):
    return {"source": a, "target": b, "relation": rel, **kw}


@pytest.fixture()
def world(ctx):
    """two investigations that share TP53"""
    a = q(ctx, "create", title="Apoptosis")["graph_id"]
    r = q(ctx, "create", title="DNA repair")["graph_id"]
    for gid, nodes, edges in (
        (a, [node("u:P04637", "Cellular tumor antigen p53"),
             node("u:Q00987", "MDM2"), node("path:1", "Apoptosis", "pathway")],
         [edge("u:P04637", "u:Q00987", evidence=["string"]),
          edge("u:P04637", "path:1", "participates_in")]),
        (r, [node("u:P04637", "Cellular tumor antigen p53"),
             node("u:P09874", "PARP1"), node("u:P38398", "BRCA1")],
         [edge("u:P04637", "u:P09874", confidence="inferred"),
          edge("u:P09874", "u:P38398", evidence=["string"])]),
    ):
        for n in nodes:
            q(ctx, "add_node", node=n, graph_id=gid)
        for e in edges:
            q(ctx, "add_edge", edge=e, graph_id=gid)
    return a, r


class TestSearch:
    def test_natural_question_filters_by_type_word_and_ranks_the_name(
            self, ctx, world):
        a, _ = world
        res = q(ctx, "search", query="which proteins interact with MDM2",
                graph_id=a)
        assert res["results"][0]["label"] == "MDM2"
        assert all(r["type"] == "protein" for r in res["results"])
        assert "Apoptosis" not in {r["label"] for r in res["results"]}

    def test_search_reads_properties_and_xrefs_not_just_labels(self, ctx, world):
        a, _ = world
        q(ctx, "update_node", node_id="u:Q00987",
          properties={"function": "E3 ubiquitin ligase"}, xrefs=["hgnc:6973"],
          graph_id=a)
        assert q(ctx, "search", query="ubiquitin ligase",
                 graph_id=a)["results"][0]["id"] == "u:Q00987"
        assert q(ctx, "search", query="hgnc:6973",
                 graph_id=a)["results"][0]["id"] == "u:Q00987"

    def test_search_all_graphs_says_where_each_hit_lives(self, ctx, world):
        a, r = world
        rows = q(ctx, "search", query="p53", graph_id="*")["results"]
        assert {x["graph_id"] for x in rows} == {a, r}

    def test_relation_filter_and_empty_query_errors(self, ctx, world):
        a, _ = world
        res = q(ctx, "search", relation="participates_in", graph_id=a)
        assert {x["id"] for x in res["results"]} == {"u:P04637", "path:1"}
        assert err(ctx, "search", graph_id=a).code == "bad_args"

    def test_no_match_is_honest_zero(self, ctx, world):
        a, _ = world
        assert q(ctx, "search", query="zzzzqx", graph_id=a)["total"] == 0


class TestDescribe:
    def test_graph_overview_orients_and_lists_other_graphs(self, ctx, world):
        a, r = world
        d = q(ctx, "describe", graph_id=a)
        assert d["nodes"] == 3 and d["edges"] == 2
        assert d["confidence"] == {"extracted": 1, "inferred": 1}
        assert d["hubs"][0]["label"] == "Cellular tumor antigen p53"
        assert [g["id"] for g in d["other_graphs"]] == [r]

    def test_node_description_groups_relations_compactly(self, ctx, world):
        a, _ = world
        d = q(ctx, "describe", node_id="u:P04637", graph_id=a)
        assert d["degree"] == 2
        assert d["relations"]["interacts_with"]["out"] == 1
        assert d["relations"]["participates_in"]["examples"][0]["label"] == "Apoptosis"

    def test_unknown_node_is_typed_with_near_matches(self, ctx, world):
        a, _ = world
        e = err(ctx, "describe", node_id="P04637", graph_id=a)
        assert e.code == "not_found" and "u:P04637" in e.message


class TestUpdate:
    def test_update_node_merges_and_reports_changes(self, ctx, world):
        a, _ = world
        r = q(ctx, "update_node", node_id="u:Q00987", label="MDM2 (E3 ligase)",
              properties={"organism": "human"}, graph_id=a)
        assert r["changed"] == ["label", "properties"]
        n = q(ctx, "get", node_id="u:Q00987", graph_id=a)
        assert n["label"] == "MDM2 (E3 ligase)"
        assert n["properties"]["organism"] == "human"
        q(ctx, "update_node", node_id="u:Q00987",
          properties={"extra": 1}, graph_id=a)
        assert q(ctx, "get", node_id="u:Q00987",
                 graph_id=a)["properties"] == {"organism": "human", "extra": 1}

    def test_update_validates_and_does_not_create(self, ctx, world):
        a, _ = world
        assert err(ctx, "update_node", node_id="u:Q00987",
                   graph_id=a).code == "bad_args"
        assert err(ctx, "update_node", node_id="nope", label="x",
                   graph_id=a).code == "not_found"
        assert q(ctx, "stats", graph_id=a)["nodes"] == 3

    def test_reingest_does_not_clobber_curated_properties(self, ctx):
        q(ctx, "ingest", provider="uniprot", data=UNIPROT_RECORD)
        q(ctx, "update_node", node_id="gene:TP53",
          properties={"note": "curated"})
        q(ctx, "ingest", provider="uniprot", data=UNIPROT_RECORD)
        assert q(ctx, "get", node_id="gene:TP53")["properties"]["note"] == "curated"


class TestHyperedge:
    def test_complex_becomes_interaction_node_with_participants(self, ctx, world):
        _, r = world
        out = q(ctx, "add_hyperedge", label="p53-PARP1-BRCA1 complex",
                members=["u:P04637", "u:P09874", "u:P38398"], graph_id=r)
        assert out["added"] and out["confidence"] == "inferred"
        hid = out["hyperedge"]
        d = q(ctx, "describe", node_id=hid, graph_id=r)
        assert d["node"]["node_type"] == "interaction"
        assert d["node"]["properties"]["arity"] == 3
        assert d["relations"]["has_participant"]["out"] == 3
        # idempotent
        assert q(ctx, "add_hyperedge", label="p53-PARP1-BRCA1 complex",
                 members=["u:P04637", "u:P09874", "u:P38398"],
                 graph_id=r)["added"] is False
        # member's view shows the complex
        assert q(ctx, "describe", node_id="u:P09874",
                 graph_id=r)["relations"]["has_participant"]["in"] == 1

    def test_evidence_earns_extracted_and_bad_input_is_typed(self, ctx, world):
        _, r = world
        out = q(ctx, "add_hyperedge", label="ev", evidence=["PMID:1"],
                members=["u:P09874", "u:P38398"], graph_id=r)
        assert out["confidence"] == "extracted"
        assert err(ctx, "add_hyperedge", label="x", members=["u:P09874"],
                   graph_id=r).code == "bad_args"
        assert err(ctx, "add_hyperedge", label="x",
                   members=["u:P09874", "ghost"], graph_id=r).code == "not_found"
        assert q(ctx, "stats", graph_id=r)["nodes"] == 4  # 3 + the evidence hyperedge only


class TestOverlapAndCombine:
    def test_overlap_finds_the_bridge_entity(self, ctx, world):
        a, r = world
        o = q(ctx, "overlap", graph_ids=[a, r])
        p = o["pairs"][0]
        assert p["shared"] == 1 and p["samples"][0]["id"] == "u:P04637"
        assert p["jaccard"] == round(1 / 5, 3)

    def test_combine_unions_into_new_graph_and_leaves_sources(self, ctx, world):
        a, r = world
        out = q(ctx, "combine", graph_ids=[a, r], title="p53 landscape")
        gid = out["graph_id"]
        assert out["nodes"] == 5 and out["edges"] == 4
        assert out["shared_nodes"] == 1 and out["members"] == [a, r]
        assert q(ctx, "stats", graph_id=a)["nodes"] == 3
        assert q(ctx, "stats", graph_id=r)["nodes"] == 3
        bridge = q(ctx, "get", node_id="u:P04637", graph_id=gid)
        assert bridge["properties"]["in_graphs"] == f"{a},{r}"
        listed = {g["id"]: g for g in q(ctx, "list")}
        assert listed[gid]["kind"] == "combined"
        assert listed[gid]["members"] == [a, r]
        # the combined graph is a normal graph — paths cross the seam
        # directed: MDM2 has no outgoing edge; undirected crosses the seam
        assert q(ctx, "path", source="u:Q00987", target="u:P38398",
                 graph_id=gid) == []
        paths = q(ctx, "path", source="u:Q00987", target="u:P38398",
                  undirected=True, graph_id=gid)
        assert paths[0] == ["u:Q00987", "u:P04637", "u:P09874", "u:P38398"]

    def test_combine_prefers_extracted_over_inferred_duplicate(self, ctx):
        a = q(ctx, "create", title="A")["graph_id"]
        b = q(ctx, "create", title="B")["graph_id"]
        for gid, conf in ((a, "inferred"), (b, "extracted")):
            q(ctx, "add_node", node=node("x", "X"), graph_id=gid)
            q(ctx, "add_node", node=node("y", "Y"), graph_id=gid)
            q(ctx, "add_edge", edge=edge("x", "y", confidence=conf,
                                         evidence=["e"] if conf == "extracted" else []),
              graph_id=gid)
        gid = q(ctx, "combine", graph_ids=[a, b], title="AB")["graph_id"]
        e = q(ctx, "subgraph", node_ids=["x", "y"], graph_id=gid)["edges"]
        assert len(e) == 1 and e[0]["confidence"] == "extracted"

    def test_combine_can_include_the_default_graph_and_titles_collide_safely(
            self, ctx, world):
        a, _ = world
        q(ctx, "add_node", node=node("m", "Main thing"))
        one = q(ctx, "combine", graph_ids=["main", a], title="mix")
        two = q(ctx, "combine", graph_ids=["main", a], title="mix")
        assert one["graph_id"] == "mix" and two["graph_id"] == "mix-2"

    def test_combine_errors_are_typed(self, ctx, world):
        a, _ = world
        assert err(ctx, "combine", graph_ids=[a]).code == "bad_args"
        assert err(ctx, "combine", graph_ids=[a, "ghost"]).code == "not_found"
        assert err(ctx, "overlap", graph_ids=[a]).code == "bad_args"


class TestScopeSafety:
    def test_star_only_for_read_scopes(self, ctx, world):
        for op, p in (("stats", {}), ("add_node", {"node": node("z", "Z")}),
                      ("clear", {}), ("neighbors", {"node_id": "u:P04637"})):
            assert err(ctx, op, graph_id="*", **p).code == "bad_args"
        assert q(ctx, "stats")["nodes"] == 0  # default graph untouched

    def test_default_graph_unaffected_by_named_writes(self, ctx, world):
        assert q(ctx, "stats")["nodes"] == 0
        assert {g["id"] for g in q(ctx, "list")} == set(world)


class TestBoundedOutput:
    def test_neighborhood_and_cytoscape_cap_for_context(self, ctx):
        q(ctx, "add_node", node=node("hub", "Hub"))
        for i in range(30):
            q(ctx, "add_node", node=node(f"n{i}", f"N{i}"))
            q(ctx, "add_edge", edge=edge("hub", f"n{i}"))
        nb = q(ctx, "neighborhood", node_id="hub", radius=1, limit=10)
        assert nb["truncated"] and nb["total_nodes"] == 31
        assert len(nb["nodes"]) == 10
        assert "hub" in {n["id"] for n in nb["nodes"]}
        full = q(ctx, "neighborhood", node_id="hub", radius=1)
        assert "truncated" not in full and len(full["nodes"]) == 31
        cy = q(ctx, "cytoscape", limit=5)
        assert sum(1 for el in cy["elements"]
                   if "relation" not in el["data"]) == 5


class TestAgentWiring:
    def test_context_recall_surfaces_named_graph_entities(self, ctx, world):
        _, r = world
        lines = _graph_lines(ctx, "what do we know about PARP1",
                             {"what", "know", "parp1"})
        assert any("PARP1" in l and f"graph_id={r}" in l for l in lines)

    def test_bio_fetch_ingests_into_the_named_graph_and_not_main(
            self, ctx, monkeypatch):
        _patch_http(monkeypatch, lambda req: httpx.Response(200, json=UNIPROT_RECORD))
        gid = q(ctx, "create", title="Fetch target")["graph_id"]
        args = {"action": "call", "provider": "uniprot",
                "endpoint": "/uniprotkb/{accession}",
                "params": {"accession": "P04637"}, "ingest": True}
        out = dispatch(ctx, "bio_fetch", {**args, "graph_id": gid})
        assert out["ok"], out
        assert q(ctx, "stats", graph_id=gid)["nodes"] == 5
        assert q(ctx, "stats")["nodes"] == 0
        # same record, different target — cache must not swallow the ingest
        out2 = dispatch(ctx, "bio_fetch", args)
        assert out2["ok"] and out2["result"]["graph"]["extracted"] is True
        assert q(ctx, "stats")["nodes"] == 5

    def test_ingest_after_clear_repopulates_not_served_from_cache(
            self, ctx, monkeypatch):
        _patch_http(monkeypatch, lambda req: httpx.Response(200, json=UNIPROT_RECORD))
        args = {"action": "call", "provider": "uniprot",
                "endpoint": "/uniprotkb/{accession}",
                "params": {"accession": "P04637"}, "ingest": True}
        assert dispatch(ctx, "bio_fetch", args)["ok"]
        q(ctx, "clear")
        assert q(ctx, "stats")["nodes"] == 0
        out = dispatch(ctx, "bio_fetch", args)
        assert out["ok"] and q(ctx, "stats")["nodes"] == 5


class TestQueriesAgentsActuallyAsk:
    def test_neighbors_filter_by_type_and_relation_and_keep_identity(
            self, ctx):
        q(ctx, "ingest", provider="uniprot", data=UNIPROT_RECORD)
        by_type = q(ctx, "neighbors", node_id="uniprot:P04637",
                    node_type="go_term")
        assert by_type and all(r["node_type"] == "go_term" for r in by_type)
        by_rel = q(ctx, "neighbors", node_id="uniprot:P04637",
                   relation="encodes")
        assert [r["id"] for r in by_rel] == ["gene:TP53"]
        # a projection must never drop the id, and may reach properties
        q(ctx, "update_node", node_id="gene:TP53",
          properties={"in_graphs": "a,b"})
        rows = q(ctx, "neighbors", node_id="uniprot:P04637",
                 relation="encodes", fields=["in_graphs"])
        assert rows == [{"id": "gene:TP53", "label": "TP53",
                         "in_graphs": "a,b"}]

    def test_path_can_skip_generic_annotation_hubs(self, ctx):
        # two proteins linked ONLY through a shared GO term
        for i, lab, t in (("p1", "P1", "protein"), ("p2", "P2", "protein"),
                          ("go:1", "DNA binding", "go_term")):
            q(ctx, "add_node", node=node(i, lab, t))
        q(ctx, "add_edge", edge=edge("p1", "go:1", "xref"))
        q(ctx, "add_edge", edge=edge("p2", "go:1", "xref"))
        assert q(ctx, "path", source="p1", target="p2",
                 undirected=True) == [["p1", "go:1", "p2"]]
        assert q(ctx, "path", source="p1", target="p2", undirected=True,
                 exclude_types=["go_term"]) == []
        assert q(ctx, "path", source="p1", target="p2", undirected=True,
                 exclude_relations=["xref"]) == []

    def test_path_limit_and_shortest_first(self, ctx):
        q(ctx, "add_node", node=node("a", "A"))
        q(ctx, "add_node", node=node("z", "Z"))
        for i in range(15):
            q(ctx, "add_node", node=node(f"m{i}", f"M{i}"))
            q(ctx, "add_edge", edge=edge("a", f"m{i}"))
            q(ctx, "add_edge", edge=edge(f"m{i}", "z"))
        q(ctx, "add_edge", edge=edge("a", "z"))
        ps = q(ctx, "path", source="a", target="z")
        assert len(ps) == 10 and ps[0] == ["a", "z"]

    def test_same_entity_different_provider_ids_is_surfaced_then_linked(
            self, ctx):
        a = q(ctx, "create", title="UniProt side")["graph_id"]
        b = q(ctx, "create", title="STRING side")["graph_id"]
        q(ctx, "add_node", node=node("gene:TP53", "TP53", "gene"), graph_id=a)
        q(ctx, "add_node", node=node("uniprot:P04637", "p53"), graph_id=a)
        q(ctx, "add_edge", edge=edge("gene:TP53", "uniprot:P04637",
                                     "encodes", evidence=["u"]), graph_id=a)
        q(ctx, "add_node", node=node("protein:TP53", "TP53"), graph_id=b)
        q(ctx, "add_node", node=node("protein:MDM2", "MDM2"), graph_id=b)
        q(ctx, "add_edge", edge=edge("protein:TP53", "protein:MDM2",
                                     evidence=["s"]), graph_id=b)
        o = q(ctx, "overlap", graph_ids=[a, b])
        assert o["pairs"][0]["shared"] == 0           # ids don't match…
        sn = o["same_name_different_id"]
        assert sn[0]["name"] == "tp53"                # …but the name does
        # unlinked combine: the two graphs stay disconnected islands
        off = q(ctx, "combine", graph_ids=[a, b], title="off",
                link_same_label=False)
        assert off["same_as_links"] == 0
        assert q(ctx, "path", source="uniprot:P04637", target="protein:MDM2",
                 undirected=True, graph_id=off["graph_id"]) == []
        # linked (default): honest inferred same_as bridges the seam
        on = q(ctx, "combine", graph_ids=[a, b], title="on")
        assert on["same_as_links"] == 1
        gid = on["graph_id"]
        sa = q(ctx, "subgraph", node_ids=["gene:TP53", "protein:TP53"],
               graph_id=gid)["edges"]
        assert sa[0]["relation"] == "same_as"
        assert sa[0]["confidence"] == "inferred"
        route = q(ctx, "path", source="uniprot:P04637",
                  target="protein:MDM2", undirected=True, graph_id=gid)
        assert route == [["uniprot:P04637", "gene:TP53", "protein:TP53",
                          "protein:MDM2"]]


class TestCombinedRefresh:
    def test_refresh_pulls_new_member_data_and_keeps_curation(self, ctx, world):
        a, r = world
        gid = q(ctx, "combine", graph_ids=[a, r], title="hyper")["graph_id"]
        # curate the combined graph + grow a member afterwards
        q(ctx, "add_hyperedge", label="p53 complex",
          members=["u:P04637", "u:Q00987"], graph_id=gid)
        q(ctx, "update_node", node_id="u:Q00987",
          properties={"note": "curated"}, graph_id=gid)
        q(ctx, "add_node", node=node("u:P51587", "BRCA2"), graph_id=r)
        q(ctx, "add_edge", edge=edge("u:P38398", "u:P51587",
                                     evidence=["s"]), graph_id=r)
        before = q(ctx, "stats", graph_id=gid)["nodes"]
        out = q(ctx, "combine", graph_id=gid)       # members default
        assert out["refreshed"] and out["graph_id"] == gid
        assert out["added_nodes"] == 1 and out["added_edges"] == 1
        assert q(ctx, "stats", graph_id=gid)["nodes"] == before + 1
        got = q(ctx, "get", node_id="u:Q00987", graph_id=gid)
        assert got["properties"]["note"] == "curated"
        assert q(ctx, "find", label_contains="p53 complex", graph_id=gid)
        # idempotent
        again = q(ctx, "combine", graph_id=gid)
        assert again["added_nodes"] == 0 and again["added_edges"] == 0

    def test_graph_id_on_a_plain_graph_is_not_a_refresh(self, ctx, world):
        a, r = world
        assert err(ctx, "combine", graph_id=a).code == "bad_args"
        assert err(ctx, "combine", graph_ids=[a, r],
                   graph_id="*").code == "bad_args"


class TestHonestConfidence:
    """found by driving a real agent: it passed a caveat string as
    `evidence` and got `extracted` — evidence must never upgrade a claim
    the caller explicitly marks otherwise."""

    def _two(self, ctx):
        g = q(ctx, "create", title="conf")["graph_id"]
        q(ctx, "add_node", node=node("a", "A"), graph_id=g)
        q(ctx, "add_node", node=node("b", "B"), graph_id=g)
        return g

    def test_explicit_inferred_wins_over_evidence_note(self, ctx):
        g = self._two(ctx)
        out = q(ctx, "add_hyperedge", label="claim", members=["a", "b"],
                evidence="agent-stated, not evidence-backed",
                confidence="inferred", graph_id=g)
        assert out["confidence"] == "inferred"
        edges = q(ctx, "subgraph", node_ids=[out["hyperedge"], "a", "b"],
                  graph_id=g)["edges"]
        assert {e["confidence"] for e in edges} == {"inferred"}
        # a bare-string evidence is ONE item, never exploded to characters
        assert edges[0]["evidence"] == ["agent-stated, not evidence-backed"]

    def test_extracted_requires_evidence_and_default_is_inferred(self, ctx):
        g = self._two(ctx)
        assert err(ctx, "add_hyperedge", label="x", members=["a", "b"],
                   confidence="extracted", graph_id=g).code == "bad_args"
        assert q(ctx, "add_hyperedge", label="plain", members=["a", "b"],
                 graph_id=g)["confidence"] == "inferred"
        with pytest.raises(ValueError, match="valid"):
            q(ctx, "add_hyperedge", label="y", members=["a", "b"],
              confidence="certain", graph_id=g)

    def test_add_edge_string_evidence_is_one_item(self, ctx):
        g = self._two(ctx)
        q(ctx, "add_edge", edge=edge("a", "b", evidence="PMID:12345"),
          graph_id=g)
        e = q(ctx, "subgraph", node_ids=["a", "b"], graph_id=g)["edges"][0]
        assert e["evidence"] == ["PMID:12345"] and e["confidence"] == "extracted"

    def test_refresh_reports_member_overlap_not_curated_nodes(self, ctx, world):
        a, r = world
        gid = q(ctx, "combine", graph_ids=[a, r], title="h2")["graph_id"]
        q(ctx, "add_hyperedge", label="c", members=["u:P04637", "u:Q00987"],
          graph_id=gid)
        out = q(ctx, "combine", graph_id=gid)
        assert out["shared_nodes"] == 1 and out["label_conflicts"] == 0
