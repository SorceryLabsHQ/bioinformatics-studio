# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Extractor coverage — provider records → verified graph nodes/edges.
Every emitted edge must be confidence=extracted with evidence; that's
the whole point of the layer."""

import httpx
import pytest

from app.agent import extract
from app.agent.catalog import dispatch as cat
from app.agent.tools import dispatch, _http
from tests.agent.test_web_cron import _patch_http


UNIPROT_RECORD = {
    "primaryAccession": "P04637",
    "proteinDescription": {"recommendedName": {
        "fullName": {"value": "Cellular tumor antigen p53"}}},
    "organism": {"taxonId": 9606, "scientificName": "Homo sapiens"},
    "genes": [{"geneName": {"value": "TP53"}}],
    "comments": [{"commentType": "PATHWAY",
                  "pathways": [{"name": {"value": "p53 signaling"}}]}],
    "uniProtKBCrossReferences": [
        {"database": "GO", "id": "GO:0006915",
         "properties": [{"key": "GoTerm", "value": "apoptotic process"}]}],
}

KEGG_LIST = "path:hsa00010\tGlycolysis - Homo sapiens\npath:hsa00020\tTCA cycle\n"

STRING_NETWORK = [
    {"preferredName_A": "TP53", "preferredName_B": "MDM2",
     "score": 0.999},
    {"preferredName_A": "TP53", "preferredName_B": "ATM",
     "score": 0.91},
]

PUBMED_ESUMMARY = {
    "result": {"uids": ["111", "222"],
               "111": {"uid": "111",
                       "title": "TP53 reactivation in AML",
                       "fulljournalname": "Nature",
                       "pubdate": "2026 Nov",
                       "authors": [{"name": "Doe J"}, {"name": "Roe K"},
                                   {"name": "Moe L"}, {"name": "Poe P"}],
                       "elocationid": "doi: 10.1000/xyz"},
               "222": {"uid": "222", "title": "A p53 review"}}}

PUBMED_ESEARCH = {"esearchresult": {"count": "2",
                                    "idlist": ["111", "222"]}}

CLINVAR_ESUMMARY = {
    "result": {"uids": ["55"],
               "55": {"uid": "55",
                      "accession_version": "VCV000012345.6",
                      "title": "NM_000546.6(TP53):c.215C>G (p.Pro72Arg)",
                      "germline_classification": {
                          "description": "Benign",
                          "review_status": "criteria provided",
                          "trait_set": [
                              {"trait_name": "Li-Fraumeni syndrome"}]},
                      "genes": [{"symbol": "TP53", "geneid": 7157}]}}}

CBIO_MUTS = [
    {"proteinChange": "R273H", "mutationType": "Missense_Mutation",
     "studyId": "brca_tcga", "gene": {"hugoGeneSymbol": "TP53"}},
    {"proteinChange": "R273H", "mutationType": "Missense_Mutation",
     "studyId": "brca_tcga", "gene": {"hugoGeneSymbol": "TP53"}},
    {"proteinChange": "G245S", "mutationType": "Missense_Mutation",
     "studyId": "brca_tcga", "gene": {"hugoGeneSymbol": "TP53"}},
    {"sampleId": "no-protein-change"},   # non-variant row: skipped
]

GNOMAD_RESP = {"data": {"gene": {
    "symbol": "TP53", "gene_id": "ENSG00000141510",
    "variants": [{"variant_id": "17-7674221-G-A",
                  "rsid": "rs28934578",
                  "consequence": "missense_variant"}]}}}


class TestExtractors:
    def test_uniprot_extracts_protein_gene_organism_pathway_go(self):
        out = extract.extract("uniprot", UNIPROT_RECORD)
        ids = {n["id"] for n in out["nodes"]}
        assert "uniprot:P04637" in ids
        assert "gene:TP53" in ids
        assert "organism:9606" in ids
        assert "pathway:p53 signaling" in ids
        assert "go:GO:0006915" in ids
        rels = {(e["source"], e["target"], e["relation"])
                for e in out["edges"]}
        assert ("gene:TP53", "uniprot:P04637", "encodes") in rels
        assert ("uniprot:P04637", "pathway:p53 signaling",
                "participates_in") in rels
        # every edge is extracted + evidenced — never inferred
        for e in out["edges"]:
            assert e["confidence"] == "extracted"
            assert e["evidence"] == ["uniprot:P04637"]

    def test_kegg_text_parses_pathways(self):
        out = extract.extract("kegg", KEGG_LIST)
        ids = {n["id"] for n in out["nodes"]}
        assert ids == {"kegg:hsa00010", "kegg:hsa00020"}

    def test_string_extracts_interactions_with_score(self):
        out = extract.extract("string", STRING_NETWORK)
        assert len(out["nodes"]) == 3      # deduped TP53
        assert len(out["edges"]) == 2
        assert out["edges"][0]["weight"] == 0.999
        assert out["edges"][0]["relation"] == "interacts_with"

    def test_reactome_hierarchy(self):
        out = extract.extract("reactome", [
            {"stId": "R-HSA-1", "displayName": "Cell Cycle",
             "children": [{"stId": "R-HSA-2", "displayName": "Mitosis"}]}])
        assert ("reactome:R-HSA-1", "reactome:R-HSA-2",
                "has_part") in {(e["source"], e["target"], e["relation"])
                                for e in out["edges"]}

    def test_ensembl_lookup(self):
        out = extract.extract("ensembl", {
            "id": "ENSG00141510", "display_name": "TP53",
            "biotype": "protein_coding",
            "Transcript": [{"id": "ENST00000269305"}]})
        ids = {n["id"] for n in out["nodes"]}
        assert "ensembl:ENSG00141510" in ids
        assert ("ensembl:ENSG00141510", "ensembl:ENST00000269305",
                "transcribes") in {(e["source"], e["target"], e["relation"])
                                   for e in out["edges"]}

    def test_pubmed_esummary_yields_paper_nodes(self):
        out = extract.extract("pubmed", PUBMED_ESUMMARY)
        ids = {n["id"]: n for n in out["nodes"]}
        assert set(ids) == {"pubmed:111", "pubmed:222"}
        assert ids["pubmed:111"]["node_type"] == "paper"
        assert ids["pubmed:111"]["label"] == "TP53 reactivation in AML"
        props = ids["pubmed:111"]["properties"]
        assert props["doi"] == "10.1000/xyz"
        assert props["journal"] == "Nature"
        assert props["authors"] == ["Doe J", "Roe K", "Moe L"]
        # esummary names no genes — a paper node with no edges beats a
        # guessed gene link
        assert out["edges"] == []

    def test_pubmed_esearch_idlist(self):
        out = extract.extract("pubmed", PUBMED_ESEARCH)
        assert {n["id"] for n in out["nodes"]} == \
            {"pubmed:111", "pubmed:222"}
        assert all(n["node_type"] == "paper" for n in out["nodes"])

    def test_clinvar_variant_gene_and_condition(self):
        out = extract.extract("clinvar", CLINVAR_ESUMMARY)
        ids = {n["id"] for n in out["nodes"]}
        assert "clinvar:VCV000012345.6" in ids
        assert "gene:TP53" in ids
        assert "disease:Li-Fraumeni syndrome" in ids
        rels = {(e["source"], e["target"], e["relation"])
                for e in out["edges"]}
        assert ("clinvar:VCV000012345.6", "gene:TP53",
                "associated_with") in rels
        assert ("clinvar:VCV000012345.6", "disease:Li-Fraumeni syndrome",
                "associated_with") in rels
        for e in out["edges"]:
            assert e["confidence"] == "extracted"
            assert e["evidence"] == ["clinvar:55"]

    def test_cbioportal_mutations_collapse_by_protein_change(self):
        out = extract.extract("cbioportal", CBIO_MUTS)
        ids = {n["id"]: n for n in out["nodes"]}
        assert set(ids) == {"variant:TP53:R273H", "variant:TP53:G245S",
                            "gene:TP53"}
        assert ids["variant:TP53:R273H"]["properties"]["occurrences"] == 2
        assert ids["variant:TP53:R273H"]["properties"]["mutation_type"] \
            == "Missense_Mutation"
        rels = {(e["source"], e["target"], e["relation"])
                for e in out["edges"]}
        assert ("variant:TP53:R273H", "gene:TP53",
                "associated_with") in rels
        assert all(e["evidence"] == ["cbioportal:brca_tcga"]
                   for e in out["edges"])

    def test_gnomad_gene_and_variants(self):
        out = extract.extract("gnomad", GNOMAD_RESP)
        ids = {n["id"] for n in out["nodes"]}
        assert "gene:TP53" in ids
        assert "gnomad:17-7674221-G-A" in ids
        assert ("gnomad:17-7674221-G-A", "gene:TP53",
                "associated_with") in {(e["source"], e["target"],
                                        e["relation"])
                                       for e in out["edges"]}

    def test_new_extractors_never_crash_on_junk(self):
        for provider in ("pubmed", "clinvar", "cbioportal", "gnomad"):
            assert extract.extract(provider, None)["nodes"] == []
            assert extract.extract(provider, "text")["nodes"] == []
            assert extract.extract(provider, {"x": 1})["nodes"] == []

    def test_unknown_provider_falls_back_to_record_node(self):
        out = extract.extract("wonderbase", {"id": "x1"})
        assert len(out["nodes"]) == 1 and out["edges"] == []
        assert out["nodes"][0]["id"] == "wonderbase:record"

    def test_malformed_data_never_crashes(self):
        assert extract.extract("uniprot", "not a dict")["nodes"] == []
        assert extract.extract("uniprot", {"junk": 1})["nodes"] == []


class TestIngest:
    def test_ingest_writes_verified_graph(self, ctx):
        out = cat(ctx, "graph", "ingest",
                  {"provider": "uniprot", "data": UNIPROT_RECORD})
        r = out["result"]
        assert r["nodes_seen"] == 5 and r["edges_seen"] == 4
        st = cat(ctx, "graph", "stats")["result"]
        assert st["nodes"] == 5
        sub = cat(ctx, "graph", "subgraph",
                  {"node_ids": ["gene:TP53", "uniprot:P04637"]})
        edge = sub["result"]["edges"][0]
        assert edge["confidence"] == "extracted"
        assert edge["evidence"] == ["uniprot:P04637"]

    def test_ingest_is_idempotent(self, ctx):
        cat(ctx, "graph", "ingest",
            {"provider": "uniprot", "data": UNIPROT_RECORD})
        st = cat(ctx, "graph", "stats")["result"]
        cat(ctx, "graph", "ingest",
            {"provider": "uniprot", "data": UNIPROT_RECORD})
        assert cat(ctx, "graph", "stats")["result"] == st  # no dupes

    def test_ingest_validates(self, ctx):
        with pytest.raises(Exception) as e:
            cat(ctx, "graph", "ingest", {"provider": "uniprot"})
        assert "data" in str(e.value)

    def test_bio_fetch_call_ingest_end_to_end(self, ctx, monkeypatch):
        """call(ingest=true) — fetch → extract → graph, one op."""
        def handler(request):
            return httpx.Response(200, json=UNIPROT_RECORD)
        _patch_http(monkeypatch, handler)
        out = dispatch(ctx, "bio_fetch", {
            "action": "call", "provider": "uniprot",
            "endpoint": "/uniprotkb/{accession}",
            "params": {"accession": "P04637"}, "ingest": True})
        assert out["ok"], out
        assert out["result"]["graph"]["extracted"] is True
        st = cat(ctx, "graph", "stats")["result"]
        assert st["nodes"] == 5 and st["edges"] == 4


PUBCHEM_COMPOUND = {
    "PC_Compounds": [{
        "id": {"id": {"cid": 2519}},
        "props": [
            {"urn": {"label": "IUPAC Name"},
             "value": {"sval": "1,3,7-trimethylpurine-2,6-dione"}},
            {"urn": {"label": "Molecular Formula"},
             "value": {"sval": "C8H10N4O2"}},
            {"urn": {"label": "Molecular Weight"},
             "value": {"fval": "194.19"}},
            {"urn": {"label": "InChIKey"},
             "value": {"sval": "RYYVLZVUVIJVGH-UHFFFAOYSA-N"}},
            {"urn": {"label": "Canonical SMILES"},
             "value": {"sval": "CN1C=NC2=C1C(=O)N(C(=O)N2C)C"}},
        ]}]}

CHEMBL_MOLECULE = {
    "molecule_chembl_id": "CHEMBL113",
    "pref_name": "CAFFEINE", "molecule_type": "Small molecule",
    "max_phase": 4,
    "molecule_structures": {
        "canonical_smiles": "CN1C=NC2=C1C(=O)N(C(=O)N2C)C",
        "standard_inchi_key": "RYYVLZVUVIJVGH-UHFFFAOYSA-N"},
    "cross_references": [{"xref_name": "PubChem", "xref_id": "2519"}]}

PDB_POLYMER = {
    "rcsb_id": "1TUP_1",   # real polymer entities carry entity-suffixed id
    "rcsb_polymer_entity_container_identifiers": {
        "entry_id": "1TUP", "entity_id": "1", "rcsb_id": "1TUP_1",
        "uniprot_ids": ["P04637"]},
    "rcsb_entity_source_organism": [
        {"ncbi_taxonomy_id": 9606,
         "ncbi_scientific_name": "Homo sapiens"}],
    "entity_poly": {"type": "polypeptide(L)"}}

ALPHAFOLD_PRED = [{
    "entryId": "AF-P38398-F1", "uniprotAccession": "P38398",
    "gene": "BRCA1", "latestVersion": 4,
    "organism": {"scientificName": "Homo sapiens"},
    "cifUrl": "https://alphafold.ebi.ac.uk/files/AF-P38398-F1.cif"}]

DBSNP_ESUMMARY = {
    "result": {"uids": ["1801132"],
               "1801132": {"uid": "1801132", "snp_id": "1801132",
                           "chr": "17", "fxn_class": "missense",
                           "genes": [{"name": "TP53"}]} }}

GEO_ESUMMARY = {
    "result": {"uids": ["200012"],
               "200012": {"uid": "200012", "accession": "GSE12345",
                          "title": "TP53 expression in AML",
                          "taxon": "Homo sapiens", "n_samples": 12}}}

GWAS_ASSOC = {   # v2 shape (legacy API returns HTTP 410)
    "_embedded": {"associations": [{
        "association_id": 227828015, "accession_id": "GCST006408",
        "p_value": 7.0e-7, "or_value": "1.1363636",
        "snp_allele": [{"rs_id": "rs1801132", "effect_allele": "C"}],
        "efo_traits": [{"efo_id": "EFO_1", "efo_trait": "breast carcinoma"}],
        "mapped_genes": ["TP53"]}]}}

MONARCH_ASSOC = {   # v3: flat association rows
    "items": [{
        "id": "uuid:1", "predicate": "biolink:gene_associated_with_condition",
        "subject": "HGNC:1100", "subject_label": "BRCA1",
        "subject_category": "biolink:Gene",
        "object": "MONDO:0019391", "object_label": "Fanconi anemia",
        "object_category": "biolink:Disease"}]}

MONARCH_SEARCH = {"items": [{"id": "HGNC:1100", "name": "BRCA1",
                             "category": "biolink:Gene"}]}

CTGOV_STUDY = {
    "studies": [{"protocolSection": {
        "identificationModule": {"nctId": "NCT00000102",
                                 "briefTitle": "Caffeine and Memory"},
        "statusModule": {"overallStatus": "COMPLETED"},
        "designModule": {"phases": ["PHASE2"]},
        "conditionsModule": {"conditions": ["Memory Disorders"]},
        "armsInterventionsModule": {"interventions": [
            {"type": "DRUG", "name": "Caffeine"}]}}}]}

OPENFDA_LABEL = {
    "results": [{"id": "abc123",
                 "openfda": {"brand_name": ["NoDoz"],
                             "generic_name": ["CAFFEINE"],
                             "substance_name": ["CAFFEINE"]}}]}

DAILYMED_SPL = {"data": [{"setid": "s-1", "title": "Caffeine tablet"}]}
DAILYMED_NAMES = {"data": [{"drug_name": "CAFFEINE", "name_type": "G"}]}

INTERPRO_ENTRY = {   # /entry/interpro/{acc} returns one bare record
    "metadata": {"accession": "IPR000719", "name": "Protein kinase domain",
                 "type": "domain"}}


class TestExtractorBreadth:
    """The graph is a knowledge graph — provider records for
    compounds, drugs, structures, studies, variants and phenotypes all
    land as typed, sourced nodes, not blobs."""

    def test_pubchem_compound_with_properties_and_inchikey_xref(self):
        out = extract.extract("pubchem", PUBCHEM_COMPOUND)
        n = next(n for n in out["nodes"] if n["id"] == "pubchem:2519")
        assert n["node_type"] == "compound"
        assert n["source"] == "pubchem"          # not custom
        assert n["properties"]["formula"] == "C8H10N4O2"
        assert n["properties"]["smiles"].startswith("CN1C")
        rels = {(e["source"], e["target"], e["relation"])
                for e in out["edges"]}
        assert ("pubchem:2519",
                "inchikey:RYYVLZVUVIJVGH-UHFFFAOYSA-N",
                "xref") in rels

    def test_chembl_approved_is_drug_and_xrefs_pubchem(self):
        out = extract.extract("chembl", CHEMBL_MOLECULE)
        n = next(n for n in out["nodes"] if n["id"] == "chembl:CHEMBL113")
        assert n["node_type"] == "drug"   # max_phase 4
        rels = {(e["source"], e["target"], e["relation"])
                for e in out["edges"]}
        assert ("chembl:CHEMBL113", "pubchem:2519", "xref") in rels
        # same InChIKey node pubchem emits — the chemical unifies
        key = "inchikey:RYYVLZVUVIJVGH-UHFFFAOYSA-N"
        assert ("chembl:CHEMBL113", key, "xref") in rels
        pc = extract.extract("pubchem", PUBCHEM_COMPOUND)
        assert key in {n["id"] for n in pc["nodes"]}

    def test_pdb_links_structure_to_protein_and_organism(self):
        out = extract.extract("pdb", PDB_POLYMER)
        ids = {n["id"] for n in out["nodes"]}
        # entry id, not the entity-suffixed rcsb_id (1TUP_1)
        assert {"pdb:1TUP", "uniprot:P04637", "organism:9606"} <= ids
        assert "pdb:1TUP_1" not in ids
        types = {n["id"]: n["node_type"] for n in out["nodes"]}
        assert types["pdb:1TUP"] == "structure"
        assert types["organism:9606"] == "organism"

    def test_alphafold_links_structure_to_protein(self):
        out = extract.extract("alphafold", ALPHAFOLD_PRED)
        assert ("alphafold:AF-P38398-F1", "uniprot:P38398",
                "related_to") in {
            (e["source"], e["target"], e["relation"])
            for e in out["edges"]}

    def test_dbsnp_variant_with_gene(self):
        out = extract.extract("dbsnp", DBSNP_ESUMMARY)
        ids = {n["id"] for n in out["nodes"]}
        assert "dbsnp:rs1801132" in ids and "gene:TP53" in ids
        assert {n["id"]: n["node_type"] for n in out["nodes"]}[
            "dbsnp:rs1801132"] == "variant"

    def test_geo_study_node(self):
        out = extract.extract("geo", GEO_ESUMMARY)
        n = out["nodes"][0]
        assert n["id"] == "geo:GSE12345" and n["node_type"] == "study"

    def test_gwas_variant_trait_gene_edges(self):
        out = extract.extract("gwas_catalog", GWAS_ASSOC)
        rels = {(e["source"], e["target"], e["relation"])
                for e in out["edges"]}
        assert ("dbsnp:rs1801132", "disease:breast carcinoma",
                "associated_with") in rels
        assert all(e["evidence"] == ["gwas:GCST006408"]
                   for e in out["edges"])
        assert ("dbsnp:rs1801132", "gene:TP53", "associated_with") \
            in rels

    def test_monarch_gene_phenotype_association(self):
        out = extract.extract("monarch", MONARCH_ASSOC)
        rels = {(e["source"], e["target"], e["relation"])
                for e in out["edges"]}
        # genes unify with other providers' gene:SYMBOL nodes
        assert ("gene:BRCA1", "MONDO:0019391", "associated_with") in rels
        types = {n["id"]: n["node_type"] for n in out["nodes"]}
        assert types["gene:BRCA1"] == "gene"
        assert types["MONDO:0019391"] == "disease"
        out = extract.extract("monarch", MONARCH_SEARCH)
        assert out["nodes"][0]["id"] == "gene:BRCA1"

    def test_clinicaltrials_study_targets_condition(self):
        out = extract.extract("clinicaltrials", CTGOV_STUDY)
        rels = {(e["source"], e["target"], e["relation"])
                for e in out["edges"]}
        assert ("clinicaltrials:NCT00000102",
                "disease:Memory Disorders", "targets") in rels
        assert ("clinicaltrials:NCT00000102", "drug:Caffeine",
                "has_participant") in rels

    def test_openfda_drug_has_substance_parts(self):
        out = extract.extract("openfda", OPENFDA_LABEL)
        rels = {(e["source"], e["target"], e["relation"])
                for e in out["edges"]}
        assert ("openfda:abc123", "compound:CAFFEINE",
                "has_part") in rels

    def test_dailymed_and_interpro(self):
        out = extract.extract("dailymed", DAILYMED_SPL)
        assert out["nodes"][0]["node_type"] == "drug"
        out = extract.extract("dailymed", DAILYMED_NAMES)
        assert out["nodes"][0]["id"] == "drug:caffeine"
        out = extract.extract("interpro", INTERPRO_ENTRY)
        n = out["nodes"][0]
        assert n["id"] == "interpro:IPR000719"
        assert n["properties"]["entry_type"] == "domain"

    def test_new_extractors_still_never_crash_on_junk(self):
        for provider in ("pubchem", "chembl", "pdb", "alphafold",
                         "dbsnp", "geo", "gwas_catalog", "monarch",
                         "clinicaltrials", "openfda", "dailymed",
                         "interpro"):
            assert extract.extract(provider, None)["nodes"] == []
            assert extract.extract(provider, "text")["nodes"] == []
            assert extract.extract(provider, {"x": 1})["nodes"] == []


class TestToolPatternHygiene:
    """Machine-learned tool patterns must never leak into recall,
    crowd out curated knowledge, or be minted from model typos."""

    def test_patterns_hidden_from_search_and_default_list(self, ctx):
        from app.agent import knowledge as k
        k.add(ctx.store, "graph add_node rejected args", category=
              "tool_pattern", title="tool:graph.add_node",
              tags=["graph"])
        k.add(ctx.store, "graph conventions", category="project")
        assert [e["category"] for e in k.search(ctx.store, "graph")] \
            == ["project"]
        assert all(e["category"] != "tool_pattern"
                   for e in k.list_entries(ctx.store))
        assert len(k.list_entries(ctx.store,
                                  category="tool_pattern")) == 1

    def test_patterns_evicted_before_curated_entries(self, ctx,
                                                     monkeypatch):
        from app.agent import knowledge as k
        monkeypatch.setattr(k, "_CAP", 3)
        k.add(ctx.store, "keep me", category="project", title="a")
        k.add(ctx.store, "p1", category="tool_pattern", title="p1")
        k.add(ctx.store, "keep too", category="domain", title="b")
        k.add(ctx.store, "new curated", category="user", title="c")
        titles = {e["title"] for e in k._entries(ctx.store)}
        assert titles == {"a", "b", "c"}   # the pattern went, not "a"

    def test_unknown_operation_is_not_recorded(self, ctx):
        from app.agent import knowledge as k
        from app.agent.catalog import CatalogError
        with pytest.raises(CatalogError):
            cat(ctx, "graph", "no_such_op", {})
        assert k.list_entries(ctx.store, category="tool_pattern") == []
