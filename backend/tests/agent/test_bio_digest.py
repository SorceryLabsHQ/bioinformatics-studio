# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""bio_fetch digest view (R20/P8) — a raw record can be tens of KB;
the default answer is a curated digest + a path to the full record.
view:"full" opts back in; ingest writes the graph without echoing the
record; the cache keys on the view.
"""

import json
from pathlib import Path

import pytest

from app.agent.tools import dispatch
from app.agent.tools import bio_ops


PUBCHEM_ASPIRIN = {
    "PropertyTable": {"Properties": [{
        "CID": 2244, "MolecularFormula": "C9H8O4",
        "MolecularWeight": 180.16,
        "CanonicalSMILES": "CC(=O)OC1=CC=CC=C1C(=O)O",
        "InChIKey": "BSYNRYMUTXBXSQ-UHFFFAOYSA-N",
        "XLogP": 1.2, "TPSA": 43.4, "HBondDonorCount": 1,
        "HBondAcceptorCount": 4, "RotatableBondCount": 3,
        "IUPACName": "2-acetyloxybenzoic acid",
        "Filler": "x" * 30000,   # the fat the digest must cut
    }]},
}

UNIPROT_TP53 = {
    "primaryAccession": "P04637", "uniProtkbId": "P53_HUMAN",
    "proteinDescription": {"recommendedName": {
        "fullName": {"value": "Cellular tumor antigen p53"}}},
    "genes": [{"geneName": {"value": "TP53"}}],
    "organism": {"scientificName": "Homo sapiens"},
    "sequence": {"length": 393, "value": "MEEP" * 98},
    "comments": [{"commentType": "FUNCTION",
                  "texts": [{"value": "Acts as a tumor suppressor."}]}],
}


@pytest.fixture(autouse=True)
def _clear_cache():
    bio_ops._CACHE.clear()
    yield
    bio_ops._CACHE.clear()


@pytest.fixture()
def mock_http(monkeypatch):
    calls = []

    def fake_get(url, timeout=0, max_bytes=0):
        calls.append(url)
        if "uniprot" in url:
            return UNIPROT_TP53, {"status": 200}
        return PUBCHEM_ASPIRIN, {"status": 200}
    monkeypatch.setattr(bio_ops._http, "get_json", fake_get)
    return calls


def call(ctx, **kw):
    return dispatch(ctx, "bio_fetch", {"action": "call", **kw})


def test_digest_is_small_and_carries_the_smiles(ctx, mock_http):
    r = call(ctx, provider="pubchem",
             endpoint="/compound/name/{name}/property/{properties}/JSON",
             params={"name": "aspirin",
                     "properties": "MolecularFormula,CanonicalSMILES"})
    assert r["ok"], r
    res = r["result"]
    assert res["view"] == "digest"
    assert res["data"]["smiles"] == "CC(=O)OC1=CC=CC=C1C(=O)O"
    assert res["data"]["mw"] == 180.16
    assert "Filler" not in json.dumps(res["data"])
    # the digest itself stays small even though the record was ~30KB
    assert len(json.dumps(res["data"])) < 2000
    # and the full record is retrievable from the returned path
    p = Path(res["full_record"])
    assert p.exists()
    full = json.loads(p.read_text())
    assert full["PropertyTable"]["Properties"][0]["CID"] == 2244


def test_uniprot_digest_has_the_curated_fields(ctx, mock_http):
    r = call(ctx, provider="uniprot",
             endpoint="/uniprotkb/{accession}",
                  params={"accession": "P04637"})
    d = r["result"]["data"]
    assert d["accession"] == "P04637"
    assert d["organism"] == "Homo sapiens"
    assert d["length"] == 393
    assert "tumor suppressor" in d["function"]


def test_full_view_returns_the_raw_record(ctx, mock_http):
    r = call(ctx, provider="pubchem",
             endpoint="/compound/cid/{cid}/JSON", params={"cid": 2244},
             view="full")
    res = r["result"]
    assert res["data"]["PropertyTable"]["Properties"][0]["CID"] == 2244
    assert "full_record" not in res


def test_undeclared_endpoint_rejected_before_the_network(ctx,
                                                         mock_http):
    # a guessed path ('/alphafold/{id}') used to cost a doomed 404;
    # now it's refused up front with the real templates
    r = call(ctx, provider="alphafold",
             endpoint="/alphafold/{accession}",
             params={"accession": "P04637"})
    assert not r["ok"]
    assert r["error"]["code"] == "bad_args"
    assert "/prediction/{uniprot_id}" in r["error"]["message"]
    assert mock_http == []          # never reached the network
    # declared templates — literal OR concrete — still pass through
    ok = call(ctx, provider="uniprot",
              endpoint="/uniprotkb/P04637", params={})
    assert ok["ok"], ok


ESUMMARY = {
    "result": {"uids": ["42886047", "42787492"],
               "42886047": {
                   "title": "Clinical comparison of mouthrinse and "
                            "orodispersible film containing cystatins "
                            "and a statherin-derived peptide.",
                   "fulljournalname": "European journal of oral sciences",
                   "pubdate": "2026 Oct 16",
                   "authors": [{"name": "Buzalaf MAR"},
                               {"name": "Taira EA"}] +
                              [{"name": f"A{i}"} for i in range(30)],
                   "articleids": [{"idtype": "doi",
                                   "value": "10.1111/eos.70154"}],
                   "history": [{"pubstatus": "medline",
                                "date": "2026/10/16"}],
                   "references": [{"x": 1}] * 40},
               "42787492": {
                   "title": "A 6His-2Flag dual-tag strategy enables "
                            "high-yield production of antimicrobial "
                            "peptide N6.",
                   "source": "Synth Syst Biotechnol",
                   "pubdate": "2026 Sep 18",
                   "authors": [{"name": "Wang Y"}],
                   "articleids": [{"idtype": "doi",
                                   "value": "10.1016/j.synbio.2026.08.012"},
                                  {"idtype": "pmc",
                                   "value": "PMC13602039"}]}},
}


def test_pubmed_esummary_digest_drops_the_fat(ctx, monkeypatch):
    """The esummary row that killed the turn was ~10KB of authors/
    history/references per paper — the digest keeps title/date/doi."""
    monkeypatch.setattr(bio_ops._http, "get_json",
                        lambda *a, **k: (ESUMMARY, {"status": 200}))
    r = call(ctx, provider="pubmed",
             endpoint="/esummary.fcgi?db=pubmed&id={ids}&retmode=json",
             params={"ids": "42886047,42787492"})
    assert r["ok"], r
    rows = r["result"]["data"]
    assert len(rows) == 2
    assert rows[0]["pmid"] == "42886047"
    assert "et al (+31)" in rows[0]["author"]
    assert rows[1]["pmcid"] == "PMC13602039"
    # no 30-author arrays / history / references in the digest
    assert "history" not in json.dumps(rows)
    assert len(json.dumps(rows)) < 1500


def test_pubmed_efetch_text_is_bounded(ctx, monkeypatch):
    big = "ABSTRACT " + "peptide " * 9000
    monkeypatch.setattr(bio_ops._http, "get_json",
                        lambda *a, **k: (big, {"status": 200,
                                               "parse": "non_json"}))
    r = call(ctx, provider="pubmed",
             endpoint="/efetch.fcgi?db=pubmed&id={ids}&rettype=abstract"
                      "&retmode=text",
             params={"ids": "42787492"})
    assert r["ok"], r
    res = r["result"]
    assert res["data"]["chars"] == len(big)
    assert len(res["data"]["text"]) <= 6100
    assert Path(res["full_record"]).read_text() == big


def test_generic_digest_for_unmapped_providers(ctx, mock_http,
                                               monkeypatch):
    monkeypatch.setattr(bio_ops._http, "get_json",
                        lambda *a, **k: ({"a": 1, "big": list(range(9)),
                                          "nested": {"x": 1}},
                                         {"status": 200}))
    # use a real schema'd provider whose name has no curated digest
    names = bio_ops.bio_catalog._names()
    other = next(n for n in names if n not in ("pubchem", "uniprot"))
    s = bio_ops.bio_catalog._schema(other)
    ep = (s.get("endpoints") or ["/x"])[0]
    params = {k: "x" for k in bio_ops._PLACEHOLDER.findall(str(ep))}
    r = call(ctx, provider=other, endpoint=ep, params=params)
    assert r["ok"], r
    d = r["result"]["data"]
    assert d["a"] == 1
    assert "6 more" in str(d["big"])      # list summarized, not dumped
    assert "keys" in str(d["nested"])     # dict summarized as key-set


def test_cache_keys_on_the_view(ctx, mock_http):
    d1 = call(ctx, provider="pubchem", endpoint="/compound/cid/{cid}/JSON",
              params={"cid": 1})
    f = call(ctx, provider="pubchem", endpoint="/compound/cid/{cid}/JSON",
             params={"cid": 1}, view="full")
    d2 = call(ctx, provider="pubchem", endpoint="/compound/cid/{cid}/JSON",
              params={"cid": 1})
    # the assembled-result cache keys on the view — a digest hit can
    # never leak the full payload even though the raw RECORD is shared
    assert d1["result"]["view"] == "digest"
    assert "Filler" in json.dumps(f["result"]["data"])
    assert d2["result"]["view"] == "digest"
    # one network call total — the record cache covers all variants
    assert len(mock_http) == 1


def test_record_cache_shared_across_views_and_ingest(ctx, mock_http,
                                                   monkeypatch):
    """fetch-then-ingest costs ONE network call — the raw record caches
    under the url so the ingest pass never refetches."""
    monkeypatch.setattr("app.agent.catalog.dispatch",
                        lambda c, db, op, args: {"result": {"ok": 1}})
    call(ctx, provider="uniprot", endpoint="/uniprotkb/{accession}",
         params={"accession": "P04637"})                       # digest fetch
    r = call(ctx, provider="uniprot", endpoint="/uniprotkb/{accession}",
             params={"accession": "P04637"}, view="full")      # full view
    assert r["result"]["data"]["primaryAccession"] == "P04637"
    call(ctx, provider="uniprot", endpoint="/uniprotkb/{accession}",
         params={"accession": "P04637"}, ingest=True)          # graph write
    assert len(mock_http) == 1   # three calls, one network round trip


def test_ingest_hint_only_for_extractable_providers(ctx, mock_http):
    # the hint path needs 'ask' — default ingest_mode is 'auto' now,
    # which would just write the graph instead of hinting
    ctx.store.set_setting("agent.flags", {"ingest_mode": "ask"})
    # uniprot has a deterministic extractor — the hint advertises the
    # fetch→graph loop
    r = call(ctx, provider="uniprot",
             endpoint="/uniprotkb/{accession}",
                  params={"accession": "P04637"})
    assert "ingest=true" in r["result"]["ingest_hint"]
    # worms has no extractor — no hint (and no false promise)
    r = call(ctx, provider="worms",
             endpoint="/AphiaRecordByAphiaID/{id}", params={"id": 2})
    assert "ingest_hint" not in r["result"]


def test_ingest_does_not_echo_the_record(ctx, mock_http, monkeypatch):
    seen = {}

    def fake_dispatch(c, db, op, args):
        seen["data"] = args.get("data")
        return {"result": {"nodes": 3, "edges": 2}}
    monkeypatch.setattr(
        "app.agent.catalog.dispatch", fake_dispatch)
    r = call(ctx, provider="pubchem",
             endpoint="/compound/cid/{cid}/JSON", params={"cid": 2244}, ingest=True)
    res = r["result"]
    # the extractor got the FULL record — digest is only for the model
    assert seen["data"]["PropertyTable"]["Properties"][0]["CID"] == 2244
    assert res["graph"]["nodes"] == 3
    assert res["view"] == "digest"
    assert len(json.dumps(res)) < 3000
