# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Analysis ops: weighted hubs/path, entity resolution, contradictions,
staleness, summaries, ingest provenance stamps."""

import time

import pytest

from app.agent.catalog import dispatch as cat
from tests.agent.test_graph_multi import edge, node, q
from tests.agent.test_extract import UNIPROT_RECORD


@pytest.fixture()
def g(ctx):
    gid = q(ctx, "create", title="analysis")["graph_id"]
    for n in [node("uniprot:P04637", "TP53"), node("gene:TP53", "TP53", "gene"),
              node("protein:TP53", "TP53"), node("u:MDM2", "MDM2"),
              node("u:ATM", "ATM"), node("u:CHK2", "CHK2"),
              node("go:1", "DNA binding", "go_term")]:
        q(ctx, "add_node", node=n, graph_id=gid)
    for e in [edge("uniprot:P04637", "u:MDM2", weight=0.99, evidence=["s"]),
              edge("gene:TP53", "u:ATM", weight=0.2, evidence=["s"]),
              edge("protein:TP53", "u:CHK2", weight=0.9, evidence=["s"]),
              edge("u:ATM", "u:CHK2", weight=0.95, evidence=["s"]),
              edge("u:MDM2", "go:1", "xref"), edge("u:ATM", "go:1", "xref"),
              edge("u:CHK2", "go:1", "xref")]:
        q(ctx, "add_edge", edge=e, graph_id=gid)
    return gid


def test_hubs_exclude_types_and_pagerank(ctx, g):
    raw = q(ctx, "hubs", graph_id=g)
    assert "go:1" in [h["id"] for h in raw[:4]]   # annotation noise tops degree
    clean = q(ctx, "hubs", by="pagerank", exclude_types=["go_term"], graph_id=g)
    assert all(h["id"] != "go:1" for h in clean) and "pagerank" in clean[0]
    assert q(ctx, "hubs", by="betweenness", graph_id=g)


def test_hubs_bad_by(ctx, g):
    with pytest.raises(Exception, match="degree"):
        q(ctx, "hubs", by="vibes", graph_id=g)


def test_path_min_weight_and_weighted(ctx, g):
    # gene:TP53 -> ATM is weak (0.2); weighted route to CHK2 avoids it
    assert q(ctx, "path", source="gene:TP53", target="u:CHK2",
             undirected=True, exclude_types=["go_term"], graph_id=g)
    assert q(ctx, "path", source="gene:TP53", target="u:ATM",
             undirected=True, min_weight=0.5, graph_id=g) == []
    w = q(ctx, "path", source="uniprot:P04637", target="u:ATM", weighted=True,
          undirected=True, max_hops=6, exclude_types=["go_term"], graph_id=g)
    assert w == [] or w[0][0] == "uniprot:P04637"


def test_resolve_dry_run_then_apply(ctx, g):
    plan = q(ctx, "resolve_entities", graph_id=g)
    assert plan["dry_run"] and plan["groups"] == 1
    assert plan["plan"][0]["keep"] == "uniprot:P04637"
    assert q(ctx, "stats", graph_id=g)["nodes"] == 7   # untouched
    out = q(ctx, "resolve_entities", dry_run=False, graph_id=g)
    assert out["merged_nodes"] == 2 and out["rewired_edges"] == 2
    assert q(ctx, "stats", graph_id=g)["nodes"] == 5
    node_ = q(ctx, "get", node_id="uniprot:P04637", graph_id=g)
    assert {"gene:TP53", "protein:TP53"} <= set(node_["properties"]["aliases"])
    # all three partners now hang off the canonical node, evidence kept
    nb = {n["id"] for n in q(ctx, "neighbors", node_id="uniprot:P04637",
                             graph_id=g)}
    assert {"u:MDM2", "u:ATM", "u:CHK2"} <= nb
    assert q(ctx, "resolve_entities", graph_id=g)["groups"] == 0   # idempotent


def test_conflicts_opposed_relations(ctx, g):
    q(ctx, "add_edge", edge=edge("u:ATM", "u:CHK2", "positively_regulates",
                                 evidence=["a"]), graph_id=g)
    q(ctx, "add_edge", edge=edge("u:ATM", "u:CHK2", "negatively_regulates",
                                 evidence=["b"]), graph_id=g)
    out = q(ctx, "conflicts", graph_id=g)
    assert out["count"] == 1 and out["conflicts"][0]["kind"] == "opposed_relations"
    assert q(ctx, "conflicts", graph_id=q(ctx, "create", title="empty2")
             ["graph_id"])["count"] == 0


def test_stale_and_stamps(ctx, g):
    # add_edge stamps fetched_at; force one edge old
    out = q(ctx, "stale", older_than_days=1, graph_id=g)
    assert out["stale"] == 0
    old = time.time() - 90 * 86400
    q(ctx, "add_edge", edge=edge("u:MDM2", "u:ATM", "associated_with",
                                 properties={"fetched_at": old}), graph_id=g)
    out = q(ctx, "stale", older_than_days=30, graph_id=g)
    assert out["stale"] == 1 and out["edges"][0]["age_days"] > 80


def test_ingest_stamps_provenance(ctx):
    gid = q(ctx, "create", title="prov")["graph_id"]
    q(ctx, "ingest", provider="uniprot", data=UNIPROT_RECORD, graph_id=gid)
    es = q(ctx, "subgraph", node_ids=[n["id"] for n in
           q(ctx, "find", graph_id=gid, limit=500)], graph_id=gid)["edges"]
    assert es and all(e["properties"].get("via") == "uniprot"
                      and e["properties"].get("fetched_at") for e in es)
    q(ctx, "ingest", provider="uniprot", data=UNIPROT_RECORD, graph_id=gid)
    es = q(ctx, "subgraph", node_ids=[n["id"] for n in
           q(ctx, "find", graph_id=gid, limit=500)], graph_id=gid)["edges"]
    assert all(e["properties"].get("last_seen") for e in es)   # re-seen


def test_summarize(ctx, g):
    out = q(ctx, "summarize", graph_id=g)
    assert out["nodes"] == 7 and out["communities"]
    assert all(m["id"] != "go:1" or len(c["key_members"]) > 0
               for c in out["communities"] for m in c["key_members"])
    assert q(ctx, "summarize", graph_id=q(ctx, "create", title="e3")
             ["graph_id"])["communities"] == []


def test_resolve_uses_encodes_when_labels_differ(ctx):
    gid = q(ctx, "create", title="enc")["graph_id"]
    for n in [node("uniprot:P04637", "Cellular tumor antigen p53"),
              node("gene:TP53", "TP53", "gene"), node("protein:TP53", "TP53")]:
        q(ctx, "add_node", node=n, graph_id=gid)
    q(ctx, "add_edge", edge=edge("gene:TP53", "uniprot:P04637", "encodes",
                                 evidence=["u"]), graph_id=gid)
    plan = q(ctx, "resolve_entities", graph_id=gid)["plan"]
    assert len(plan) == 1 and plan[0]["keep"] == "uniprot:P04637"
    assert sorted(plan[0]["merge"]) == ["gene:TP53", "protein:TP53"]
    q(ctx, "resolve_entities", dry_run=False, graph_id=gid)
    assert q(ctx, "stats", graph_id=gid)["nodes"] == 1


def test_resolve_skips_gene_encoding_several_proteins(ctx):
    gid = q(ctx, "create", title="iso")["graph_id"]
    for n in [node("gene:G", "GENE1", "gene"), node("uniprot:A", "Isoform A"),
              node("uniprot:B", "Isoform B")]:
        q(ctx, "add_node", node=n, graph_id=gid)
    for t in ("uniprot:A", "uniprot:B"):
        q(ctx, "add_edge", edge=edge("gene:G", t, "encodes", evidence=["u"]),
          graph_id=gid)
    assert q(ctx, "resolve_entities", graph_id=gid)["groups"] == 0


def test_add_edge_follows_alias_and_never_drops_silently(ctx, g):
    q(ctx, "resolve_entities", dry_run=False, graph_id=g)
    # protein:TP53 was folded into uniprot:P04637 — the old id still works
    out = q(ctx, "add_edge", edge=edge("u:MDM2", "protein:TP53",
            "positively_regulates", confidence="inferred"), graph_id=g)
    assert out["added"] and out["edge"]["target"] == "uniprot:P04637"
    again = q(ctx, "add_edge", edge=edge("u:MDM2", "protein:TP53",
              "positively_regulates", confidence="inferred"), graph_id=g)
    assert again["added"] is False and "duplicate" in again["reason"]
    from tests.agent.test_graph_multi import err
    assert err(ctx, "add_edge", edge=edge("u:MDM2", "nope:1"),
               graph_id=g).code == "not_found"
    # reads follow aliases too
    assert q(ctx, "neighbors", node_id="gene:TP53", graph_id=g)


def test_opposed_claims_on_resolved_entity_are_flagged(ctx, g):
    q(ctx, "resolve_entities", dry_run=False, graph_id=g)
    for rel in ("positively_regulates", "negatively_regulates"):
        q(ctx, "add_edge", edge=edge("u:ATM", "protein:TP53", rel,
                                     confidence="inferred"), graph_id=g)
    assert q(ctx, "conflicts", graph_id=g)["count"] == 1


def test_misplaced_args_are_normalised(ctx, g):
    # graph_id tucked inside the edge dict must NOT fall through to main
    out = q(ctx, "add_edge", edge={**edge("u:MDM2", "u:ATM", "associated_with"),
                                   "graph_id": g})
    assert out["added"]
    assert q(ctx, "stats")["nodes"] == 0   # main untouched
    assert any(e["relation"] == "associated_with" for e in
               q(ctx, "subgraph", node_ids=["u:MDM2", "u:ATM"], graph_id=g)["edges"])
    # flat edge fields get wrapped
    out = q(ctx, "add_edge", source="u:ATM", target="u:MDM2",
            relation="associated_with", confidence="inferred", graph_id=g)
    assert out["added"]


def test_edge_aliases_and_unknown_keys_never_silent(ctx, g):
    # models send `type`/`from`/`to` — must land as the real relation
    out = q(ctx, "add_edge", edge={"from": "u:MDM2", "to": "u:ATM",
            "type": "negatively_regulates", "confidence": "inferred"},
            graph_id=g)
    assert out["edge"]["relation"] == "negatively_regulates"
    from tests.agent.test_graph_multi import err
    e = err(ctx, "add_edge", edge={**edge("u:MDM2", "u:ATM"), "bogus": 1},
            graph_id=g)
    assert e.code == "bad_args" and "bogus" in str(e)


def test_conflicts_node_filter(ctx, g):
    for rel in ("positively_regulates", "negatively_regulates"):
        q(ctx, "add_edge", edge=edge("u:ATM", "u:CHK2", rel,
                                     confidence="inferred"), graph_id=g)
    assert q(ctx, "conflicts", node_id="u:CHK2", graph_id=g)["count"] == 1
    assert q(ctx, "conflicts", node_id="u:MDM2", graph_id=g)["count"] == 0
