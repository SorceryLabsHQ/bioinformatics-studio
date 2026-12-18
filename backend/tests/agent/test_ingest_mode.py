# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""agent.flags.ingest_mode — off | ask | auto.

ask: fetch stays read-only and carries ingest_hint.
off: no hint at all.
auto: every call to an extractable provider writes this chat's own
`auto-<session>` graph — never main — unless the call passes
ingest=false. Providers without an extractor always get a plain
`ingest_note` instead of a silent drop.
"""

import pytest

from app.agent.catalog import graph as graph_cat
from app.agent.tools import bio_ops, dispatch


UNIPROT_TP53 = {
    "primaryAccession": "P04637", "uniProtkbId": "P53_HUMAN",
    "proteinDescription": {"recommendedName": {
        "fullName": {"value": "Cellular tumor antigen p53"}}},
    "genes": [{"geneName": {"value": "TP53"}}],
    "organism": {"scientificName": "Homo sapiens", "taxonId": 9606},
}

PUBMED_ESUMMARY = {
    "result": {"uids": ["111"],
               "111": {"uid": "111", "title": "TP53 reactivation",
                       "fulljournalname": "Nature"}}}


@pytest.fixture(autouse=True)
def _clear_cache():
    bio_ops._CACHE.clear()
    yield
    bio_ops._CACHE.clear()


@pytest.fixture()
def mock_http(monkeypatch):
    def fake_get(url, timeout=0, max_bytes=0):
        if "uniprot" in url:
            return UNIPROT_TP53, {"status": 200}
        if "pubmed" in url or "eutils" in url:
            return PUBMED_ESUMMARY, {"status": 200}
        return {"x": 1}, {"status": 200}
    monkeypatch.setattr(bio_ops._http, "get_json", fake_get)


def _mode(store, mode):
    store.set_setting("agent.flags", {"ingest_mode": mode})


def call(ctx, **kw):
    return dispatch(ctx, "bio_fetch", {"action": "call", **kw})


def uniprot(ctx, **kw):
    return call(ctx, provider="uniprot", endpoint="/uniprotkb/{accession}",
                params={"accession": "P04637"}, **kw)


def test_auto_is_default_and_ingests(ctx, mock_http):
    """no flag set — auto is the default: a plain fetch writes the
    chat's own auto graph instead of hinting"""
    r = uniprot(ctx)
    res = r["result"]
    assert res["graph"]["extracted"] is True
    graphs = {g["id"]: g for g in graph_cat.list_graphs(ctx.store)}
    assert "auto-s1" in graphs


def test_ask_only_hints(ctx, store, mock_http):
    _mode(store, "ask")
    r = uniprot(ctx)
    assert "ingest=true" in r["result"]["ingest_hint"]
    # nothing was written anywhere — main or a stray auto graph
    assert graph_cat.load_graph(ctx.store, "main").node_count == 0
    assert [g for g in graph_cat.list_graphs(ctx.store)
            if g["id"].startswith("auto-")] == []


def test_off_mode_drops_the_hint(ctx, store, mock_http):
    _mode(store, "off")
    r = uniprot(ctx)
    assert "ingest_hint" not in r["result"]
    assert "ingest_note" not in r["result"]


def test_auto_ingests_into_per_chat_graph(ctx, store, mock_http):
    _mode(store, "auto")
    r = uniprot(ctx)
    res = r["result"]
    assert res["graph"]["extracted"] is True
    graphs = {g["id"]: g for g in graph_cat.list_graphs(ctx.store)}
    assert "auto-s1" in graphs          # ctx.session_id == "s1"
    assert "auto" in graphs["auto-s1"]["title"].lower()
    g = graph_cat.load_graph(ctx.store, "auto-s1")
    assert g.node_count == 3            # protein + gene + organism
    # main was NOT polluted by a session-scoped investigation
    assert graph_cat.load_graph(ctx.store, "main").node_count == 0


def test_auto_graph_is_reused_across_calls(ctx, store, mock_http,
                                           monkeypatch):
    _mode(store, "auto")
    monkeypatch.setattr(bio_ops._http, "get_json",
                        lambda url, timeout=0, max_bytes=0: (
                            PUBMED_ESUMMARY if "eutils" in url
                            else UNIPROT_TP53, {"status": 200}))
    uniprot(ctx)
    call(ctx, provider="pubmed",
         endpoint="/esummary.fcgi?db=pubmed&id={ids}&retmode=json",
         params={"ids": "111"})
    graphs = [g["id"] for g in graph_cat.list_graphs(ctx.store)
              if g["id"].startswith("auto-")]
    assert graphs == ["auto-s1"]        # one graph per chat, not per fetch
    g = graph_cat.load_graph(ctx.store, "auto-s1")
    assert any(n.id == "pubmed:111" for n in g.nodes)


def test_auto_respects_explicit_opt_out(ctx, store, mock_http):
    _mode(store, "auto")
    r = uniprot(ctx, ingest=False)
    assert "graph" not in r["result"]
    assert "not saved" in r["result"]["ingest_note"]
    assert [g for g in graph_cat.list_graphs(ctx.store)
            if g["id"].startswith("auto-")] == []


def test_unsupported_provider_states_why(ctx, store, mock_http,
                                         monkeypatch):
    monkeypatch.setattr(bio_ops._http, "get_json",
                        lambda *a, **k: ({"x": 1}, {"status": 200}))
    _mode(store, "auto")
    r = call(ctx, provider="worms",
             endpoint="/AphiaRecordByAphiaID/{id}", params={"id": 2})
    res = r["result"]
    assert "graph" not in res
    assert "no deterministic graph extractor" in res["ingest_note"]


def test_auto_still_writes_when_ingest_explicit(ctx, store, mock_http):
    """ingest=true in auto mode honors an explicit graph_id — the flag
    is the default, not an override."""
    _mode(store, "auto")
    graph_cat.create(ctx, title="TP53 study", graph_id="tp53-study")
    r = uniprot(ctx, ingest=True, graph_id="tp53-study")
    assert r["result"]["graph"]["extracted"] is True
    g = graph_cat.load_graph(ctx.store, "tp53-study")
    assert g.node_count == 3
    assert [gr for gr in graph_cat.list_graphs(ctx.store)
            if gr["id"].startswith("auto-")] == []


def test_unknown_mode_value_degrades_to_ask(ctx, store, mock_http):
    _mode(store, "aggressive")
    r = uniprot(ctx)
    assert "ingest_hint" in r["result"]
    assert "graph" not in r["result"]
