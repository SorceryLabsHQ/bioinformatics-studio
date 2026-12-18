# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Record → graph extraction — the deterministic half of the
fetch→understand loop.

bio_fetch returns raw provider JSON/text; extractors here parse the
known shapes into the graph extraction dict

    {"nodes": [{"id", "label", "node_type", "source", "properties"}],
     "edges": [{"source", "target", "relation",
                "confidence": "extracted", "evidence": [...]}]}

— every emitted edge is `extracted` *because a parser saw it in the
record*, never `inferred`. The catalog's `graph.ingest` op validates
and merges; `bio_fetch call(ingest=true)` runs the whole loop.

Unknown providers fall back to a single record node — ingest never
crashes on an unmapped shape.
"""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)

# provider -> DataSource value — aliases only; any provider name that
# IS a DataSource value resolves directly (graph.DataSource covers
# every catalog/schema/*.json provider)
_SOURCE = {
    "stringdb": "string", "doid": "disease_ontology",
    "go": "gene_ontology", "pdb_files": "pdb", "rcsb": "pdb",
}


def _src(provider: str) -> str:
    if provider in _SOURCE:
        return _SOURCE[provider]
    from .graph import DataSource
    try:
        return DataSource(provider).value
    except ValueError:
        return "custom"


def _node(nid: str, label: str, ntype: str, provider: str,
          **props) -> dict[str, Any]:
    return {"id": nid, "label": str(label), "node_type": ntype,
            "source": _src(provider), "properties": props}


def _edge(src: str, tgt: str, rel: str, ev: str) -> dict[str, Any]:
    return {"source": src, "target": tgt, "relation": rel,
            "confidence": "extracted", "evidence": [ev]}


def _out() -> dict[str, Any]:
    return {"nodes": [], "edges": []}


# -- per-provider extractors --------------------------------------------------


def _uniprot(data: Any) -> dict[str, Any]:
    """UniProtKB entry JSON -> protein + gene + organism + pathway +
    GO-term nodes, ENCODES/PARTICIPATES_IN/XREF edges."""
    out = _out()
    entries = data.get("results") or [data]
    for e in entries:
        if not isinstance(e, dict) or not e.get("primaryAccession"):
            continue
        acc = e["primaryAccession"]
        pid = f"uniprot:{acc}"
        ev = f"uniprot:{acc}"
        name = (((e.get("proteinDescription") or {})
                 .get("recommendedName") or {})
                .get("fullName") or {}).get("value", acc)
        out["nodes"].append(_node(
            pid, name, "protein", "uniprot", accession=acc))
        org = e.get("organism") or {}
        if org.get("taxonId"):
            oid = f"organism:{org['taxonId']}"
            out["nodes"].append(_node(
                oid, org.get("scientificName", oid), "organism",
                "uniprot", taxon_id=org["taxonId"]))
            out["edges"].append(_edge(pid, oid, "related_to", ev))
        for g in e.get("genes") or []:
            gname = (g.get("geneName") or {}).get("value")
            if gname:
                gid = f"gene:{gname}"
                out["nodes"].append(
                    _node(gid, gname, "gene", "uniprot"))
                out["edges"].append(
                    _edge(gid, pid, "encodes", ev))
        for c in e.get("comments") or []:
            if c.get("commentType") == "PATHWAY":
                for p in c.get("pathways") or []:
                    pname = (p.get("name") or {}).get("value")
                    if pname:
                        pwid = f"pathway:{pname}"
                        out["nodes"].append(_node(
                            pwid, pname, "pathway", "uniprot"))
                        out["edges"].append(_edge(
                            pid, pwid, "participates_in", ev))
        for xr in e.get("uniProtKBCrossReferences") or []:
            if xr.get("database") == "GO" and xr.get("id"):
                goid = f"go:{xr['id']}"
                term = next((p.get("value") for p in
                             xr.get("properties") or []
                             if p.get("key") == "GoTerm"), xr["id"])
                out["nodes"].append(
                    _node(goid, term, "go_term", "uniprot"))
                out["edges"].append(_edge(pid, goid, "xref", ev))
    return out


def _kegg(data: Any) -> dict[str, Any]:
    """KEGG REST records are flat text — parse ENTRY/DEFINITION and
    tab-separated `path:hsa...\\tname` rows."""
    out = _out()
    if not isinstance(data, str):
        return out
    current_id = None
    for line in data.splitlines():
        parts = line.split("\t")
        if len(parts) >= 2 and parts[0].strip().startswith(("path:", "hsa")):
            kid, label = parts[0].strip(), parts[1].strip()
            nid = f"kegg:{kid.removeprefix('path:')}"
            out["nodes"].append(_node(nid, label, "pathway", "kegg",
                                      kegg_id=kid))
            continue
        key = line[:12].strip()
        val = line[12:].strip()
        if key == "ENTRY" and val:
            current_id = f"kegg:{val.split()[0]}"
        elif key == "DEFINITION" and current_id and val:
            out["nodes"].append(_node(
                current_id, val, "pathway", "kegg"))
    return out


def _string(data: Any) -> dict[str, Any]:
    """STRING network JSON -> protein nodes + interacts_with edges
    carrying the confidence score as edge weight."""
    out = _out()
    rows = data if isinstance(data, list) else [data]
    for r in rows:
        if not isinstance(r, dict):
            continue
        a, b = r.get("preferredName_A"), r.get("preferredName_B")
        if not (a and b):
            continue
        aid, bid = f"protein:{a}", f"protein:{b}"
        out["nodes"].append(_node(aid, a, "protein", "string"))
        out["nodes"].append(_node(bid, b, "protein", "string"))
        e = _edge(aid, bid, "interacts_with",
                  f"string:{a}-{b}")
        e["weight"] = float(r.get("score") or 0)
        out["edges"].append(e)
    return out


def _reactome(data: Any) -> dict[str, Any]:
    """Reactome entries -> pathway nodes (+ PART_OF when the record
    nests children)."""
    out = _out()

    def walk(item: dict, parent: str | None) -> None:
        rid = item.get("stId") or item.get("dbId")
        if not rid:
            return
        nid = f"reactome:{rid}"
        label = item.get("displayName") or item.get("name") or rid
        out["nodes"].append(_node(nid, label, "pathway", "reactome",
                                  stId=str(rid)))
        if parent:
            out["edges"].append(
                _edge(parent, nid, "has_part", f"reactome:{rid}"))
        for child in item.get("children") or []:
            if isinstance(child, dict):
                walk(child, nid)

    for item in (data.get("results") if isinstance(data, dict)
                 else data if isinstance(data, list) else [data]):
        if isinstance(item, dict):
            walk(item, None)
    return out


def _ensembl(data: Any) -> dict[str, Any]:
    """Ensembl lookup -> gene node + transcript children (TRANSCRIBES)."""
    out = _out()
    if not isinstance(data, dict) or not data.get("id"):
        return out
    gid = f"ensembl:{data['id']}"
    label = data.get("display_name") or data["id"]
    out["nodes"].append(_node(gid, label, "gene", "ensembl",
                              ensembl_id=data["id"],
                              biotype=data.get("biotype")))
    for t in data.get("Transcript") or data.get("transcript") or []:
        if isinstance(t, dict) and t.get("id"):
            tid = f"ensembl:{t['id']}"
            out["nodes"].append(
                _node(tid, t.get("display_name") or t["id"],
                      "other", "ensembl"))
            out["edges"].append(
                _edge(gid, tid, "transcribes", f"ensembl:{data['id']}"))
    return out


def _pubmed(data: Any) -> dict[str, Any]:
    """PubMed E-utilities JSON -> paper nodes. esearch yields a bare
    idlist; esummary rows carry title/journal/date/doi. No gene edges —
    esummary doesn't name genes, and inventing them would break the
    extracted-only rule."""
    out = _out()

    def paper(uid: str, row: dict | None = None) -> None:
        row = row or {}
        props: dict[str, Any] = {"pmid": uid}
        for dst, key in (("journal", "fulljournalname"),
                         ("pubdate", "pubdate")):
            if row.get(key):
                props[dst] = row[key]
        doi = row.get("elocationid") or ""
        if str(doi).startswith("doi:"):
            props["doi"] = doi[4:].strip()
        authors = [a.get("name") for a in row.get("authors") or []
                   if isinstance(a, dict) and a.get("name")]
        if authors:
            props["authors"] = authors[:3]
        out["nodes"].append(_node(
            f"pubmed:{uid}", row.get("title") or f"PMID {uid}",
            "paper", "pubmed", **props))

    res = data.get("result") if isinstance(data, dict) else None
    if isinstance(res, dict) and res.get("uids"):
        rows = {u: res.get(u) for u in res["uids"]}
        for uid, row in rows.items():
            paper(str(uid), row if isinstance(row, dict) else None)
        return out
    esr = data.get("esearchresult") if isinstance(data, dict) else None
    if isinstance(esr, dict):
        for uid in esr.get("idlist") or []:
            paper(str(uid))
        return out
    # single-record shapes: a summary row alone, or {uid: {...}}
    if isinstance(data, dict):
        if data.get("uid"):
            paper(str(data["uid"]), data)
        else:
            for k, v in data.items():
                if isinstance(v, dict) and v.get("uid"):
                    paper(str(v["uid"]), v)
    return out


def _clinvar(data: Any) -> dict[str, Any]:
    """ClinVar esummary -> variant nodes + gene/disease associations.
    germline_classification is the current field; clinical_significance
    is the legacy one — read whichever the record carries."""
    out = _out()
    res = data.get("result") if isinstance(data, dict) else data
    if not isinstance(res, dict):
        return out
    rows = [res[u] for u in res.get("uids") or []
            if isinstance(res.get(u), dict)]
    if not rows and res.get("uid"):
        rows = [res]
    if not rows:  # bare {uid: row} without a uids list
        rows = [v for v in res.values()
                if isinstance(v, dict) and v.get("uid")]
    for r in rows:
        uid = str(r.get("uid") or "")
        acc = r.get("accession_version") or r.get("accession") or uid
        if not acc:
            continue
        vid = f"clinvar:{acc}"
        ev = f"clinvar:{uid or acc}"
        sig = (r.get("germline_classification")
               or r.get("clinical_significance") or {})
        props: dict[str, Any] = {"accession": acc}
        if sig.get("description"):
            props["clinical_significance"] = sig["description"]
        if sig.get("review_status"):
            props["review_status"] = sig["review_status"]
        out["nodes"].append(_node(
            vid, r.get("title") or acc, "variant", "clinvar", **props))
        genes = {g.get("symbol") for g in r.get("genes") or []
                 if isinstance(g, dict)}
        for vs in r.get("variation_set") or []:
            if isinstance(vs, dict) and vs.get("gene_symbol"):
                genes.add(vs["gene_symbol"])
        for sym in sorted(g for g in genes if g):
            gid = f"gene:{sym}"
            out["nodes"].append(_node(gid, sym, "gene", "clinvar"))
            out["edges"].append(_edge(vid, gid, "associated_with", ev))
        for ts in sig.get("trait_set") or []:
            tname = ts.get("trait_name") if isinstance(ts, dict) else None
            if tname:
                did = f"disease:{tname}"
                out["nodes"].append(
                    _node(did, tname, "disease", "clinvar"))
                out["edges"].append(
                    _edge(vid, did, "associated_with", ev))
    return out


def _cbioportal(data: Any) -> dict[str, Any]:
    """cBioPortal mutation rows -> variant→gene edges. Rows carry one
    sample each, so identical protein changes collapse to one variant
    node with an occurrence count — cohort frequency without per-sample
    node explosion."""
    out = _out()
    rows = data if isinstance(data, list) else (
        data.get("data") if isinstance(data, dict)
        and isinstance(data.get("data"), list) else [])
    counts: dict[str, dict[str, Any]] = {}
    for r in rows:
        if not isinstance(r, dict) or not r.get("proteinChange"):
            continue
        sym = ((r.get("gene") or {}).get("hugoGeneSymbol")
               or r.get("hugoGeneSymbol") or "")
        pc = str(r["proteinChange"])
        key = f"{sym}:{pc}"
        c = counts.setdefault(key, {
            "symbol": sym, "pc": pc, "n": 0,
            "type": r.get("mutationType") or "",
            "study": r.get("studyId") or ""})
        c["n"] += 1
    for key, c in counts.items():
        vid = f"variant:{key}"
        ev = f"cbioportal:{c['study'] or 'mutations'}"
        out["nodes"].append(_node(
            vid, f"{c['symbol']} {c['pc']}".strip(), "variant",
            "cbioportal", protein_change=c["pc"],
            mutation_type=c["type"], occurrences=c["n"],
            study_id=c["study"]))
        if c["symbol"]:
            gid = f"gene:{c['symbol']}"
            out["nodes"].append(
                _node(gid, c["symbol"], "gene", "cbioportal"))
            out["edges"].append(
                _edge(vid, gid, "associated_with", ev))
    return out


def _gnomad(data: Any) -> dict[str, Any]:
    """gnomAD GraphQL response -> gene/variant nodes. The query shape
    is caller-defined, so only the common fields are read: data.gene,
    data.variant, and any `variants` lists beneath them."""
    out = _out()
    d = data.get("data") if isinstance(data, dict) else None
    if not isinstance(d, dict):
        return out
    gene_ids: list[str] = []
    g = d.get("gene")
    if not isinstance(g, dict) and isinstance(d.get("transcript"), dict):
        g = d["transcript"].get("gene")
    if isinstance(g, dict):
        sym = g.get("symbol") or g.get("gene_id")
        if sym:
            gid = f"gene:{sym}"
            gene_ids.append(gid)
            out["nodes"].append(_node(
                gid, sym, "gene", "gnomad",
                gene_id=g.get("gene_id")))
        vlist = g.get("variants")
    else:
        vlist = None

    def variant(v: dict) -> None:
        vid = v.get("variant_id") or v.get("variantId")
        if not vid:
            return
        props: dict[str, Any] = {"variant_id": str(vid)}
        for key in ("rsid", "consequence"):
            if v.get(key):
                props[key] = v[key]
        out["nodes"].append(_node(
            f"gnomad:{vid}", str(v.get("rsid") or vid), "variant",
            "gnomad", **props))
        for gid in gene_ids:
            out["edges"].append(_edge(
                f"gnomad:{vid}", gid, "associated_with",
                f"gnomad:{vid}"))

    if isinstance(d.get("variant"), dict):
        variant(d["variant"])
    lists = [l for l in (vlist, d.get("variants"))
             if isinstance(l, list)]
    for lst in lists:
        for v in lst:
            if isinstance(v, dict):
                variant(v)
    return out


def _pubchem(data: Any) -> dict[str, Any]:
    """PUG-REST compound JSON -> compound node. Properties come off the
    `props` list ({urn:{label}, value:{sval|ival|fval}}); InChIKey also
    lands as an xref node so compounds unify across providers."""
    out = _out()
    rows = []
    if isinstance(data, dict):
        rows = data.get("PC_Compounds") or data.get("compounds") or []
        if not rows and (data.get("id") or data.get("cid")):
            rows = [data]
    for c in rows:
        if not isinstance(c, dict):
            continue
        cid = (((c.get("id") or {}).get("id") or {}).get("cid")
               or c.get("cid"))
        if cid is None:
            continue
        nid = f"pubchem:{cid}"
        props: dict[str, Any] = {"cid": cid}
        label, inchikey = None, None
        for p in c.get("props") or []:
            if not isinstance(p, dict):
                continue
            urn = (p.get("urn") or {}).get("label")
            val = p.get("value") or {}
            v = val.get("sval", val.get("ival", val.get("fval")))
            if v is None:
                continue
            if urn == "IUPAC Name":
                label = str(v)
            elif urn == "Molecular Formula":
                props["formula"] = str(v)
            elif urn == "Molecular Weight":
                props["molecular_weight"] = v
            elif urn == "InChIKey":
                inchikey = str(v)
                props["inchikey"] = inchikey
            elif urn in ("SMILES", "Canonical SMILES",
                         "Connectivity SMILES"):
                props.setdefault("smiles", str(v))
            elif urn == "Isomeric SMILES":
                props["isomeric_smiles"] = str(v)
        out["nodes"].append(_node(nid, label or f"CID {cid}",
                                  "compound", "pubchem", **props))
        if inchikey:
            xid = f"inchikey:{inchikey}"
            out["nodes"].append(_node(xid, inchikey, "other", "pubchem"))
            out["edges"].append(_edge(nid, xid, "xref", nid))
    return out


def _chembl(data: Any) -> dict[str, Any]:
    """ChEMBL molecule -> drug/compound node (max_phase makes it a
    drug) + xref edges to PubChem."""
    out = _out()
    if not isinstance(data, dict):
        return out
    rows = data.get("molecules") or [data]
    for m in rows:
        if not isinstance(m, dict):
            continue
        cid = m.get("molecule_chembl_id")
        if not cid:
            continue
        nid = f"chembl:{cid}"
        st = m.get("molecule_structures") or {}
        props: dict[str, Any] = {"chembl_id": cid}
        if m.get("molecule_type"):
            props["molecule_type"] = m["molecule_type"]
        if m.get("max_phase") is not None:
            props["max_phase"] = m["max_phase"]
        if st.get("canonical_smiles"):
            props["smiles"] = st["canonical_smiles"]
        if st.get("standard_inchi_key"):
            props["inchikey"] = st["standard_inchi_key"]
        ntype = "drug" if m.get("max_phase") else "compound"
        out["nodes"].append(_node(
            nid, m.get("pref_name") or cid, ntype, "chembl", **props))
        if props.get("inchikey"):
            # same InChIKey node pubchem emits — unifies the chemical
            xid = f"inchikey:{props['inchikey']}"
            out["nodes"].append(_node(xid, props["inchikey"], "other",
                                      "chembl"))
            out["edges"].append(_edge(nid, xid, "xref", nid))
        for xr in m.get("cross_references") or []:
            if (isinstance(xr, dict) and xr.get("xref_name") == "PubChem"
                    and xr.get("xref_id")):
                pid = f"pubchem:{xr['xref_id']}"
                out["nodes"].append(_node(pid, f"PubChem {xr['xref_id']}",
                                          "compound", "chembl"))
                out["edges"].append(_edge(nid, pid, "xref", nid))
    return out


def _pdb(data: Any) -> dict[str, Any]:
    """RCSB core entry/polymer_entity -> structure node; polymer
    entities link to the uniprot protein and source organism."""
    out = _out()
    if not isinstance(data, dict):
        return out
    cont = data.get("rcsb_polymer_entity_container_identifiers") or {}
    # entry_id first — a polymer entity's rcsb_id is "1TUP_1", which
    # would mint a different node than the entry endpoint's pdb:1TUP
    eid = (cont.get("entry_id")
           or (data.get("rcsb_entry_container_identifiers") or {})
           .get("entry_id")
           or data.get("entry_id") or data.get("rcsb_id"))
    if not eid:
        return out
    sid = f"pdb:{eid}"
    props: dict[str, Any] = {"pdb_id": eid}
    exptl = data.get("exptl") or []
    if exptl and isinstance(exptl[0], dict) and exptl[0].get("method"):
        props["method"] = exptl[0]["method"]
    res = (data.get("rcsb_entry_info") or {}).get("resolution_combined")
    if res:
        props["resolution"] = res[0] if isinstance(res, list) else res
    title = (data.get("struct") or {}).get("title")
    out["nodes"].append(_node(sid, title or eid, "structure", "pdb",
                              **props))
    for acc in cont.get("uniprot_ids") or []:
        pid = f"uniprot:{acc}"
        out["nodes"].append(_node(pid, acc, "protein", "pdb"))
        out["edges"].append(_edge(sid, pid, "related_to", sid))
    for org in data.get("rcsb_entity_source_organism") or []:
        tax = org.get("ncbi_taxonomy_id") or org.get("taxonomy_id") \
            if isinstance(org, dict) else None
        if tax:
            oid = f"organism:{tax}"
            out["nodes"].append(_node(
                oid, org.get("ncbi_scientific_name")
                or org.get("scientific_name") or oid, "organism",
                "pdb", taxon_id=tax))
            out["edges"].append(_edge(sid, oid, "related_to", sid))
    return out


def _alphafold(data: Any) -> dict[str, Any]:
    """AlphaFold /prediction/{acc} -> predicted-structure node linked
    to the uniprot protein."""
    out = _out()
    rows = data if isinstance(data, list) else [data]
    for p in rows:
        if not isinstance(p, dict):
            continue
        eid = p.get("entryId")
        acc = p.get("uniprotAccession") or p.get("uniprot_id")
        if not (eid or acc):
            continue
        sid = f"alphafold:{eid or acc}"
        props: dict[str, Any] = {}
        for k in ("gene", "latestVersion", "cifUrl", "paeDocUrl"):
            if p.get(k):
                props[k.lower()] = p[k]
        org = p.get("organism") or {}
        if org.get("scientificName"):
            props["organism"] = org["scientificName"]
        out["nodes"].append(_node(sid, f"AlphaFold {eid or acc}",
                                  "structure", "alphafold", **props))
        if acc:
            pid = f"uniprot:{acc}"
            out["nodes"].append(_node(pid, acc, "protein", "alphafold"))
            out["edges"].append(_edge(sid, pid, "related_to", sid))
    return out


def _eutils_rows(data: Any) -> list[dict[str, Any]]:
    """Shared esummary/esearch shape: {result:{uids:[...], uid:{...}}}
    or a bare row dict."""
    res = data.get("result") if isinstance(data, dict) else data
    if not isinstance(res, dict):
        return []
    rows = [res[u] for u in res.get("uids") or []
            if isinstance(res.get(u), dict)]
    if not rows and res.get("uid"):
        rows = [res]
    if not rows:
        rows = [v for v in res.values()
                if isinstance(v, dict) and v.get("uid")]
    return rows


def _dbsnp(data: Any) -> dict[str, Any]:
    """dbSNP eutils esummary -> variant nodes + gene links."""
    out = _out()
    for r in _eutils_rows(data):
        uid = str(r.get("uid") or "")
        rs = str(r.get("snp_id") or r.get("rs") or uid)
        rs = rs if rs.startswith("rs") else f"rs{rs}"
        if not rs.strip("rs"):
            continue
        vid = f"dbsnp:{rs}"
        props: dict[str, Any] = {"rs": rs}
        for k in ("chr", "fxn_class", "global_maf"):
            if r.get(k) is not None:
                props[k] = r[k]
        out["nodes"].append(_node(
            vid, r.get("docsum_title") or rs, "variant", "dbsnp",
            **props))
        for g in r.get("genes") or []:
            sym = g.get("name") if isinstance(g, dict) else None
            if sym:
                gid = f"gene:{sym}"
                out["nodes"].append(_node(gid, sym, "gene", "dbsnp"))
                out["edges"].append(
                    _edge(vid, gid, "associated_with", vid))
    return out


def _geo(data: Any) -> dict[str, Any]:
    """GEO eutils esummary (db=gds) -> study nodes."""
    out = _out()
    for r in _eutils_rows(data):
        acc = r.get("accession") or r.get("gds") or r.get("uid")
        if not acc:
            continue
        sid = f"geo:{acc}"
        props: dict[str, Any] = {"accession": acc}
        for k in ("gdstype", "taxon", "n_samples", "pubdate"):
            if r.get(k) is not None:
                props[k] = r[k]
        out["nodes"].append(_node(
            sid, r.get("title") or str(acc), "study", "geo", **props))
    return out


def _gwas_catalog(data: Any) -> dict[str, Any]:
    """GWAS Catalog v2 associations -> variant → trait/gene edges.
    v2 rows carry snp_allele[{rs_id}], efo_traits[{efo_trait}],
    mapped_genes[str] and the study accession as evidence."""
    out = _out()
    rows = (data.get("_embedded") or {}).get("associations") or []
    for a in rows:
        if not isinstance(a, dict):
            continue
        rs = [x.get("rs_id") for x in a.get("snp_allele") or []
              if isinstance(x, dict) and x.get("rs_id")]
        if not rs:
            continue
        ev = f"gwas:{a.get('accession_id') or a.get('association_id')}"
        traits = [t.get("efo_trait") for t in a.get("efo_traits") or []
                  if isinstance(t, dict) and t.get("efo_trait")]
        genes = [g for g in a.get("mapped_genes") or [] if g]
        for r in rs:
            vid = f"dbsnp:{r}"
            props = {k: a[k] for k in ("p_value", "or_value")
                     if a.get(k) is not None}
            out["nodes"].append(_node(vid, r, "variant", "gwas_catalog",
                                      **props))
            for t in traits:
                did = f"disease:{t}"
                out["nodes"].append(_node(did, t, "disease",
                                          "gwas_catalog"))
                out["edges"].append(_edge(vid, did, "associated_with", ev))
            for g in genes:
                gid = f"gene:{g}"
                out["nodes"].append(_node(gid, g, "gene", "gwas_catalog"))
                out["edges"].append(_edge(vid, gid, "associated_with", ev))
    return out


_MONARCH_PRED = (
    ("interacts", "interacts_with"), ("causes", "causes"),
    ("treats", "treats"), ("part_of", "part_of"),
    ("subclass", "is_a"), ("has_phenotype", "associated_with"),
    ("associated", "associated_with"),
)
_MONARCH_CAT = {
    "gene": "gene", "disease": "disease", "phenotypicfeature": "phenotype",
    "sequencevariant": "variant", "genotype": "variant",
    "biologicalprocess": "go_term", "pathway": "pathway",
}


def _monarch_id(cat: str, curie: str, label: str) -> tuple[str, str]:
    """(node id, node_type) — genes unify with other providers' gene:SYM
    nodes; everything else keeps its CURIE."""
    ntype = _MONARCH_CAT.get(
        cat.rsplit(":", 1)[-1].lower().replace("_", ""), "other")
    return (f"gene:{label}" if ntype == "gene" and label else curie,
            ntype)


def _monarch(data: Any) -> dict[str, Any]:
    """Monarch v3 `items`: association rows are flat (subject,
    subject_label, subject_category, predicate, object…); search rows
    are entities (id, name, category)."""
    out = _out()
    for it in data.get("items") or []:
        if not isinstance(it, dict):
            continue
        if it.get("subject") and it.get("object"):
            sid, st = _monarch_id(str(it.get("subject_category") or ""),
                                  it["subject"],
                                  it.get("subject_label") or "")
            oid, ot = _monarch_id(str(it.get("object_category") or ""),
                                  it["object"],
                                  it.get("object_label") or "")
            out["nodes"].append(_node(sid, it.get("subject_label") or sid,
                                      st, "monarch"))
            out["nodes"].append(_node(oid, it.get("object_label") or oid,
                                      ot, "monarch"))
            pred = str(it.get("predicate") or "").lower()
            rel = next((r for k, r in _MONARCH_PRED if k in pred),
                       "associated_with")
            out["edges"].append(_edge(sid, oid, rel,
                                      f"monarch:{it.get('id') or sid}"))
        elif it.get("id"):
            nid, nt = _monarch_id(str(it.get("category") or ""),
                                  it["id"], it.get("name") or "")
            out["nodes"].append(_node(nid, it.get("name") or nid, nt,
                                      "monarch"))
    return out


def _clinicaltrials(data: Any) -> dict[str, Any]:
    """ClinicalTrials.gov v2 /studies -> study node + condition
    (disease) and intervention (drug/compound) edges."""
    out = _out()
    studies = data.get("studies") or ([data] if isinstance(data, dict)
                                      else [])
    for s in studies:
        if not isinstance(s, dict):
            continue
        ps = s.get("protocolSection") or {}
        ident = ps.get("identificationModule") or {}
        nct = ident.get("nctId") or s.get("nctId")
        if not nct:
            continue
        sid = f"clinicaltrials:{nct}"
        props: dict[str, Any] = {"nct_id": nct}
        status = (ps.get("statusModule") or {}).get("overallStatus")
        if status:
            props["status"] = status
        phases = (ps.get("designModule") or {}).get("phases")
        if phases:
            props["phases"] = phases
        out["nodes"].append(_node(
            sid, ident.get("briefTitle") or nct, "study",
            "clinicaltrials", **props))
        conds = (ps.get("conditionsModule") or {}).get("conditions") or []
        for cond in conds:
            did = f"disease:{cond}"
            out["nodes"].append(_node(did, cond, "disease",
                                      "clinicaltrials"))
            out["edges"].append(_edge(sid, did, "targets", sid))
        ivs = (ps.get("armsInterventionsModule") or {}) \
            .get("interventions") or []
        for iv in ivs:
            if not isinstance(iv, dict) or not iv.get("name"):
                continue
            itype = str(iv.get("type") or "").lower()
            iid = f"drug:{iv['name']}"
            out["nodes"].append(_node(
                iid, iv["name"], "drug" if itype == "drug" else "other",
                "clinicaltrials"))
            out["edges"].append(
                _edge(sid, iid, "has_participant", sid))
    return out


def _openfda(data: Any) -> dict[str, Any]:
    """openFDA drug endpoints -> drug node + substance (compound)
    nodes via has_part edges."""
    out = _out()
    rows = data.get("results") or []
    for r in rows:
        if not isinstance(r, dict):
            continue
        of = r.get("openfda") or {}
        names = of.get("brand_name") or of.get("generic_name") or []
        name = names[0] if names else r.get("id")
        rid = r.get("id") or name
        if not rid:
            continue
        nid = f"openfda:{rid}"
        props: dict[str, Any] = {}
        for k in ("generic_name", "brand_name", "pharm_class_epc",
                  "manufacturer_name"):
            if of.get(k):
                props[k] = of[k]
        out["nodes"].append(_node(nid, name or rid, "drug", "openfda",
                                  **props))
        for sub in of.get("substance_name") or []:
            cid = f"compound:{sub}"
            out["nodes"].append(_node(cid, sub, "compound", "openfda"))
            out["edges"].append(_edge(nid, cid, "has_part", nid))
    return out


def _dailymed(data: Any) -> dict[str, Any]:
    """DailyMed spl/drugnames -> drug nodes keyed by setid."""
    out = _out()
    rows = data.get("data") or []
    if isinstance(rows, dict):
        rows = [rows]
    for r in rows:
        if not isinstance(r, dict):
            continue
        sid = r.get("setid") or r.get("spl_set_id")
        if sid:
            out["nodes"].append(_node(
                f"dailymed:{sid}", r.get("title") or sid, "drug",
                "dailymed", setid=sid))
        elif r.get("drug_name"):   # /drugnames.json rows are name-only
            name = str(r["drug_name"]).strip().lower()
            out["nodes"].append(_node(
                f"drug:{name}", name, "drug", "dailymed",
                name_type=r.get("name_type")))
    return out


def _interpro(data: Any) -> dict[str, Any]:
    """InterPro entries -> annotation nodes (family/domain/etc. in
    properties); protein lookups link entries to the uniprot id."""
    out = _out()
    # list endpoints wrap rows in `results`; /entry/interpro/{acc}
    # returns one bare {metadata: {...}}
    rows = data.get("results") or (
        [data] if isinstance(data.get("metadata"), dict) else [])
    for r in rows:
        if not isinstance(r, dict):
            continue
        md = r.get("metadata") or {}
        acc = md.get("accession")
        if not acc:
            continue
        name = md.get("name")
        if isinstance(name, dict):
            name = name.get("name") or name.get("short")
        props: dict[str, Any] = {"entry_type": md.get("type")}
        nid = f"interpro:{acc}"
        out["nodes"].append(_node(nid, name or acc, "other",
                                  "interpro", **props))
        for p in r.get("proteins") or []:
            pacc = p.get("accession") if isinstance(p, dict) else p
            if pacc:
                pid = f"uniprot:{pacc}"
                out["nodes"].append(_node(pid, pacc, "protein",
                                          "interpro"))
                out["edges"].append(
                    _edge(pid, nid, "related_to", nid))
    return out


_EXTRACTORS = {
    "uniprot": _uniprot,
    "kegg": _kegg,
    # the schema/bio_fetch provider name is stringdb; "string" stays
    # as the historical alias
    "stringdb": _string,
    "string": _string,
    "reactome": _reactome,
    "ensembl": _ensembl,
    "pubmed": _pubmed,
    "clinvar": _clinvar,
    "cbioportal": _cbioportal,
    "gnomad": _gnomad,
    "pubchem": _pubchem,
    "chembl": _chembl,
    "pdb": _pdb,
    "pdb_files": _pdb,
    "rcsb": _pdb,
    "alphafold": _alphafold,
    "dbsnp": _dbsnp,
    "geo": _geo,
    "gwas_catalog": _gwas_catalog,
    "monarch": _monarch,
    "clinicaltrials": _clinicaltrials,
    "openfda": _openfda,
    "dailymed": _dailymed,
    "interpro": _interpro,
}


def extract(provider: str, data: Any) -> dict[str, Any]:
    """record -> {nodes, edges}. Unknown providers get a single
    record node — the fetch is still recorded in the graph."""
    fn = _EXTRACTORS.get(provider)
    if fn is None:
        label = provider
        if isinstance(data, dict):
            for k in ("id", "accession", "primaryAccession", "name"):
                if data.get(k):
                    label = f"{provider}:{data[k]}"
                    break
        return {"nodes": [_node(f"{provider}:record", label, "other",
                                provider)],
                "edges": []}
    try:
        out = fn(data)
    except Exception:
        # a shape drift must be visible, not look like an empty record
        logger.warning("extractor %s failed", provider, exc_info=True)
        out = _out()
    # dedupe — providers repeat nodes inside list responses
    seen_n, nodes = set(), []
    for n in out["nodes"]:
        if n["id"] not in seen_n:
            seen_n.add(n["id"])
            nodes.append(n)
    seen_e, edges = set(), []
    for e in out["edges"]:
        k = (e["source"], e["target"], e["relation"])
        if k not in seen_e:
            seen_e.add(k)
            edges.append(e)
    return {"nodes": nodes, "edges": edges,
            "provider": provider}
