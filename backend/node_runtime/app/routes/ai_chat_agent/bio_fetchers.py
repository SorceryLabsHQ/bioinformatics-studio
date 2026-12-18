# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Structured clients for external biology databases — no LLM in the loop.

The agent invokes these functions with concrete arguments (gene symbols,
accessions, search terms) and receives structured envelopes back; nothing
here asks a model to translate natural language into API parameters.

Plumbing lives next door: ``bio_rate_limit.smart_request`` handles host
pacing, retries, and error envelopes; ``bio_cache`` persists GET replies;
``bio_exceptions`` provides the typed failures. Everything below is only
endpoint knowledge — URLs, query parameter names, and small convenience
wrappers — plus the ``DATABASE_OPERATIONS`` registry the dispatcher
(``execute_database_operation``) routes through.

Coverage: UniProt, Ensembl, NCBI (eutils + datasets + BioMart), KEGG,
ChEMBL, PubChem, HGNC, QuickGO, Human Protein Atlas, openFDA, Enrichr,
Reactome, STRING, ClinVar, cBioPortal, gnomAD, GWAS Catalog, AlphaFold,
PDB, Disease Ontology, OpenTargets, ClinicalTrials.gov, InterPro, UCSC,
JASPAR, WoRMS, Paleobiology DB, Monarch, RegulomeDB, PRIDE, GtoPdb,
ReMap, MPD, EMDB, Synapse, UniChem, DailyMed, and ENCODE.
"""
import os
import time as _time
from logging import getLogger
from typing import Any, Dict, List, Optional, Union
from urllib.parse import quote

from .bio_exceptions import APIError, BioError  # re-exported for callers
from .bio_rate_limit import smart_request  # pacing + retries + cache

_log = getLogger(__name__)

# Endpoint roots — paths are appended per operation.
_ALPHAFOLD_ROOT = "https://alphafold.ebi.ac.uk/api"
_BIOMART_ROOT = "https://www.ensembl.org/biomart/martservice"
_CBIOPORTAL_ROOT = "https://www.cbioportal.org/api"
_CHEMBL_ROOT = "https://www.ebi.ac.uk/chembl/api/data"
_CLINVAR_TABLES_ROOT = "https://clinicaltables.nlm.nih.gov/api/clinvar/v3"
_CTGOV_ROOT = "https://clinicaltrials.gov/api/v2/studies"
_DAILYMED_ROOT = "https://dailymed.nlm.nih.gov/dailymed/services/v2"
_DO_ROOT = "http://www.disease-ontology.org/api/metadata"
_EMDB_ROOT = "https://www.ebi.ac.uk/emdb/api"
_ENCODE_ROOT = "https://www.encodeproject.org"
_ENRICHR_ROOT = "https://maayanlab.cloud/Enrichr"
_ENSEMBL_ROOT = "https://rest.ensembl.org"
_FDA_ROOT = "https://api.fda.gov"
_GNOMAD_ROOT = "https://gnomad.broadinstitute.org/api"
_GTOPDB_ROOT = "https://www.guidetopharmacology.org/services"
_GWAS_ROOT = "https://www.ebi.ac.uk/gwas/api"
_HGNC_ROOT = "https://rest.genenames.org"
_HPA_ROOT = "https://www.proteinatlas.org/api/search_download.php"
_INTERPRO_ROOT = "https://www.ebi.ac.uk/interpro/api"
_JASPAR_ROOT = "https://jaspar.elixir.no/api/v1"
_KEGG_ROOT = "https://rest.kegg.jp"
_MONARCH_ROOT = "https://api-v3.monarchinitiative.org/v3/api"
_MPD_ROOT = "https://phenome.jax.org/api"
_NCBI_EUTILS_ROOT = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils"
_NCBI_DATASETS_ROOT = "https://api.ncbi.nlm.nih.gov/datasets/v2alpha"
_OPENTARGETS_ROOT = "https://api.platform.opentargets.org/api/v4/graphql"
_PBDB_ROOT = "https://paleobiodb.org/data1.2"
_PRIDE_ROOT = "https://www.ebi.ac.uk/pride/ws/archive/v2"
_PUBCHEM_ROOT = "https://pubchem.ncbi.nlm.nih.gov/rest/pug"
_QUICKGO_ROOT = "https://www.ebi.ac.uk/QuickGO/services"
_RCSB_QUERY_ROOT = "https://search.rcsb.org/rcsbsearch/v2/query"
_RCSB_CORE_ROOT = "https://data.rcsb.org/rest/v1/core"
_REACTOME_ANALYSIS_ROOT = "https://reactome.org/AnalysisService"
_REACTOME_CONTENT_ROOT = "https://reactome.org/ContentService"
_REGULOMEDB_ROOT = "https://regulomedb.org/regulome-search/"
_REMAP_ROOT = "https://remap-rest.univ-amu.fr/api/V1"
_STRING_ROOT = "https://string-db.org/api/json"
_SYNAPSE_ROOT = "https://repo-prod.prod.sagebase.org/repo/v1"
_UCSC_ROOT = "https://api.genome.ucsc.edu"
_UNICHEM_ROOT = "https://www.ebi.ac.uk/unichem/api/v1"
_UNIPROT_ROOT = "https://rest.uniprot.org"
_WORMS_ROOT = "https://www.marinespecies.org/rest"


def _call(
    endpoint: str, service: str, **request_opts: Any) -> Dict[str, Any]:
    """Single funnel so every fetcher goes through ``smart_request``."""
    return smart_request(endpoint, service=service, **request_opts)


def _accept_json() -> Dict[str, str]:
    """Fresh Accept header for JSON endpoints."""
    return {"Accept": "application/json"}


def _accept_text() -> Dict[str, str]:
    """Fresh Accept header for plain-text endpoints (KEGG)."""
    return {"Accept": "text/plain"}


def _graphql(
    endpoint: str, document: str, variables: Dict[str, Any], service: str) -> Dict[str, Any]:
    """POST a GraphQL document and return the standard envelope."""
    return _call(
        endpoint,
        service,
        method="POST",
        json_data={"query": document, "variables": variables},
    )


def _pick(mapping: Dict[str, Any], *names: str) -> Dict[str, Any]:
    """Copy only the truthy named entries into a new query dict."""
    return {key: mapping[key] for key in names if mapping.get(key)}


# -----------------------------------------------------------------------------
# AlphaFold DB
# -----------------------------------------------------------------------------

def alphafold_get_prediction(
    uniprot_id: str) -> Dict[str, Any]:
    """Retrieve the AlphaFold model record for one UniProt accession."""
    return _call(f"{_ALPHAFOLD_ROOT}/prediction/{uniprot_id}", "alphafold")


# -----------------------------------------------------------------------------
# Ensembl BioMart — bulk identifier translation
# -----------------------------------------------------------------------------

def biomart_query(dataset: str = "hsapiens_gene_ensembl", attributes: Optional[List[str]] = None, filters: Optional[Dict[str, Union[str, List[str]]]] = None) -> Dict[str, Any]:
    """Run a BioMart martservice query and parse the TSV it returns.

    ``attributes`` chooses the output columns (default: ensembl gene id,
    external name, entrez id). ``filters`` maps filter names to a single
    value or a list joined with commas.
    """
    columns = attributes if attributes else [
        "ensembl_gene_id", "external_gene_name", "entrezgene_id",
    ]

    filter_markup = []
    for filter_name, raw_value in (filters or {}).items():
        if isinstance(raw_value, list):
            joined = ",".join(str(item) for item in raw_value)
        else:
            joined = str(raw_value)
        filter_markup.append(
            f'<Filter name="{filter_name}" value="{joined}" />'
        )
    column_markup = "".join(
        f'<Attribute name="{name}" />' for name in columns
    )
    document = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        "<!DOCTYPE Query>\n"
        '<Query virtualSchemaName="default" formatter="TSV" header="1" '
        'uniqueRows="0" count="" datasetConfigVersion="0.6">\n'
        f'  <Dataset name="{dataset}" interface="default">\n'
        f'    {"".join(filter_markup)}\n'
        f"    {column_markup}\n"
        "  </Dataset>\n"
        "</Query>"
    )

    outcome = smart_request(
        _BIOMART_ROOT,
        params={"query": document},
        service="biomart",
        timeout=120,
    )
    if not outcome.get("success"):
        return outcome

    body = outcome.get("result")
    if isinstance(body, dict):
        text = body.get("raw_text", "")
    else:
        text = body if isinstance(body, str) else ""
    if not text or text.lstrip().startswith("Query ERROR"):
        return dict(
            success=False,
            error=f"BioMart query error: {text[:200]}",
        )

    table = text.strip().split("\n")
    if not table:
        return dict(success=False, error="BioMart gave back an empty table")
    headers = [cell.strip() for cell in table[0].split("\t")]
    rows = []
    for line in table[1:]:
        cells = line.split("\t")
        if len(cells) == len(headers):
            rows.append(dict(zip(headers, cells)))

    return dict(
        success=True,
        result=dict(columns=headers, rows=rows, row_count=len(rows)),
        evidence=dict(
            source="biomart",
            operation="query",
            dataset=dataset, attributes=columns, filters=filters,
        ),
    )


def biomart_convert_ids(ids: List[str], from_type: str = "external_gene_name", to_type: str = "ensembl_gene_id", dataset: str = "hsapiens_gene_ensembl") -> Dict[str, Any]:
    """Translate identifiers through a BioMart attribute pair.

    Valid type names include ``ensembl_gene_id``,
    ``ensembl_transcript_id``, ``ensembl_peptide_id``,
    ``external_gene_name``, ``hgnc_symbol``, ``hgnc_id``,
    ``entrezgene_id``, ``uniprot_gn_id``, ``refseq_mrna``, and
    ``refseq_peptide``.
    """
    return biomart_query(dataset, attributes=[from_type, to_type],
                         filters={from_type: ids})


# -----------------------------------------------------------------------------
# cBioPortal — cancer genomics
# -----------------------------------------------------------------------------

def cbioportal_get_studies(
    limit: int = 20) -> Dict[str, Any]:
    """Page through the public list of cBioPortal studies."""
    return _call(
        f"{_CBIOPORTAL_ROOT}/studies",
        "cbioportal",
        params={"pageSize": limit, "pageNumber": 0},
        headers=_accept_json(),
    )


def cbioportal_get_molecular_profiles(
    study_id: str) -> Dict[str, Any]:
    """List the molecular profiles attached to one study."""
    return _call(
        f"{_CBIOPORTAL_ROOT}/studies/{study_id}/molecular-profiles",
        "cbioportal",
        headers=_accept_json(),
    )


def cbioportal_get_clinical_data(
    study_id: str, limit: int = 20) -> Dict[str, Any]:
    """Fetch clinical rows for a study."""
    return _call(
        f"{_CBIOPORTAL_ROOT}/studies/{study_id}/clinical-data",
        "cbioportal",
        params={"pageSize": limit, "pageNumber": 0},
        headers=_accept_json(),
    )


# -----------------------------------------------------------------------------
# ChEMBL — bioactive molecules and targets
# -----------------------------------------------------------------------------

def chembl_get_molecule(
    chembl_id: str) -> Dict[str, Any]:
    """Fetch one molecule record, e.g. ``CHEMBL25``."""
    return _call(
        f"{_CHEMBL_ROOT}/molecule/{chembl_id}.json", "chembl"
    )


def chembl_search_molecules(
    query: str, limit: int = 10) -> Dict[str, Any]:
    """Run a ChEMBL molecule search such as ``molecule_chembl_id:CHEMBL25``."""
    return _call(
        f"{_CHEMBL_ROOT}/molecule/search",
        "chembl",
        params={"q": query, "limit": limit},
    )


def chembl_get_target(
    chembl_id: str) -> Dict[str, Any]:
    """Fetch one ChEMBL target record."""
    return _call(f"{_CHEMBL_ROOT}/target/{chembl_id}.json", "chembl")


def chembl_get_activities_for_target(
    target_chembl_id: str, limit: int = 20) -> Dict[str, Any]:
    """Bioassay activity rows associated with a target."""
    return _call(
        f"{_CHEMBL_ROOT}/activity.json",
        "chembl",
        params={"target_chembl_id": target_chembl_id, "limit": limit},
    )


def chembl_get_approved_drugs(
    limit: int = 20) -> Dict[str, Any]:
    """Molecules that reached max clinical phase 4 (approved)."""
    return _call(
        f"{_CHEMBL_ROOT}/molecule.json",
        "chembl",
        params={"max_phase": 4, "limit": limit},
    )


# -----------------------------------------------------------------------------
# ClinicalTrials.gov study registry
# -----------------------------------------------------------------------------

def clinicaltrials_search(
    query: str, max_results: int = 10) -> Dict[str, Any]:
    """Query the v2 studies endpoint, e.g. ``BRCA1 breast cancer``."""
    return _call(
        _CTGOV_ROOT,
        "clinicaltrials",
        params={
            "query.term": query, "pageSize": max_results, "format": "json",
        },
    )


# -----------------------------------------------------------------------------
# ClinVar (NLM clinical tables service — distinct from the eutils route)
# -----------------------------------------------------------------------------

def clinvar_search_variants(
    query: str, limit: int = 10) -> Dict[str, Any]:
    """Free-text ClinVar lookup — accepts strings like ``BRCA1`` or
    ``c.5266dupC``."""
    return _call(
        f"{_CLINVAR_TABLES_ROOT}/search",
        "clinvar",
        params={"terms": query, "count": limit, "fmt": "json"},
    )


def clinvar_search_by_gene(
    gene_symbol: str, limit: int = 10) -> Dict[str, Any]:
    """ClinVar variants confined to one gene."""
    return clinvar_search_variants(query=f"gene:{gene_symbol}", limit=limit)


def clinvar_search_by_condition(
    condition: str, limit: int = 10) -> Dict[str, Any]:
    """ClinVar variants tied to a condition/disease term."""
    return clinvar_search_variants(query=f"condition:{condition}", limit=limit)


# -----------------------------------------------------------------------------
# DailyMed — drug labeling (SPL)
# -----------------------------------------------------------------------------

def dailymed_search_drugnames(
    search: str = "", max_results: int = 25) -> Dict[str, Any]:
    """Look up drug product names known to DailyMed."""
    query = {"pagesize": max_results}
    if search:
        query["drugname"] = search
    return _call(
        f"{_DAILYMED_ROOT}/drugnames.json", "dailymed", params=query
    )


def dailymed_get_spl(
    set_id: str) -> Dict[str, Any]:
    """Fetch one Structured Product Label document by set id."""
    return _call(f"{_DAILYMED_ROOT}/spls/{set_id}.json", "dailymed")


def dailymed_search_spls(search: str = "", max_results: int = 25) -> Dict[str, Any]:
    """Search SPL documents by text."""
    query: Dict[str, Any] = {"pagesize": max_results}
    if search:
        query["search"] = search
    return _call(f"{_DAILYMED_ROOT}/spls.json", "dailymed", params=query)


def dailymed_get_ndcs(
    set_id: str = "") -> Dict[str, Any]:
    """National Drug Code listings — globally, or for one SPL."""
    if set_id:
        endpoint = f"{_DAILYMED_ROOT}/spls/{set_id}/ndcs.json"
    else:
        endpoint = f"{_DAILYMED_ROOT}/ndcs.json"
    return _call(endpoint, "dailymed")


# -----------------------------------------------------------------------------
# Disease Ontology vocabulary
# -----------------------------------------------------------------------------

def disease_ontology_search(
    query: str, limit: int = 10) -> Dict[str, Any]:
    """Free-text search over Disease Ontology terms."""
    return _call(
        _DO_ROOT, "disease_ontology", params={"q": query, "limit": limit}
    )


def disease_ontology_get_term(
    doid: str) -> Dict[str, Any]:
    """Fetch one term, e.g. ``DOID:1612`` (breast cancer)."""
    return _call(f"{_DO_ROOT}/{doid}", "disease_ontology")


# -----------------------------------------------------------------------------
# EMDB — cryo-EM density maps
# -----------------------------------------------------------------------------

def emdb_search(query: str = "", max_results: int = 10) -> Dict[str, Any]:
    """Search Electron Microscopy Data Bank entries."""
    endpoint = f"{_EMDB_ROOT}/search?query={query}&rows={max_results}"
    return _call(endpoint, "emdb", headers=_accept_json())


def emdb_get_entry(
    emdb_id: str) -> Dict[str, Any]:
    """Fetch one EMDB record such as ``EMD-10000``."""
    return _call(f"{_EMDB_ROOT}/entry/{emdb_id}", "emdb")


# -----------------------------------------------------------------------------
# ENCODE — functional genomics portal
# -----------------------------------------------------------------------------

def encode_search(search_term: str = "", entity_type: str = "Experiment", assay_title: str = "", file_format: str = "", max_results: int = 25) -> Dict[str, Any]:
    """Search the ENCODE portal.

    ``entity_type`` selects the object class (Experiment, File,
    Biosample, Dataset); ``assay_title`` and ``file_format`` narrow the
    hits; ``max_results`` may be ``"all"``.
    """
    query: Dict[str, Any] = dict(
        type=entity_type, format="json", limit=max_results
    )
    optional = {
        "searchTerm": search_term,
        "assay_title": assay_title,
        "file_format": file_format,
    }
    query.update(_pick(optional, "searchTerm", "assay_title", "file_format"))
    return _call(
        f"{_ENCODE_ROOT}/search/",
        "encode",
        params=query,
        headers=_accept_json(),
    )


def encode_get_experiment(
    accession: str) -> Dict[str, Any]:
    """Fetch one ENCODE experiment record by accession."""
    return _call(
        f"{_ENCODE_ROOT}/experiments/{accession}/",
        "encode",
        headers=_accept_json(),
    )


# -----------------------------------------------------------------------------
# Enrichr — gene set enrichment
# -----------------------------------------------------------------------------

def enrichr_get_libraries() -> Dict[str, Any]:  # full library list
    """Enumerate the libraries Enrichr can score gene lists against."""
    return _call(f"{_ENRICHR_ROOT}/datasetStatistics", "enrichr")


def enrichr_add_list(
    gene_list: List[str], description: str = "") -> Dict[str, Any]:
    """Upload genes to Enrichr; the reply carries the ``userListId``."""
    from .bio_rate_limit import http_request

    endpoint = f"{_ENRICHR_ROOT}/addList"
    multipart = dict(
        list=(None, "\n".join(gene_list)),
        description=(None, description),
    )
    reply = http_request(
        "POST", endpoint, files=multipart, timeout=30)
    reply.raise_for_status()
    return dict(
        success=True,
        result=reply.json(),
        query_info=dict(endpoint=endpoint, service="enrichr"),
    )


def enrichr_enrich(
    user_list_id: int, library: str = "GO_Biological_Process_2023") -> Dict[str, Any]:
    """Score an uploaded list against a library such as
    ``KEGG_2021_Human``."""
    return _call(
        f"{_ENRICHR_ROOT}/enrich",
        "enrichr",
        params={"userListId": user_list_id, "backgroundType": library},
    )


def enrichr_enrich_gene_list(
    gene_list: List[str], library: str = "GO_Biological_Process_2023") -> Dict[str, Any]:
    """Upload a gene list and return its enrichment in one step."""
    submission = enrichr_add_list(
        gene_list, description=f"Gene list for {library}"
    )
    if not submission.get("success"):
        return submission
    list_id = submission["result"].get("userListId")
    if not list_id:
        return dict(success=False, error="Enrichr returned no user list ID")
    return enrichr_enrich(list_id, library)


# -----------------------------------------------------------------------------
# Ensembl REST
# -----------------------------------------------------------------------------

def ensembl_lookup_id(
    ensembl_id: str, expand: bool = False) -> Dict[str, Any]:
    """Resolve a stable ID (gene, transcript, or protein)."""
    query = {"expand": "1"} if expand else None
    return _call(
        f"{_ENSEMBL_ROOT}/lookup/id/{ensembl_id}",
        "ensembl",
        params=query,
        headers=_accept_json(),
    )


def ensembl_lookup_symbol(
    species: str, symbol: str, expand: bool = False) -> Dict[str, Any]:
    """Resolve a gene symbol within a species, e.g. ``human``/``TP53``."""
    query = {"expand": "1"} if expand else None
    return _call(
        f"{_ENSEMBL_ROOT}/lookup/symbol/{species}/{symbol}",
        "ensembl",
        params=query,
        headers=_accept_json(),
    )


def ensembl_get_sequence(
    ensembl_id: str, seq_type: str = "genomic") -> Dict[str, Any]:
    """Sequence for a stable ID — ``genomic``, ``cds``, ``cdna``, or
    ``protein``."""
    return _call(
        f"{_ENSEMBL_ROOT}/sequence/id/{ensembl_id}",
        "ensembl",
        params={"type": seq_type},
        headers=_accept_json(),
    )


def ensembl_get_homology(
    ensembl_id: str, species: Optional[str] = None) -> Dict[str, Any]:
    """Homologs of a gene, optionally restricted to a target species."""
    query = {"target_species": species} if species else None
    return _call(
        f"{_ENSEMBL_ROOT}/homology/id/{ensembl_id}",
        "ensembl",
        params=query,
        headers=_accept_json(),
    )


def ensembl_vep_hgvs(
    hgvs_notation: str) -> Dict[str, Any]:
    """Score an HGVS string through the Variant Effect Predictor, e.g.
    ``COSM476:g.COSG1:c.1518C>T``."""
    slug = quote(hgvs_notation, safe="")
    return _call(
        f"{_ENSEMBL_ROOT}/vep/human/hgvs/{slug}",
        "ensembl",
        headers=_accept_json(),
    )


def ensembl_vep_region(
    region: str, allele: str) -> Dict[str, Any]:
    """VEP for a locus given as ``1:6524705:6524705`` plus ``C/T``."""
    return _call(
        f"{_ENSEMBL_ROOT}/vep/human/region/{region}/{allele}",
        "ensembl",
        headers=_accept_json(),
    )


def ensembl_get_phenotype_gene(
    ensembl_id: str) -> Dict[str, Any]:
    """Phenotype annotations linked to a human gene."""
    return _call(
        f"{_ENSEMBL_ROOT}/phenotype/gene/human/{ensembl_id}",
        "ensembl",
        headers=_accept_json(),
    )


def ensembl_get_xrefs(
    ensembl_id: str) -> Dict[str, Any]:
    """Cross-database references attached to a stable ID."""
    return _call(
        f"{_ENSEMBL_ROOT}/xrefs/id/{ensembl_id}",
        "ensembl",
        headers=_accept_json(),
    )


# -----------------------------------------------------------------------------
# openFDA
# -----------------------------------------------------------------------------

def fda_search(
    endpoint: str, query: str, limit: int = 10) -> Dict[str, Any]:
    """Search an openFDA endpoint — ``drug/event``, ``drug/label``,
    ``drug/enforcement`` — e.g. ``openfda.brand_name:aspirin``."""
    return _call(
        f"{_FDA_ROOT}/{endpoint}.json",
        "fda",
        params={"search": query, "limit": limit},
    )


def fda_drug_events(
    query: str, limit: int = 10) -> Dict[str, Any]:
    """Adverse-event reports matching the query."""
    return fda_search(endpoint="drug/event", query=query, limit=limit)


def fda_drug_labels(
    query: str, limit: int = 10) -> Dict[str, Any]:
    """Drug labeling documents matching the query."""
    return fda_search(endpoint="drug/label", query=query, limit=limit)


# -----------------------------------------------------------------------------
# gnomAD — population allele frequencies (GraphQL)
# -----------------------------------------------------------------------------

_GNOMAD_VARIANT_DOC = (
    "query Variant($variantId: String!, $datasetId: DatasetId!) { "
    "variant(variantId: $variantId, datasetId: $datasetId) { "
    "variantId chrom pos ref alt "
    "genome { ac an af } exome { ac an af } } }"
)
_GNOMAD_COVERAGE_DOC = (
    "query Gene($symbol: String!, $datasetId: DatasetId!) { "
    "gene(symbol: $symbol, datasetId: $datasetId) { "
    "symbol chrom start stop "
    "exome { coverage { mean median } } } }"
)


def gnomad_search_variant(chrom: str, pos: int, ref: str, alt: str, dataset: str = "gnomad_r4") -> Dict[str, Any]:
    """Allele counts/frequencies for one variant in gnomAD."""
    variant_id = "-".join([str(chrom), str(pos), ref, alt])
    binding = {"variantId": variant_id, "datasetId": dataset}
    return _graphql(_GNOMAD_ROOT, _GNOMAD_VARIANT_DOC, binding, "gnomad")


def gnomad_get_gene_coverage(
    gene_symbol: str, dataset: str = "gnomad_r4") -> Dict[str, Any]:
    """Mean/median exome coverage for a gene in gnomAD."""
    binding = {"symbol": gene_symbol, "datasetId": dataset}
    return _graphql(_GNOMAD_ROOT, _GNOMAD_COVERAGE_DOC, binding, "gnomad")


# -----------------------------------------------------------------------------
# GtoPdb — Guide to Pharmacology
# -----------------------------------------------------------------------------

def gtopdb_search_targets(target_type: str = "", name: str = "", max_results: int = 25) -> Dict[str, Any]:
    """Search pharmacological targets (GPCR, NHR, LGIC, VGIC, ...)."""
    query = _pick(
        {"type": target_type, "name": name}, "type", "name"
    )
    return _call(f"{_GTOPDB_ROOT}/targets", "gtopdb", params=query)


def gtopdb_get_target(
    target_id: int) -> Dict[str, Any]:
    """Fetch one target record by numeric id."""
    return _call(f"{_GTOPDB_ROOT}/targets/{target_id}", "gtopdb")


def gtopdb_search_ligands(name: str = "", ligand_type: str = "", max_results: int = 25) -> Dict[str, Any]:
    """Search ligands by name and/or ligand class."""
    query = _pick({"name": name, "type": ligand_type}, "name", "type")
    return _call(f"{_GTOPDB_ROOT}/ligands", "gtopdb", params=query)


def gtopdb_get_ligand(
    ligand_id: int) -> Dict[str, Any]:
    """Fetch one ligand record by numeric id."""
    return _call(f"{_GTOPDB_ROOT}/ligands/{ligand_id}", "gtopdb")


def gtopdb_get_interactions(
    target_id: int = 0, ligand_id: int = 0) -> Dict[str, Any]:
    """Interaction rows for a target, a ligand, or the full list."""
    endpoint = (
        f"{_GTOPDB_ROOT}/targets/{target_id}/interactions" if target_id
        else f"{_GTOPDB_ROOT}/ligands/{ligand_id}/interactions"
        if ligand_id else f"{_GTOPDB_ROOT}/interactions"
    )
    return _call(endpoint, "gtopdb")


# -----------------------------------------------------------------------------
# GWAS Catalog associations
# -----------------------------------------------------------------------------

def gwas_catalog_search(
    query: str, limit: int = 10) -> Dict[str, Any]:
    """Search trait associations — e.g. ``breast cancer`` or ``BMI``."""
    return _call(
        f"{_GWAS_ROOT}/search",
        "gwas_catalog",
        params={"q": query, "size": limit, "format": "json"},
    )


def gwas_catalog_get_by_gene(
    gene_symbol: str, limit: int = 10) -> Dict[str, Any]:
    """Associations implicating one gene."""
    return gwas_catalog_search(query=f"gene:{gene_symbol}", limit=limit)


def gwas_catalog_get_by_trait(
    trait: str, limit: int = 10) -> Dict[str, Any]:
    """Associations for a trait or disease."""
    return gwas_catalog_search(query=f"trait:{trait}", limit=limit)


# -----------------------------------------------------------------------------
# HGNC — human gene nomenclature
# -----------------------------------------------------------------------------

def hgnc_fetch_by_symbol(
    symbol: str) -> Dict[str, Any]:
    """Approved nomenclature record for a symbol like ``TP53``."""
    return _call(
        f"{_HGNC_ROOT}/fetch/symbol/{symbol}",
        "hgnc",
        headers=_accept_json(),
    )


def hgnc_fetch_by_id(
    hgnc_id: str) -> Dict[str, Any]:
    """Record for an HGNC id like ``HGNC:11998``."""
    return _call(
        f"{_HGNC_ROOT}/fetch/hgnc_id/{hgnc_id}",
        "hgnc",
        headers=_accept_json(),
    )


def hgnc_search(
    query: str, max_results: int = 10) -> Dict[str, Any]:
    """Search the nomenclature index, e.g. ``symbol:TP*``."""
    return _call(
        f"{_HGNC_ROOT}/search",
        "hgnc",
        params={"search": query, "size": max_results},
        headers=_accept_json(),
    )


# -----------------------------------------------------------------------------
# Human Protein Atlas
# -----------------------------------------------------------------------------

def hpa_get_gene(
    gene_symbol: str) -> Dict[str, Any]:
    """Download the HPA record for a gene."""
    return _call(
        _HPA_ROOT,
        "hpa",
        params=dict(search=gene_symbol, format="json", compress="no"),
    )


def hpa_get_tissue_expression(
    gene_symbol: str) -> Dict[str, Any]:
    """Just the gene + tissue-normal-expression columns from HPA."""
    return _call(
        _HPA_ROOT,
        "hpa",
        params=dict(
            search=gene_symbol, format="json", compress="no",
            columns="g,tn",
        ),
    )


# -----------------------------------------------------------------------------
# InterPro — protein families, domains, sites
# -----------------------------------------------------------------------------

def interpro_search_entry(accession: str = "", search_text: str = "", source: str = "", entry_type: str = "", max_results: int = 10) -> Dict[str, Any]:
    """Search InterPro entries by accession, text, member source, type."""
    query: Dict[str, Any] = {"page_size": max_results, "page": 1}
    endpoint = f"{_INTERPRO_ROOT}/entry/interpro"
    if bool(accession):
        endpoint = f"{endpoint}/{accession.lower()}"
    if bool(search_text):
        query["search"] = search_text
    if source:
        endpoint = f"{_INTERPRO_ROOT}/entry/{source}"
    if bool(entry_type):
        query["type"] = entry_type
    return _call(endpoint, "interpro", params=query)


def interpro_get_entry(
    accession: str) -> Dict[str, Any]:
    """Fetch one InterPro entry such as ``IPR023411``."""
    return _call(
        f"{_INTERPRO_ROOT}/entry/interpro/{accession.lower()}", "interpro"
    )


def interpro_search_protein(uniprot_id: str = "", search_text: str = "", max_results: int = 10) -> Dict[str, Any]:
    """Search InterPro protein entries (optionally one UniProt id)."""
    query: Dict[str, Any] = {"page_size": max_results, "page": 1}
    endpoint = f"{_INTERPRO_ROOT}/protein/uniprot"
    if bool(uniprot_id):
        endpoint = f"{endpoint}/{uniprot_id}"
    if bool(search_text):
        query["search"] = search_text
    return _call(endpoint, "interpro", params=query)


# -----------------------------------------------------------------------------
# JASPAR — TF binding profiles
# -----------------------------------------------------------------------------

def jaspar_search_matrices(tax_group: str = "", collection: str = "CORE", name: str = "", max_results: int = 25) -> Dict[str, Any]:
    """Search position-frequency matrices by taxon, collection, name."""
    query: Dict[str, Any] = {"page_size": max_results, "page": 1}
    optional = {
        "tax_group": tax_group,
        "collection": collection,
        "name": name,
    }
    query.update(_pick(optional, "tax_group", "collection", "name"))
    return _call(f"{_JASPAR_ROOT}/matrix/", "jaspar", params=query)


def jaspar_get_matrix(
    matrix_id: str) -> Dict[str, Any]:
    """Fetch one matrix by id, e.g. ``MA0002.2``."""
    matrix_id = matrix_id if matrix_id.endswith("/") else matrix_id + "/"
    return _call(f"{_JASPAR_ROOT}/matrix/{matrix_id}", "jaspar")


def jaspar_get_tffms(
    tax_id: int = 9606) -> Dict[str, Any]:
    """Transcription factor flexible models for a taxonomy id."""
    return _call(
        f"{_JASPAR_ROOT}/tffm/",
        "jaspar",
        params={"tax_id": tax_id, "page_size": 25},
    )


# -----------------------------------------------------------------------------
# KEGG — pathways, genes, compounds, conversions
# -----------------------------------------------------------------------------

def kegg_list(
    database: str, organism: Optional[str] = None) -> Dict[str, Any]:
    """List entries of a KEGG database (``pathway``, ``brite``,
    ``module``, ``disease``, ``drug``, ...), optionally per organism."""
    suffix = f"{database}/{organism}" if organism else database
    return _call(
        f"{_KEGG_ROOT}/list/{suffix}", "kegg", headers=_accept_text()
    )


def kegg_find(
    database: str, query: str) -> Dict[str, Any]:
    """Keyword search inside one KEGG database."""
    return _call(
        f"{_KEGG_ROOT}/find/{database}/{query}",
        "kegg",
        headers=_accept_text(),
    )


def kegg_get(
    entry_id: str) -> Dict[str, Any]:
    """Fetch a KEGG entry like ``hsa00010`` (glycolysis)."""
    return _call(
        f"{_KEGG_ROOT}/get/{entry_id}", "kegg", headers=_accept_text()
    )


def kegg_link(
    target: str, source: str) -> Dict[str, Any]:
    """Cross-references between databases — ``kegg_link("pathway",
    "hsa")`` lists human pathways."""
    return _call(
        f"{_KEGG_ROOT}/link/{target}/{source}",
        "kegg",
        headers=_accept_text(),
    )


def kegg_conv(
    target: str, source: str) -> Dict[str, Any]:
    """Identifier conversion — ``kegg_conv("ncbi-geneid", "hsa")`` maps
    KEGG gene ids to NCBI."""
    return _call(
        f"{_KEGG_ROOT}/conv/{target}/{source}",
        "kegg",
        headers=_accept_text(),
    )


# -----------------------------------------------------------------------------
# Monarch Initiative — phenotype/genotype knowledge graph
# -----------------------------------------------------------------------------

def monarch_search(query: str, category: str = "", max_results: int = 10) -> Dict[str, Any]:
    """Entity search across genes, diseases, and phenotypes."""
    query_args: Dict[str, Any] = dict(q=query, limit=max_results)
    if bool(category):
        query_args["category"] = category
    return _call(f"{_MONARCH_ROOT}/search", "monarch", params=query_args)


def monarch_get_entity(
    entity_id: str) -> Dict[str, Any]:
    """Entity detail for ids like ``MONDO:0007947`` or ``HGNC:1100``."""
    return _call(f"{_MONARCH_ROOT}/entity/{entity_id}", "monarch")


def monarch_get_associations(entity_id: str, category: str = "", max_results: int = 10) -> Dict[str, Any]:
    """Associations where the entity appears as subject."""
    query_args: Dict[str, Any] = dict(
        subject=entity_id, limit=max_results
    )
    if bool(category):
        query_args["category"] = category
    return _call(
        f"{_MONARCH_ROOT}/association", "monarch", params=query_args
    )


# -----------------------------------------------------------------------------
# MPD — Mouse Phenome Database
# -----------------------------------------------------------------------------

def mpd_list_projects(
    max_results: int = 20) -> Dict[str, Any]:
    """List phenotyping projects."""
    return _call(
        f"{_MPD_ROOT}/projects",
        "mpd",
        params=dict(format="json", limit=max_results),
    )


def mpd_get_strain_info(
    strain_name: str = "") -> Dict[str, Any]:
    """Strain metadata; empty name returns the general listing."""
    query: Dict[str, Any] = {"format": "json"}
    if bool(strain_name):
        query["name"] = strain_name
    return _call(f"{_MPD_ROOT}/straininfo", "mpd", params=query)


def mpd_get_gene_info(
    gene_symbol: str) -> Dict[str, Any]:
    """Gene info — use mouse nomenclature (``Trp53``, not ``TP53``)."""
    return _call(
        f"{_MPD_ROOT}/geneinfo/{gene_symbol}",
        "mpd",
        params=dict(format="json"),
    )


def mpd_get_measures_by_ontology(
    ontology_id: str) -> Dict[str, Any]:
    """Phenotype measures under an ontology term like ``VT:0010488``."""
    return _call(
        f"{_MPD_ROOT}/pheno/measures_by_ontology/{ontology_id}",
        "mpd",
        params=dict(format="json"),
    )


# -----------------------------------------------------------------------------
# NCBI — E-utilities (PubMed, Gene, GEO, dbSNP, ClinVar) + Datasets
# -----------------------------------------------------------------------------

def ncbi_esearch(
    database: str, term: str, retmax: int = 10) -> Dict[str, Any]:
    """ESearch — ids matching ``term`` in any Entrez database."""
    return _call(
        f"{_NCBI_EUTILS_ROOT}/esearch.fcgi",
        "ncbi",
        params=dict(
            db=database, term=term, retmode="json", retmax=retmax
        ),
    )


def ncbi_efetch(database: str, ids: List[str], rettype: str = "abstract", retmode: str = "xml") -> Dict[str, Any]:
    """EFetch — full records for a list of ids."""
    return _call(
        f"{_NCBI_EUTILS_ROOT}/efetch.fcgi",
        "ncbi",
        params=dict(
            db=database, id=",".join(ids), rettype=rettype,
            retmode=retmode,
        ),
    )


def ncbi_esummary(
    database: str, ids: List[str]) -> Dict[str, Any]:
    """ESummary — document summaries for a list of ids."""
    return _call(
        f"{_NCBI_EUTILS_ROOT}/esummary.fcgi",
        "ncbi",
        params=dict(db=database, id=",".join(ids), retmode="json"),
    )


def ncbi_elink(
    dbfrom: str, db: str, ids: List[str]) -> Dict[str, Any]:
    """ELink — related records in ``db`` for ids from ``dbfrom``."""
    return _call(
        f"{_NCBI_EUTILS_ROOT}/elink.fcgi",
        "ncbi",
        params=dict(
            dbfrom=dbfrom, db=db, id=",".join(ids), retmode="json"
        ),
    )


def pubmed_search(
    query: str, max_results: int = 10) -> Dict[str, Any]:
    """PubMed query, e.g. ``BRCA1[Title] AND breast cancer``."""
    return ncbi_esearch(database="pubmed", term=query, retmax=max_results)


def pubmed_fetch_details(
    pmids: List[str]) -> Dict[str, Any]:
    """Titles/authors/abstracts for the given PMIDs."""
    return ncbi_efetch(
        "pubmed", pmids, rettype="abstract", retmode="xml"
    )


def pubmed_get_summaries(
    pmids: List[str]) -> Dict[str, Any]:
    """Doc summaries for the given PMIDs."""
    return ncbi_esummary(database="pubmed", ids=pmids)


def ncbi_gene_search(
    query: str, max_results: int = 10) -> Dict[str, Any]:
    """Search the NCBI Gene database."""
    return ncbi_esearch(database="gene", term=query, retmax=max_results)


def ncbi_gene_fetch(
    gene_ids: List[str]) -> Dict[str, Any]:
    """Gene records for the given Gene ids."""
    return ncbi_efetch(
        "gene", gene_ids, rettype="gene_table", retmode="text"
    )


def geo_search(
    query: str, max_results: int = 10) -> Dict[str, Any]:
    """Search GEO DataSets."""
    return ncbi_esearch(database="gds", term=query, retmax=max_results)


def geo_get_summaries(
    gds_ids: List[str]) -> Dict[str, Any]:
    """Summaries for GEO accession ids."""
    return ncbi_esummary(database="gds", ids=gds_ids)


def dbsnp_search(
    query: str, max_results: int = 10) -> Dict[str, Any]:
    """Search dbSNP for variant records."""
    return ncbi_esearch(database="snp", term=query, retmax=max_results)


def clinvar_ncbi_search(
    query: str, max_results: int = 10) -> Dict[str, Any]:
    """Search ClinVar through NCBI eutils."""
    return ncbi_esearch(database="clinvar", term=query, retmax=max_results)


def clinvar_ncbi_fetch(
    clinvar_ids: List[str]) -> Dict[str, Any]:
    """Full ClinVar records for the given ids."""
    return ncbi_efetch(
        "clinvar", clinvar_ids, rettype="clinvarset", retmode="xml"
    )


def ncbi_datasets_get_gene(
    gene_ids: List[Union[int, str]]) -> Dict[str, Any]:
    """Gene reports from the Datasets v2 API for numeric gene ids."""
    numeric = [int(gid) for gid in gene_ids if str(gid).isdigit()]
    if not numeric:
        return dict(
            success=False,
            error="No numeric NCBI gene ids were supplied",
        )
    return _call(
        f"{_NCBI_DATASETS_ROOT}/gene_dataset",
        "ncbi_datasets",
        method="POST",
        json_data=dict(gene_ids=numeric, returned_content="gene"),
    )


def ncbi_datasets_get_gene_by_symbol(
    symbol: str, taxon: str = "human") -> Dict[str, Any]:
    """Gene report for a symbol like ``TP53`` within a taxon."""
    return _call(
        f"{_NCBI_DATASETS_ROOT}/gene_dataset",
        "ncbi_datasets",
        method="POST",
        json_data=dict(
            gene_symbols=[symbol], taxon=taxon, returned_content="gene"
        ),
    )


def ncbi_esearch_ensembl(
    ensembl_id: str) -> Dict[str, Any]:
    """Resolve an Ensembl gene id (``ENSG00000141510``) to an NCBI Gene
    id via the ``[Ensembl Gene ID]`` index."""
    return _call(
        f"{_NCBI_EUTILS_ROOT}/esearch.fcgi",
        "ncbi",
        params=dict(
            db="gene", term=f"{ensembl_id}[Ensembl Gene ID]",
            retmode="json", retmax="1",
        ),
    )


# -----------------------------------------------------------------------------
# OpenTargets (GraphQL)
# -----------------------------------------------------------------------------

_OT_SEARCH_DOC = (
    "query SearchTargets($query: String!, $size: Int!) { "
    "search(queryString: $query, size: $size) { "
    "hits { id name entity score } } }"
)
_OT_ASSOCS_DOC = (
    "query Associations($targetId: String!) { "
    "diseaseAssociations(targetId: $targetId) { "
    "rows { disease { id name } score } } }"
)


def opentargets_search_targets(
    query: str, limit: int = 10) -> Dict[str, Any]:
    """Full-text target/disease search on the OpenTargets platform."""
    binding = {"query": query, "size": limit}
    return _graphql(
        _OPENTARGETS_ROOT, _OT_SEARCH_DOC, binding, "opentarget"
    )


def opentargets_get_associations(
    target_id: str, disease_id: Optional[str] = None) -> Dict[str, Any]:
    """Disease association rows for a target."""
    binding = {"targetId": target_id}
    return _graphql(
        _OPENTARGETS_ROOT, _OT_ASSOCS_DOC, binding, "opentarget"
    )


# -----------------------------------------------------------------------------
# Paleobiology Database
# -----------------------------------------------------------------------------

def paleobiology_search_occurrences(scientificname: str = "", taxon_name: str = "", max_results: int = 10) -> Dict[str, Any]:
    """Fossil occurrence records filtered by name."""
    query: Dict[str, Any] = {"limit": max_results, "show": "phylo,class"}
    if bool(scientificname):
        query["scientificname"] = scientificname
    if bool(taxon_name):
        query["base_name"] = taxon_name
    return _call(
        f"{_PBDB_ROOT}/occs/list.json", "paleobiology", params=query
    )


def paleobiology_search_taxa(
    taxon_name: str = "", max_results: int = 10) -> Dict[str, Any]:
    """Taxonomic records matching a name."""
    query: Dict[str, Any] = {"limit": max_results, "show": "phylo,class"}
    if bool(taxon_name):
        query["name"] = taxon_name
    return _call(
        f"{_PBDB_ROOT}/taxa/list.json", "paleobiology", params=query
    )


def paleobiology_get_single_occurrence(
    occurrence_id: int) -> Dict[str, Any]:
    """One occurrence record by its numeric id."""
    return _call(
        f"{_PBDB_ROOT}/occs/single.json",
        "paleobiology",
        params={"occurrence_id": occurrence_id},
    )


# -----------------------------------------------------------------------------
# RCSB PDB — macromolecular structures
# -----------------------------------------------------------------------------

def pdb_search(
    query: str, limit: int = 10) -> Dict[str, Any]:
    """Full-text structure search on RCSB titles."""
    body = dict(
        query=dict(
            type="group",
            logical_operator="and",
            nodes=[
                dict(
                    type="terminal",
                    service="text",
                    parameters=dict(
                        attribute="struct.title",
                        operator="contains",
                        value=query,
                    ),
                )
            ],
        ),
        return_type="entry",
        request_options=dict(paginate=dict(start=0, rows=limit)),
    )
    return _call(_RCSB_QUERY_ROOT, "pdb", method="POST", json_data=body)


def pdb_get_entry(
    pdb_id: str) -> Dict[str, Any]:
    """Core entry record for a PDB id like ``4HHB``."""
    return _call(f"{_RCSB_CORE_ROOT}/entry/{pdb_id.upper()}", "pdb")


# -----------------------------------------------------------------------------
# PRIDE — proteomics archive
# -----------------------------------------------------------------------------

def pride_search_projects(keyword: str = "", species: str = "", tissue: str = "", disease: str = "", max_results: int = 10) -> Dict[str, Any]:
    """Search archived proteomics projects."""
    query: Dict[str, Any] = dict(pageSize=max_results, page=0)
    optional = dict(
        keyword=keyword, species=species, tissue=tissue, disease=disease
    )
    query.update(
        _pick(optional, "keyword", "species", "tissue", "disease")
    )
    return _call(f"{_PRIDE_ROOT}/projects", "pride", params=query)


def pride_get_project(
    accession: str) -> Dict[str, Any]:
    """One project record by accession."""
    return _call(f"{_PRIDE_ROOT}/projects/{accession}", "pride")


def pride_search_files(project_accession: str = "", max_results: int = 20) -> Dict[str, Any]:
    """List archive files, optionally narrowed to one project."""
    query: Dict[str, Any] = dict(pageSize=max_results, page=0)
    if bool(project_accession):
        query["projectAccession"] = project_accession
    return _call(f"{_PRIDE_ROOT}/files", "pride", params=query)


# -----------------------------------------------------------------------------
# PubChem (PUG-REST)
# -----------------------------------------------------------------------------

def pubchem_get_compound(
    cid: int) -> Dict[str, Any]:
    """Full compound record for a CID."""
    return _call(
        f"{_PUBCHEM_ROOT}/compound/cid/{cid}/JSON", "pubchem"
    )


def pubchem_search_by_name(
    name: str) -> Dict[str, Any]:
    """Resolve a compound name to its record."""
    slug = quote(name, safe="")
    return _call(
        f"{_PUBCHEM_ROOT}/compound/name/{slug}/JSON", "pubchem"
    )


def pubchem_get_properties(
    cids: List[int], properties: List[str]) -> Dict[str, Any]:
    """Selected computed properties for a batch of CIDs, e.g.
    ``["MolecularWeight", "MolecularFormula"]``."""
    cid_list = ",".join(str(cid) for cid in cids)
    prop_list = ",".join(properties)
    return _call(
        f"{_PUBCHEM_ROOT}/compound/cid/{cid_list}"
        f"/property/{prop_list}/JSON",
        "pubchem",
    )


def pubchem_get_synonyms(
    cid: int) -> Dict[str, Any]:
    """Synonym list for a compound."""
    return _call(
        f"{_PUBCHEM_ROOT}/compound/cid/{cid}/synonyms/JSON", "pubchem"
    )


def pubchem_get_description(
    cid: int) -> Dict[str, Any]:
    """Description records for a compound."""
    return _call(
        f"{_PUBCHEM_ROOT}/compound/cid/{cid}/description/JSON", "pubchem"
    )


# -----------------------------------------------------------------------------
# QuickGO — Gene Ontology
# -----------------------------------------------------------------------------

def quickgo_search_terms(
    query: str, limit: int = 10) -> Dict[str, Any]:
    """Search GO terms, e.g. ``apoptosis``."""
    return _call(
        f"{_QUICKGO_ROOT}/ontology/go/search",
        "quickgo",
        params={"query": query, "limit": limit},
    )


def quickgo_get_term(
    go_id: str) -> Dict[str, Any]:
    """One GO term record like ``GO:0006915``."""
    return _call(
        f"{_QUICKGO_ROOT}/ontology/go/terms/{go_id}", "quickgo"
    )


def quickgo_get_ancestors(
    go_id: str) -> Dict[str, Any]:
    """Ancestor terms of a GO term."""
    return _call(
        f"{_QUICKGO_ROOT}/ontology/go/terms/{go_id}/ancestors", "quickgo"
    )


def quickgo_search_annotations(
    gene_product: str, limit: int = 10) -> Dict[str, Any]:
    """GO annotations for a gene symbol or UniProt accession."""
    return _call(
        f"{_QUICKGO_ROOT}/annotation/search",
        "quickgo",
        params={"geneProduct": gene_product, "limit": limit},
    )


# -----------------------------------------------------------------------------
# Reactome
# -----------------------------------------------------------------------------

def reactome_analyze(
    identifiers: List[str], species: str = "Homo sapiens") -> Dict[str, Any]:
    """Over-representation analysis for UniProt/Ensembl/etc. ids."""
    from .bio_rate_limit import http_request

    endpoint = f"{_REACTOME_ANALYSIS_ROOT}/identifiers/"
    reply = http_request(
        "POST",
        endpoint,
        params=dict(species=species),
        data="\n".join(identifiers),
        headers={
            "Content-Type": "text/plain", "Accept": "application/json",
        },
        timeout=60,
    )
    reply.raise_for_status()
    return dict(
        success=True,
        result=reply.json(),
        query_info=dict(endpoint=endpoint, service="reactome"),
    )


def reactome_get_pathways_top(
    species: str = "Homo sapiens") -> Dict[str, Any]:
    """Top-level pathway list for a species."""
    slug = quote(species, safe="")
    return _call(
        f"{_REACTOME_CONTENT_ROOT}/data/pathways/top/{slug}", "reactome"
    )


def reactome_get_species() -> Dict[str, Any]:  # species catalogue
    """All species covered by Reactome."""
    return _call(f"{_REACTOME_CONTENT_ROOT}/data/species/all", "reactome")


# -----------------------------------------------------------------------------
# RegulomeDB
# -----------------------------------------------------------------------------

def regulomedb_search_region(region: str, genome: str = "GRCh38") -> Dict[str, Any]:
    """Regulatory evidence for an rsID (``rs35675666``) or a coordinate
    span (``chr11:5246919-5246919``) on ``GRCh38``/``GRCh37``."""
    return _call(
        _REGULOMEDB_ROOT,
        "regulomedb",
        params=dict(regions=region, genome=genome),
        headers=_accept_json(),
    )


# -----------------------------------------------------------------------------
# ReMap — transcription factor binding peaks
# -----------------------------------------------------------------------------

def remap_get_peaks(version: str = "2022", assembly: str = "hg38", datatype: str = "all", region: str = "", target: str = "", biotype: str = "") -> Dict[str, Any]:
    """TF binding peaks in a region (``chr1:100000-150000``), optionally
    filtered by TF (``CTCF``) or cell line (``MCF-7``)."""
    endpoint = (
        f"{_REMAP_ROOT}/get_peaks/{version}/{assembly}/{datatype}/{region}"
    )
    endpoint += (
        f"/target/{target}" if target
        else f"/biotype/{biotype}" if biotype else ""
    )
    return _call(endpoint, "remap")


def remap_list_tfs(
    version: str = "2022") -> Dict[str, Any]:
    """Catalogue of transcription factors in a ReMap release."""
    return _call(
        f"{_REMAP_ROOT}/catalogue/tf?version={version}", "remap"
    )


def remap_list_biotypes(
    version: str = "2022") -> Dict[str, Any]:
    """Catalogue of cell lines/biotypes in a ReMap release."""
    return _call(
        f"{_REMAP_ROOT}/catalogue/biotype?version={version}", "remap"
    )


# -----------------------------------------------------------------------------
# STRING — protein associations
# -----------------------------------------------------------------------------

def string_get_interactions(identifiers: List[str], species: int = 9606, score_threshold: int = 400) -> Dict[str, Any]:
    """Network edges among proteins (e.g. ``["TP53", "BRCA1"]``).

    ``species`` is an NCBI taxon id and ``score_threshold`` the minimum
    combined confidence on a 0–1000 scale.
    """
    return _call(
        f"{_STRING_ROOT}/network",
        "stringdb",
        params=dict(
            identifiers="\r".join(identifiers), species=species,
            required_score=score_threshold,
        ),
    )


def string_get_partners(
    identifier: str, species: int = 9606, limit: int = 10) -> Dict[str, Any]:
    """Highest-confidence interaction partners for one protein."""
    return _call(
        f"{_STRING_ROOT}/interaction_partners",
        "stringdb",
        params=dict(
            identifiers=identifier, species=species, limit=limit
        ),
    )


def string_get_functional_enrichment(
    identifiers: List[str], species: int = 9606) -> Dict[str, Any]:
    """Functional enrichment across the supplied protein set."""
    return _call(
        f"{_STRING_ROOT}/enrichment",
        "stringdb",
        params=dict(
            identifiers="\r".join(identifiers), species=species
        ),
    )


# -----------------------------------------------------------------------------
# Synapse — biomedical data platform
# -----------------------------------------------------------------------------

def synapse_search(query_term: str, query_type: str = "dataset", max_results: int = 20) -> Dict[str, Any]:
    """Search Synapse entities; ``query_type`` picks the node type
    (``dataset``, ``file``, ``folder``). Uses ``SYNAPSE_AUTH_TOKEN``
    when present."""
    headers = {"Content-Type": "application/json"}
    token = os.environ.get("SYNAPSE_AUTH_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    terms = [query_term] if isinstance(query_term, str) else query_term
    body = dict(
        queryTerm=terms,
        returnFields=["name", "node_type", "description"],
        start=0,
        size=max_results,
        booleanQuery=[{"key": "node_type", "value": query_type}],
    )
    return _call(
        f"{_SYNAPSE_ROOT}/search",
        "synapse",
        method="POST",
        json_data=body,
        headers=headers,
    )


# -----------------------------------------------------------------------------
# UCSC Genome Browser API
# -----------------------------------------------------------------------------

def ucsc_list_genomes() -> Dict[str, Any]:  # assembly catalogue
    """Genome assemblies served by UCSC."""
    return _call(f"{_UCSC_ROOT}/list/ucscGenomes", "ucsc")


def ucsc_list_chromosomes(
    genome: str = "hg38") -> Dict[str, Any]:
    """Chromosomes of an assembly."""
    return _call(
        f"{_UCSC_ROOT}/list/chromosomes",
        "ucsc",
        params=dict(genome=genome),
    )


def ucsc_list_tracks(
    genome: str = "hg38") -> Dict[str, Any]:
    """Annotation tracks available for an assembly."""
    return _call(
        f"{_UCSC_ROOT}/list/tracks", "ucsc", params=dict(genome=genome)
    )


def ucsc_get_sequence(genome: str = "hg38", chrom: str = "chr1", start: int = 0, end: int = 1000) -> Dict[str, Any]:
    """DNA sequence for a genomic interval."""
    return _call(
        f"{_UCSC_ROOT}/getData/sequence",
        "ucsc",
        params=dict(
            genome=genome, chrom=chrom, start=start, end=end
        ),
    )


# -----------------------------------------------------------------------------
# UniChem — chemical identifier cross-references
# -----------------------------------------------------------------------------

def unichem_get_sources() -> Dict[str, Any]:  # registry catalogue
    """Source registries UniChem knows about."""
    return _call(f"{_UNICHEM_ROOT}/sources", "unichem")


def unichem_search_compound(compound: str, id_type: str = "inchikey", search_components: bool = False) -> Dict[str, Any]:
    """Cross-references for a compound given as InChIKey, InChI, UCI,
    or source id; ``search_components`` also resolves mixture parts."""
    body = dict(type=id_type, compound=compound)
    if bool(search_components):
        body["searchComponents"] = True
    return _call(
        f"{_UNICHEM_ROOT}/compounds",
        "unichem",
        method="POST",
        json_data=body,
    )


def unichem_connectivity_search(compound: str, id_type: str = "inchi", search_components: bool = False) -> Dict[str, Any]:
    """Records sharing the same connectivity layer (active ingredient)."""
    body = dict(type=id_type, compound=compound)
    if bool(search_components):
        body["searchComponents"] = True
    return _call(
        f"{_UNICHEM_ROOT}/connectivity",
        "unichem",
        method="POST",
        json_data=body,
    )


# -----------------------------------------------------------------------------
# UniProt — protein knowledgebase
# -----------------------------------------------------------------------------

def uniprot_search(
    query: str, size: int = 10, organism: Optional[str] = None) -> Dict[str, Any]:
    """Run a UniProtKB query such as ``gene:TP53 AND reviewed:true``.

    ``organism`` (taxon id like ``9606``) is AND-ed in; ``size`` is
    capped at 500 hits.
    """
    text = query
    if bool(organism):
        text = f"({text}) AND organism_id:{organism}"
    return _call(
        f"{_UNIPROT_ROOT}/uniprotkb/search",
        "uniprot",
        params=dict(
            query=text, size=min(size, 500), format="json"
        ),
    )


def uniprot_get_entry(
    accession: str) -> Dict[str, Any]:
    """One UniProtKB record by accession, e.g. ``P04637``."""
    return _call(
        f"{_UNIPROT_ROOT}/uniprotkb/{accession}",
        "uniprot",
        params=dict(format="json"),
    )


def uniprot_search_by_gene(
    gene_symbol: str, organism: str = "9606") -> Dict[str, Any]:
    """Reviewed entries for a gene symbol (human by default)."""
    return uniprot_search(
        f"gene:{gene_symbol} AND organism_id:{organism}"
        " AND reviewed:true",
        size=5,
    )


def uniprot_map_ids(
    ids: List[str], from_db: str = "Ensembl", to_db: str = "UniProtKB") -> Dict[str, Any]:
    """Submit an id-mapping job to UniProt's mapping service."""
    return _call(
        f"{_UNIPROT_ROOT}/idmapping/run",
        "uniprot",
        method="POST",
        params=dict(ids=",".join(ids), **{"from": from_db, "to": to_db}),
    )


def uniprot_get_sequences(
    accessions: List[str]) -> Dict[str, Any]:
    """FASTA sequences for a batch of accessions."""
    return _call(
        f"{_UNIPROT_ROOT}/uniprotkb/accessions",
        "uniprot",
        params=dict(accessions=",".join(accessions), format="fasta"),
    )


# -----------------------------------------------------------------------------
# WoRMS — World Register of Marine Species
# -----------------------------------------------------------------------------

def worms_search_species(scientificname: str = "", commonname: str = "", max_results: int = 10) -> Dict[str, Any]:
    """Find marine taxa by scientific or vernacular name."""
    base = f"{_WORMS_ROOT}/AphiaRecords"
    query: Dict[str, Any] = {"offset": 1}
    endpoint = f"{base}?marine_only=true&offset=1"
    if bool(scientificname):
        endpoint = f"{base}ByName/{scientificname}"
        query = {"marine_only": True, "offset": 1}
    if bool(commonname) and not scientificname:
        endpoint = f"{base}ByVernacular/{commonname}"
    return _call(endpoint, "worms", params=query)


def worms_get_record(
    aphia_id: int) -> Dict[str, Any]:
    """Taxon record for an AphiaID."""
    return _call(
        f"{_WORMS_ROOT}/AphiaRecordByAphiaID/{aphia_id}", "worms"
    )


def worms_get_synonyms(
    aphia_id: int) -> Dict[str, Any]:
    """Synonyms attached to an AphiaID."""
    return _call(
        f"{_WORMS_ROOT}/AphiaSynonymsByAphiaID/{aphia_id}", "worms"
    )


def worms_get_vernacular(
    aphia_id: int) -> Dict[str, Any]:
    """Common names attached to an AphiaID."""
    return _call(
        f"{_WORMS_ROOT}/AphiaVernacularCodesByAphiaID/{aphia_id}", "worms"
    )


# -----------------------------------------------------------------------------
# Operation registry — the dispatcher's routing table
# -----------------------------------------------------------------------------

def _catalog(
    description: str, category: str, **operations) -> Dict[str, Any]:
    """Bundle a database description with its operation table."""
    return {
        "functions": operations,
        "description": description,
        "category": category,
    }


DATABASE_OPERATIONS = {
    "alphafold": _catalog(
        "Predicted protein structures (AlphaFold DB)", "Protein",
        get_prediction=alphafold_get_prediction,
    ),
    "cbioportal": _catalog(
        "Cancer genomics studies, molecular profiles, clinical data",
        "Clinical",
        get_studies=cbioportal_get_studies,
        get_molecular_profiles=cbioportal_get_molecular_profiles,
        get_clinical_data=cbioportal_get_clinical_data,
    ),
    "chembl": _catalog(
        "Bioactive molecules, targets, and assay readouts", "Chemical",
        get_molecule=chembl_get_molecule,
        search_molecules=chembl_search_molecules,
        get_target=chembl_get_target,
        get_activities_for_target=chembl_get_activities_for_target,
        get_approved_drugs=chembl_get_approved_drugs,
    ),
    "clinicaltrials": _catalog(
        "Registered clinical trials and study metadata", "Clinical",
        search=clinicaltrials_search,
    ),
    "clinvar": _catalog(
        "Clinically interpreted variants and pathogenicity calls",
        "Clinical",
        search_variants=clinvar_search_variants,
        search_by_gene=clinvar_search_by_gene,
        search_by_condition=clinvar_search_by_condition,
        ncbi_search=clinvar_ncbi_search,
        ncbi_fetch=clinvar_ncbi_fetch,
    ),
    "dailymed": _catalog(
        "Structured product labels and NDC codes", "Clinical",
        search_drugnames=dailymed_search_drugnames,
        get_spl=dailymed_get_spl,
        search_spls=dailymed_search_spls,
        get_ndcs=dailymed_get_ndcs,
    ),
    "dbsnp": _catalog(
        "dbSNP variant records", "Genomic",
        search=dbsnp_search,
    ),
    "disease_ontology": _catalog(
        "Standardized disease vocabulary terms", "Annotation",
        search=disease_ontology_search,
        get_term=disease_ontology_get_term,
    ),
    "emdb": _catalog(
        "Cryo-EM density maps and metadata", "Protein",
        search=emdb_search,
        get_entry=emdb_get_entry,
    ),
    "encode": _catalog(
        "ENCODE functional-genomics experiments and files", "Genomic",
        search=encode_search,
        get_experiment=encode_get_experiment,
    ),
    "enrichr": _catalog(
        "Gene-set enrichment scoring across curated libraries",
        "Analysis",
        get_libraries=enrichr_get_libraries,
        enrich=enrichr_enrich_gene_list,
    ),
    "ensembl": _catalog(
        "Gene lookup, sequence retrieval, and variant effect calls",
        "Genomic",
        lookup_id=ensembl_lookup_id,
        lookup_symbol=ensembl_lookup_symbol,
        get_sequence=ensembl_get_sequence,
        get_homology=ensembl_get_homology,
        vep_hgvs=ensembl_vep_hgvs,
        vep_region=ensembl_vep_region,
        get_phenotype=ensembl_get_phenotype_gene,
        get_xrefs=ensembl_get_xrefs,
    ),
    "fda": _catalog(
        "openFDA adverse events, labeling, and enforcement records",
        "Clinical",
        drug_events=fda_drug_events,
        drug_labels=fda_drug_labels,
        search=fda_search,
    ),
    "geo": _catalog(
        "Gene Expression Omnibus datasets and series", "Expression",
        search=geo_search,
        get_summaries=geo_get_summaries,
    ),
    "gnomad": _catalog(
        "Population-level allele frequencies and coverage", "Genomic",
        search_variant=gnomad_search_variant,
        get_gene_coverage=gnomad_get_gene_coverage,
    ),
    "gtopdb": _catalog(
        "Pharmacological targets, ligands, and interactions", "Chemical",
        search_targets=gtopdb_search_targets,
        get_target=gtopdb_get_target,
        search_ligands=gtopdb_search_ligands,
        get_ligand=gtopdb_get_ligand,
        get_interactions=gtopdb_get_interactions,
    ),
    "gwas_catalog": _catalog(
        "Genome-wide association hits for genes and traits", "Genomic",
        search=gwas_catalog_search,
        get_by_gene=gwas_catalog_get_by_gene,
        get_by_trait=gwas_catalog_get_by_trait,
    ),
    "hgnc": _catalog(
        "Approved human gene nomenclature and identifier lookup",
        "Annotation",
        fetch_by_symbol=hgnc_fetch_by_symbol,
        fetch_by_id=hgnc_fetch_by_id,
        search=hgnc_search,
    ),
    "hpa": _catalog(
        "Tissue-level protein expression from Human Protein Atlas",
        "Protein",
        get_gene=hpa_get_gene,
        get_tissue_expression=hpa_get_tissue_expression,
    ),
    "interpro": _catalog(
        "Protein families, domains, and functional sites", "Protein",
        search_entry=interpro_search_entry,
        get_entry=interpro_get_entry,
        search_protein=interpro_search_protein,
    ),
    "jaspar": _catalog(
        "TF binding motifs and flexible models", "Annotation",
        search_matrices=jaspar_search_matrices,
        get_matrix=jaspar_get_matrix,
        get_tffms=jaspar_get_tffms,
    ),
    "kegg": _catalog(
        "Pathway maps, genes, compounds, and conversions", "Pathway",
        list=kegg_list,
        find=kegg_find,
        get=kegg_get,
        link=kegg_link,
        conv=kegg_conv,
    ),
    "monarch": _catalog(
        "Gene–disease–phenotype knowledge graph", "Annotation",
        search=monarch_search,
        get_entity=monarch_get_entity,
        get_associations=monarch_get_associations,
    ),
    "mpd": _catalog(
        "Mouse strain phenotypes and measured traits", "Other",
        list_projects=mpd_list_projects,
        get_strain_info=mpd_get_strain_info,
        get_gene_info=mpd_get_gene_info,
        get_measures_by_ontology=mpd_get_measures_by_ontology,
    ),
    "ncbi_gene": _catalog(
        "NCBI Gene records and gene-level metadata", "Genomic",
        search=ncbi_gene_search,
        fetch=ncbi_gene_fetch,
    ),
    "opentarget": _catalog(
        "Evidence-weighted target–disease associations", "Clinical",
        search_targets=opentargets_search_targets,
        get_associations=opentargets_get_associations,
    ),
    "paleobiology": _catalog(
        "Fossil occurrences and taxonomic records", "Other",
        search_occurrences=paleobiology_search_occurrences,
        search_taxa=paleobiology_search_taxa,
        get_single_occurrence=paleobiology_get_single_occurrence,
    ),
    "pdb": _catalog(
        "Experimentally determined macromolecular structures", "Protein",
        search=pdb_search,
        get_entry=pdb_get_entry,
    ),
    "pride": _catalog(
        "Proteomics projects and archived files", "Protein",
        search_projects=pride_search_projects,
        get_project=pride_get_project,
        search_files=pride_search_files,
    ),
    "pubchem": _catalog(
        "Compound records, computed properties, and synonyms",
        "Chemical",
        get_compound=pubchem_get_compound,
        search_by_name=pubchem_search_by_name,
        get_properties=pubchem_get_properties,
        get_synonyms=pubchem_get_synonyms,
        get_description=pubchem_get_description,
    ),
    "pubmed": _catalog(
        "Biomedical paper search and abstract retrieval", "Literature",
        search=pubmed_search,
        fetch_details=pubmed_fetch_details,
        get_summaries=pubmed_get_summaries,
    ),
    "quickgo": _catalog(
        "GO term lookup and gene-product annotations", "Annotation",
        search_terms=quickgo_search_terms,
        get_term=quickgo_get_term,
        get_ancestors=quickgo_get_ancestors,
        search_annotations=quickgo_search_annotations,
    ),
    "reactome": _catalog(
        "Pathway enrichment and species-level pathway browsing",
        "Pathway",
        analyze=reactome_analyze,
        get_pathways_top=reactome_get_pathways_top,
        get_species=reactome_get_species,
    ),
    "regulomedb": _catalog(
        "Regulatory annotations for genomic regions/variants",
        "Annotation",
        search_region=regulomedb_search_region,
    ),
    "remap": _catalog(
        "Catalogued transcription-factor binding peaks", "Annotation",
        get_peaks=remap_get_peaks,
        list_tfs=remap_list_tfs,
        list_biotypes=remap_list_biotypes,
    ),
    "stringdb": _catalog(
        "Protein association networks and functional enrichment",
        "Pathway",
        get_interactions=string_get_interactions,
        get_partners=string_get_partners,
        get_functional_enrichment=string_get_functional_enrichment,
    ),
    "synapse": _catalog(
        "Biomedical datasets hosted on Synapse", "Genomic",
        search=synapse_search,
    ),
    "ucsc": _catalog(
        "Reference genomes, chromosome data, and sequence slices",
        "Genomic",
        list_genomes=ucsc_list_genomes,
        list_chromosomes=ucsc_list_chromosomes,
        list_tracks=ucsc_list_tracks,
        get_sequence=ucsc_get_sequence,
    ),
    "unichem": _catalog(
        "Chemical identifier cross-references", "Chemical",
        get_sources=unichem_get_sources,
        search_compound=unichem_search_compound,
        connectivity_search=unichem_connectivity_search,
    ),
    "uniprot": _catalog(
        "Protein records, annotations, and identifier mapping",
        "Protein",
        search=uniprot_search,
        get_entry=uniprot_get_entry,
        search_by_gene=uniprot_search_by_gene,
        map_ids=uniprot_map_ids,
        get_sequences=uniprot_get_sequences,
    ),
    "worms": _catalog(
        "Marine species taxonomy and synonyms", "Other",
        search_species=worms_search_species,
        get_record=worms_get_record,
        get_synonyms=worms_get_synonyms,
        get_vernacular=worms_get_vernacular,
    ),
}


def get_available_databases() -> List[Dict[str, Any]]:  # registry view
    """Every registered database with its description and op names."""
    return [
        {
            "database": key,
            "description": spec["description"],
            "category": spec["category"],
            "operations": list(spec["functions"]),
        }
        for key, spec in sorted(DATABASE_OPERATIONS.items())
    ]


def execute_database_operation(
    database: str, operation: str, **kwargs) -> Dict[str, Any]:
    """Route ``operation`` to the callable registered for ``database``.

    Successful results gain an ``evidence`` block (source, operation,
    scalar query params, timestamp, cache flag). Unknown databases or
    operations, and any raised error, come back as failure envelopes
    carrying a ``code``.
    """
    spec = DATABASE_OPERATIONS.get(database)
    if spec is None:
        choices = ", ".join(sorted(DATABASE_OPERATIONS))
        return dict(
            success=False,
            error=(f"'{database}' is not a registered database "
                   f"(available: {choices})"),
            code="unknown_database",
        )

    handler = spec["functions"].get(operation)
    if handler is None:
        choices = ", ".join(sorted(spec["functions"]))
        return dict(
            success=False,
            error=(f"database '{database}' has no operation "
                   f"'{operation}' (available: {choices})"),
            code="unknown_operation",
        )

    try:
        outcome = handler(**kwargs)
        if isinstance(outcome, dict) and outcome.get("success"):
            outcome["evidence"] = dict(
                source=database,
                operation=operation,
                query_params={
                    key: value
                    for key, value in kwargs.items()
                    if isinstance(value, (str, int, float, bool))
                },
                timestamp=_time.time(),
                cached=outcome.get("from_cache", False),
            )
        return outcome
    except Exception as exc:
        return dict(
            success=False,
            error=f"{database}.{operation} raised: {exc}",
            code="execution_error",
        )
