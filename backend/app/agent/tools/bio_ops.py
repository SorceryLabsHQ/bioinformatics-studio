# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""bio_fetch — live calls into the external biological databases.

The catalog's `bio` db is the documentation (base_url + endpoint
templates with {param} placeholders); this tool is the executor.
The suite's contract (tools/bio_fetch.md): discovery first
(providers/operations), then structured call(provider, endpoint,
params) — never a freeform URL.

    providers()                -> every schema'd database
    operations(provider)       -> endpoint templates + required params
    call(provider, endpoint, params)
        params fills {placeholders} in the endpoint path; leftover
        params become ?query= args; GET; JSON parsed, text returned
    route(nl)                  -> provider suggestions for fuzzy asks

Open-world discipline: per-provider rate limit, 10-minute TTL cache,
capped responses — a provider can't stall or flood a turn. Disabled
by the `bio_enabled` flag (gate denies + schema hides + this checks).
"""

from __future__ import annotations

import json
import re
import threading
import time
import urllib.parse
from pathlib import Path
from typing import Any

from ..catalog import bio as bio_catalog
from . import _http
from .base import ToolContext, ToolError, ok, register

_PLACEHOLDER = re.compile(r"\{([^}]+)\}")

_RATE_LOCK = threading.Lock()
_LAST_CALL: dict[str, float] = {}
MIN_INTERVAL = 0.4           # ~2.5 req/s per provider, conservative

_CACHE_LOCK = threading.Lock()
_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
CACHE_TTL = 600.0
_MAX_CACHE = 500

# -- response digests ---------------------------------------------------------
# A raw record can be 20–800 KB — enough to blow a turn's context for a
# yes/no lookup. `call` defaults to view="digest": curated scalars for
# known providers, a generic shape summary for the rest, and the full
# record written to a session artifact file the model can file_op if it
# truly needs it. view="full" opts back into the raw payload.

_PUBCHEM_MAP = {   # PUG-REST PropertyTable.Properties[0] → short keys
    "CID": "cid", "IUPACName": "iupac", "MolecularFormula": "formula",
    "MolecularWeight": "mw", "ConnectivitySMILES": "smiles",
    "CanonicalSMILES": "smiles", "IsomericSMILES": "smiles_iso",
    "InChIKey": "inchikey", "XLogP": "xlogp", "TPSA": "tpsa",
    "HBondDonorCount": "hbd", "HBondAcceptorCount": "hba",
    "RotatableBondCount": "rotb", "Charge": "charge",
    "Mass": "mw",
}


def _digest_pubchem(data: Any) -> dict[str, Any]:
    rows = (data.get("PropertyTable", {}).get("Properties")
            if isinstance(data, dict) else None)
    if isinstance(rows, list) and rows:
        out = {}
        for k, v in rows[0].items():
            short = _PUBCHEM_MAP.get(k)
            if short and short not in out:
                out[short] = v
        return out or {"properties_rows": len(rows)}
    # CID list / synonomy / assay shapes — fall through to generic
    return _digest_generic(data)


def _digest_uniprot(data: Any) -> dict[str, Any]:
    if not isinstance(data, dict):
        return _digest_generic(data)
    if "results" in data:  # search endpoint — slim each hit
        hits = []
        for e in (data.get("results") or [])[:10]:
            hits.append({
                "accession": e.get("primaryAccession"),
                "id": e.get("uniProtkbId"),
                "protein": ((((e.get("proteinDescription") or {})
                              .get("recommendedName") or {})
                             .get("fullName") or {}).get("value")),
                "gene": ((((e.get("genes") or [{}])[0]).get("geneName")
                          or {}).get("value")),
                "organism": ((e.get("organism") or {})
                             .get("scientificName")),
                "length": (e.get("sequence") or {}).get("length"),
            })
        return {"count": len(data.get("results") or []),
                "results": hits}
    out = {
        "accession": data.get("primaryAccession"),
        "id": data.get("uniProtkbId"),
        "protein": (((data.get("proteinDescription") or {})
                     .get("recommendedName") or {})
                    .get("fullName") or {}).get("value"),
        "gene": (((data.get("genes") or [{}])[0]).get("geneName")
                 or {}).get("value"),
        "organism": (data.get("organism") or {}).get("scientificName"),
        "length": (data.get("sequence") or {}).get("length"),
    }
    for c in data.get("comments") or []:
        if c.get("commentType") == "FUNCTION":
            texts = c.get("texts") or []
            if texts:
                out["function"] = str(
                    texts[0].get("value") or "")[:400]
            break
    # the sequence is a normal ask ('pull the p53 sequence') — a
    # protein is ~300-800 aa, well under context fat; bound outliers
    seq = (data.get("sequence") or {}).get("value")
    if seq:
        out["sequence"] = seq if len(seq) <= 2000 \
            else seq[:2000] + f"…(+{len(seq) - 2000}aa in full_record)"
    return {k: v for k, v in out.items() if v is not None}


def _digest_pubmed(data: Any) -> Any:
    """E-utilities are FAT: esummary returns 30-author arrays, history,
    references, vernacular titles per record; efetch abstracts are
    plain text; PMC full text is 100KB+ XML. Digest keeps what answers
    'is this the paper I want' and nothing else."""
    if isinstance(data, str):
        # abstracts / fasta / xml — bounded excerpt; the artifact file
        # (full_record) holds the whole thing for file_op search
        return {"chars": len(data), "text": data[:6000]}
    if not isinstance(data, dict):
        return _digest_generic(data)
    es = data.get("esearchresult")
    if isinstance(es, dict):
        return {"count": es.get("count"), "ids": es.get("idlist"),
                "warnings": (es.get("warninglist") or {})
                .get("outputmessages")}
    res = data.get("result")
    if isinstance(res, dict) and isinstance(res.get("uids"), list):
        rows = []
        for uid in res["uids"]:
            e = res.get(uid) or {}
            ids = {a.get("idtype"): a.get("value")
                   for a in (e.get("articleids") or [])
                   if isinstance(a, dict)}
            auth = e.get("authors") or []
            first = auth[0].get("name") if auth else None
            if first and len(auth) > 1:
                first += f" et al (+{len(auth) - 1})"
            rows.append({
                "pmid": uid, "title": e.get("title"),
                "journal": e.get("fulljournalname") or e.get("source"),
                "date": e.get("pubdate") or e.get("sortpubdate"),
                "author": first,
                "doi": ids.get("doi"), "pmcid": ids.get("pmc")})
        return rows
    return _digest_generic(data)


def _digest_pdb(data: Any) -> Any:
    """RCSB records nest deep — pull the facts that answer 'what is
    this structure': title, method, resolution, deposit date, polymer
    count; polymer_entity records carry the chain sequence."""
    if not isinstance(data, dict):
        return _digest_generic(data)
    info = data.get("rcsb_entry_info") or {}
    out = {
        "id": data.get("rcsb_id")
        or (data.get("rcsb_entry_container_identifiers") or {})
        .get("entry_id"),
        "title": (data.get("struct") or {}).get("title"),
        "method": ((data.get("exptl") or [{}])[0]).get("method"),
        "resolution": info.get("resolution_combined"),
        "deposited": (data.get("rcsb_accession_info") or {})
        .get("deposit_date"),
        "polymers": info.get("polymer_entity_count"),
    }
    seq = (data.get("entity_poly") or {}).get("pdbx_seq_one_letter_code")
    if seq:
        out["sequence"] = seq if len(seq) <= 2000 else seq[:2000] + "…"
        orgs = data.get("rcsb_entity_source_organism") or []
        if orgs:
            out["organism"] = orgs[0].get("scientific_name")
    return {k: v for k, v in out.items() if v is not None} \
        or _digest_generic(data)


def _digest_generic(data: Any, depth: int = 0) -> Any:
    """Top-level scalars, list lengths, dict key-sets — enough for the
    model to decide whether the answer is here before paying for the
    full record."""
    if isinstance(data, dict):
        out: dict[str, Any] = {}
        for k, v in list(data.items())[:30]:
            if isinstance(v, (str, int, float, bool)) or v is None:
                s = str(v)
                out[k] = s[:300] if isinstance(v, str) else v
            elif isinstance(v, list):
                out[k] = (f"[{len(v)} items]"
                          if depth else [_digest_generic(x, depth + 1)
                                         for x in v[:3]]
                          + ([f"… {len(v) - 3} more"] if len(v) > 3
                             else []))
            elif isinstance(v, dict):
                out[k] = f"{{keys: {list(v)[:12]}}}"
        return out
    if isinstance(data, list):
        return {"items": len(data),
                "first": [_digest_generic(x, depth + 1)
                          for x in data[:3]]}
    if isinstance(data, str):
        return {"chars": len(data), "head": data[:400]}
    return data


_DIGESTS = {"pubchem": _digest_pubchem, "uniprot": _digest_uniprot,
            "pubmed": _digest_pubmed, "pdb": _digest_pdb,
            # NCBI eutils providers share esearch/esummary shapes
            "dbsnp": _digest_pubmed, "clinvar": _digest_pubmed,
            "geo": _digest_pubmed}

# placeholder-name aliases — canonical placeholder → keys a model
# plausibly sends instead. Singular/plural is handled automatically;
# this covers vocabulary ('query' for {term}, 'pmid' for {ids}).
_PARAM_ALIASES = {
    "term": ("query", "q", "search"),
    "ids": ("uid", "uids", "pmid", "pmids", "accessions"),
    "id": ("uid", "pmid", "accession"),
    "acc": ("accession", "uniprot_id", "id"),
    "accession": ("acc", "uniprot_id", "id"),
    "entry_id": ("id", "pdb_id"),
    "pdb_id": ("id", "entry_id", "pdb"),
    "uniprot_id": ("accession", "acc", "id"),
    "name": ("compound", "title", "drug"),
    "properties": ("props", "fields", "property"),
    "species": ("organism",),
    "query": ("term", "q", "search", "keyword"),
}


def _artifact_path(ctx: ToolContext, provider: str, url: str,
                   ext: str = "json") -> str:
    """The full record lands under the user's agent artifacts dir —
    file_op can open it, and it never enters the transcript."""
    import hashlib
    root = Path(ctx.store.data_dir) / "agent" / (
        ctx.session_id or "shared") / "artifacts"
    root.mkdir(parents=True, exist_ok=True)
    p = root / f"bio_{provider}_{hashlib.sha1(url.encode()).hexdigest()[:10]}.{ext}"
    return str(p)


def _digest(provider: str, data: Any) -> Any:
    fn = _DIGESTS.get(provider) or _digest_generic
    try:
        return fn(data)
    except Exception:
        return _digest_generic(data)


def _enabled(ctx: ToolContext) -> bool:
    flags = ctx.store.get_setting("agent.flags", scope="user")
    return not isinstance(flags, dict) or \
        flags.get("bio_enabled") is not False


def _schema(provider: str) -> dict[str, Any]:
    try:
        return bio_catalog._schema(provider)
    except KeyError as e:
        raise ToolError("not_found", str(e))


def _throttle(provider: str) -> None:
    with _RATE_LOCK:
        wait = MIN_INTERVAL - (time.monotonic()
                               - _LAST_CALL.get(provider, 0.0))
        if wait > 0:
            time.sleep(wait)
        _LAST_CALL[provider] = time.monotonic()


def _cache_get(key: str) -> dict[str, Any] | None:
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit and time.monotonic() - hit[0] < CACHE_TTL:
            return hit[1]
        _CACHE.pop(key, None)
    return None


def _cache_put(key: str, value: dict[str, Any]) -> None:
    with _CACHE_LOCK:
        if len(_CACHE) >= _MAX_CACHE:
            oldest = sorted(_CACHE, key=lambda k: _CACHE[k][0])[:100]
            for k in oldest:
                _CACHE.pop(k, None)
        _CACHE[key] = (time.monotonic(), value)


def _providers(ctx: ToolContext) -> list[dict[str, Any]]:
    out = []
    for n in bio_catalog._names():
        s = _schema(n)
        out.append({"provider": n, "base_url": s.get("base_url"),
                    "endpoints": len(s.get("endpoints") or []),
                    "note": str(s.get("note") or "")[:160]})
    return out


def _slim_fields(fields: list[dict[str, Any]] | None,
                 depth: int = 0) -> list[dict[str, Any]] | None:
    """search_fields dumps are enormous (UniProt nests groups 3+ deep —
    one operations() call ate a turn's whole token budget). Keep only
    what the model needs (id, term, example), one level of nesting."""
    if not fields:
        return None
    out = []
    for f in fields:
        row: dict[str, Any] = {"id": f.get("id"), "term": f.get("term")}
        if f.get("example") is not None:
            row["example"] = f.get("example")
        kids = f.get("items")
        if kids and depth < 1:
            row["items"] = _slim_fields(kids, depth + 1)
        elif kids:
            row["items"] = f"[{len(kids)} sub-fields]"
        out.append(row)
    return out


def _operations(ctx: ToolContext, provider: str) -> dict[str, Any]:
    s = _schema(provider)
    eps = []
    for path in s.get("endpoints") or []:
        eps.append({
            "endpoint": path,
            "required_params": _PLACEHOLDER.findall(str(path)),
            "example_call": {
                "provider": provider, "endpoint": path,
                "params": {p: f"<{p}>"
                           for p in _PLACEHOLDER.findall(str(path))},
            },
        })
    return {"provider": provider, "base_url": s.get("base_url"),
            "endpoints": eps,
            "search_fields": _slim_fields(s.get("search_fields")),
            "databases": s.get("databases"),
            "note": s.get("note")}


_METHODS = ("GET", "POST")


def _tpl_method(tpl: str) -> tuple[str, str]:
    """A declared template may carry a method prefix ('POST /api') for
    endpoints that only speak POST (GraphQL). Bare paths are GET."""
    head, sep, rest = str(tpl).strip().partition(" ")
    if sep and head.upper() in _METHODS:
        return head.upper(), rest
    return "GET", str(tpl)


def _match_tpl(s: dict[str, Any], ep: str) -> str | None:
    """The declared template ep matches — comparing PATH portions
    (literal or concrete), method-agnostic, so query params may ride
    in the endpoint or in params and 'POST /api' matches '/api'."""
    _, ep_path_raw = _tpl_method(ep)
    ep_path = urllib.parse.urlparse(ep_path_raw).path.rstrip("/")
    for tpl in s.get("endpoints") or []:
        _, tp = _tpl_method(tpl)
        t_path = urllib.parse.urlparse(tp).path.rstrip("/")
        if t_path == ep_path:
            return str(tpl)
        pat = re.sub(r"\\\{[^}]+\\\}", "[^/]+", re.escape(t_path))
        if ep_path and re.fullmatch(pat, ep_path):
            return str(tpl)
    return None


def _declared(s: dict[str, Any], ep: str) -> bool:
    return _match_tpl(s, ep) is not None


_INGEST_MODES = ("off", "ask", "auto")
_AUTO_IDX = "agent.auto_ingest_graphs"


def _ingest_mode(ctx: ToolContext) -> str:
    """agent.flags.ingest_mode — off | ask | auto (default). Unknown
    values degrade to ask rather than silently writing the graph."""
    try:
        f = ctx.store.get_setting("agent.flags") or {}
    except Exception:
        return "auto"
    m = str(f.get("ingest_mode") or "auto").lower()
    return m if m in _INGEST_MODES else "ask"


def _auto_graph(ctx: ToolContext) -> str:
    """auto-ingest's per-chat graph — created on first save, reused for
    the rest of the session so an investigation's fetches land together
    and never in `main`."""
    from ..catalog import graph as _g
    sid = (ctx.session_id or "shared")[:32]
    idx = ctx.store.get_setting(_AUTO_IDX) or {}
    gid = str(idx.get(sid) or "")
    if gid and _g.norm_id(gid) in _g._index(ctx.store):
        return _g.norm_id(gid)
    title = "Auto-ingest"
    try:
        sess = ctx.store.get_agent_session(ctx.session_id) or {}
        title = str(sess.get("title") or "").strip() or title
    except Exception:
        pass
    gid = f"auto-{sid[:12]}"
    try:
        _g.create(ctx, title=f"{title} (auto)", graph_id=gid)
    except Exception:
        pass   # a race or an earlier partial run — the id still addresses it
    def upd(cur: dict | None) -> dict:
        cur = dict(cur) if isinstance(cur, dict) else {}
        cur[sid] = gid
        while len(cur) > 20:
            cur.pop(next(iter(cur)))
        return cur
    ctx.store.update_setting_json(_AUTO_IDX, upd)
    return gid


def _call(ctx: ToolContext, provider: str, endpoint: str,
          params: dict[str, Any], ingest: bool = False,
          view: str = "digest", graph_id: str = "") -> dict[str, Any]:
    s = _schema(provider)
    base = str(s.get("base_url") or "").rstrip("/")
    if not base:
        raise ToolError("bad_args", f"provider '{provider}' has no base_url")
    raw_ep = str(endpoint)
    # models echo the declared 'POST /api' form verbatim — strip a
    # method prefix before path checks; the declared template owns
    # the actual method anyway
    _, raw_ep = _tpl_method(raw_ep)
    if not raw_ep.startswith("/"):
        # bare function names ('esearch', 'esummary') — models reach
        # for the API verb, not the path; a unique basename-stem match
        # against the declared templates resolves it
        stem = raw_ep.lower().lstrip("/")
        cands = [t for t in s.get("endpoints") or []
                 if Path(urllib.parse.urlparse(str(t)).path)
                 .stem.replace("{", "").replace("}", "").lower()
                 == stem]
        if len(cands) == 1:
            endpoint = raw_ep = str(cands[0])
        else:
            raise ToolError(
                "bad_args",
                f"endpoint must be a path template from operations(), "
                f"e.g. '/get/{{id}}' — got '{endpoint}'"
                + (f" (matches: {cands})" if cands else ""))
    if not _declared(s, raw_ep):
        # one tolerated miss: the declared template minus its trailing
        # constant segment ('/JSON', '/json') — resolve to the real
        # template rather than error on a dropped format suffix
        matched = None
        for tpl in s.get("endpoints") or []:
            head, _, tail = str(tpl).rpartition("/")
            if tail and "{" not in tail and _declared(
                    {"endpoints": [head]}, raw_ep):
                matched = str(tpl)
                break
        if matched is None:
            # models guess plausible-looking paths ('/alphafold/{id}')
            # and just 404 — cheaper and clearer to refuse up front
            # with the real templates than to let the provider say it.
            # Truly missing routes belong in catalog/schema/*.json
            raise ToolError(
                "bad_args",
                f"'{endpoint}' is not a declared {provider} endpoint — "
                f"declared: {s.get('endpoints') or []}")
        endpoint = matched
    # the matched declared template decides the method — 'POST /api'
    # templates exist for GraphQL-only providers (gnomad, opentarget)
    tpl_hit = _match_tpl(s, raw_ep)
    method = _tpl_method(tpl_hit)[0] if tpl_hit else "GET"
    _, path = _tpl_method(endpoint)   # model may echo 'POST /api'
    used: set[str] = set()

    # models inline values into the path ('/property/MolecularFormula'
    # with no 'properties' param) — pull missing placeholders out of
    # the concrete segments before complaining about them
    raw_parts = raw_ep.strip("/").split("/")
    tpl_parts = path.strip("/").split("/")
    for t, e in zip(tpl_parts, raw_parts):
        m = _PLACEHOLDER.fullmatch(t)
        if m and "{" not in e and m.group(1) not in params:
            params = {**params,
                      m.group(1): urllib.parse.unquote(e)}

    # missing placeholders get one bounded alias pass — id↔ids,
    # term↔query, the vocabulary a model naturally sends
    for ph in _PLACEHOLDER.findall(path):
        if ph in params:
            continue
        for alt in (ph + "s", ph[:-1] if ph.endswith("s") else "",
                    *_PARAM_ALIASES.get(ph, ())):
            if alt and alt in params:
                params = {**params, ph: params[alt]}
                break

    def sub(m: re.Match) -> str:
        key = m.group(1)
        if key not in params:
            raise ToolError(
                "bad_args",
                f"endpoint '{path}' needs param '{key}' — "
                f"operations('{provider}') lists required_params")
        used.add(key)
        return urllib.parse.quote(str(params[key]), safe="")

    path = _PLACEHOLDER.sub(sub, path)
    rest = {k: v for k, v in params.items() if k not in used}
    url = base + path
    body: dict[str, Any] | None = None
    if method == "POST":
        body = rest          # leftover params ARE the JSON body
    elif rest:
        # templates may carry their own ?query — join leftovers with &
        url += ("&" if "?" in url else "?") \
            + urllib.parse.urlencode(rest, doseq=True)

    # POST caches must key on the body too — same URL, different query
    if body is not None:
        import hashlib
        fetch_key = url + "#post:" + hashlib.sha1(
            json.dumps(body, sort_keys=True, default=str)
            .encode()).hexdigest()[:12]
    else:
        fetch_key = url

    # two cache layers: assembled results key on url#view[#ingest] so a
    # digest hit can't leak the full payload; the raw RECORD keys on the
    # url alone so view/ingest variants never refetch — fetch-N-then-
    # ingest-N costs one network round trip per record, not two
    cache_key = (f"{fetch_key}#{view}"
                 + (f"#ingest:{graph_id or 'main'}" if ingest else ""))
    # an ingest call has a side effect on THIS user's graph — never
    # answer it from the output cache (a cleared graph, another user,
    # or another graph_id would silently get nothing); the raw-record
    # cache below still spares the network round trip
    cached = None if ingest else _cache_get(cache_key)
    if cached is not None:
        return cached | {"cached": True}
    rec = _cache_get(f"rec:{fetch_key}")
    if rec is not None:
        data, meta = rec["data"], dict(rec["meta"], record_cached=True)
    else:
        _throttle(provider)
        # full records are big (a well-annotated uniprot entry >1MB) —
        # truncation would make the JSON unparseable; the digest/
        # artifact split below is what bounds context, not the fetch cap
        try:
            if body is not None:
                data, meta = _http.post_json(
                    url, body, timeout=25.0, max_bytes=6_000_000)
            else:
                data, meta = _http.get_json(url, timeout=25.0,
                                            max_bytes=6_000_000)
        except ValueError as e:
            # an upstream status isn't a bad_args — 404 on a declared
            # path means the record doesn't exist, not that args are
            # wrong; everything else is the provider's problem
            m = re.search(r"HTTP (\d+)", str(e))
            if m and m.group(1) == "404" and s.get("empty_404"):
                # openFDA / ENCODE quirk: search endpoints 404 on ZERO
                # matches — surface it as an empty result so the model
                # reports 'no matches' instead of retry-spamming params
                out = {"provider": provider, "url": url,
                       "status": 404,
                       "data": {"results": [],
                                "note": "provider returns 404 for zero "
                                        "matches — this IS the answer "
                                        "('nothing found'), not an "
                                        "error. Do not retry other "
                                        "param spellings."}}
                _cache_put(cache_key, out)
                return out
            raise ToolError(
                "not_found" if (m and m.group(1) == "404")
                else "upstream_error", str(e))
        _cache_put(f"rec:{fetch_key}", {"data": data, "meta": meta})
    out = {"provider": provider, "url": url, "status": meta["status"]}
    if body is not None:
        out["method"] = "POST"
    if view == "full":
        out["data"] = data
    else:
        # digest by default — the full record is written to a session
        # artifact file; file_op can open it if the digest isn't enough
        try:
            p = _artifact_path(ctx, provider, fetch_key,
                               "txt" if isinstance(data, str)
                               else "json")
            # text records (efetch abstracts, fasta, xml) land as raw
            # text — a JSON-quoted string would need an extra unwrap
            # for file_op search to read naturally
            Path(p).write_text(data if isinstance(data, str)
                               else json.dumps(data, indent=2,
                                               default=str))
            out["full_record"] = p
        except Exception as e:
            out["full_record_error"] = f"{type(e).__name__}: {e}"
        out["data"] = _digest(provider, data)
        out["view"] = "digest"
    if meta.get("truncated"):
        out["truncated"] = True
    if meta.get("parse") == "non_json":
        out["note"] = ("response was not JSON — raw text in 'data' "
                       "(normal for FASTA/TSV endpoints)")
    if ingest:
        # the closed loop — fetched record becomes verified graph
        # knowledge via the deterministic extractor; failures degrade
        # to a note, never a failed fetch
        try:
            from ..catalog import dispatch as catalog_dispatch
            from .. import review as _review
            # ingest mutates the knowledge graph — snapshot it onto the
            # review queue so a reject restores the pre-ingest state
            from ..catalog.graph import key_for
            if _review.snapshot_setting(
                    ctx.store, ctx.session_id, key_for(graph_id),
                    "knowledge graph (bio ingest)"):
                _review.notify_review(
                    ctx.bus, ctx.session_id, ctx.user_id)
            out["graph"] = catalog_dispatch(
                ctx, "graph", "ingest",
                {"provider": provider, "data": data,
                 **({"graph_id": graph_id} if graph_id else {})})["result"]
        except Exception as e:
            out["graph_error"] = f"{type(e).__name__}: {e}"
    else:
        # the record's graph fate is always stated — a hint when it can
        # be saved, a note when it can't (no silent artifact-only drops)
        from ..extract import _EXTRACTORS
        mode = _ingest_mode(ctx)
        if provider in _EXTRACTORS:
            if mode == "ask":
                out["ingest_hint"] = (
                    "re-call with ingest=true to write this record into "
                    "the knowledge graph (db=graph) for later queries")
            elif mode == "auto":
                out["ingest_note"] = (
                    "auto-ingest is on but this call passed "
                    "ingest=false — record not saved to the graph")
            # off: say nothing — the user disabled graph writes
        else:
            out["ingest_note"] = (
                f"'{provider}' has no deterministic graph extractor — "
                "the record is kept as an artifact, not saved to the "
                "knowledge graph")
    _cache_put(cache_key, out)
    return out


def _route(ctx: ToolContext, nl: str) -> dict[str, Any]:
    tokens = [t for t in re.findall(r"[a-z0-9]+", str(nl).lower())
              if len(t) > 2]
    scored = []
    for n in bio_catalog._names():
        s = _schema(n)
        # name + mechanics note + sub-databases + the search-field
        # labels/terms (uniprot's carry the domain vocabulary)
        fields_blob = json.dumps(
            s.get("search_fields") or {}).lower()
        hay = (f"{n} {s.get('note','')} "
               f"{' '.join(map(str, s.get('databases') or []))} "
               f"{fields_blob}").lower()
        score = sum(hay.count(t) for t in tokens)
        if score:
            scored.append({"provider": n, "score": score,
                           "note": str(s.get("note") or "")[:120]})
    scored.sort(key=lambda r: -r["score"])
    return {"suggestions": scored[:3],
            "next": "operations(provider) then "
                    "call(provider, endpoint, params)"}


def bio_fetch(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    if not _enabled(ctx):
        raise ToolError(
            "gated", "bio database access is disabled in agent settings")
    action = str(args.get("action") or "")
    if action == "providers":
        return ok(_providers(ctx))
    if action == "operations":
        p = str(args.get("provider") or "")
        if not p:
            raise ToolError("bad_args", "operations needs a provider")
        return ok(_operations(ctx, p))
    if action == "call":
        p, ep = str(args.get("provider") or ""), \
            str(args.get("endpoint") or "")
        params = args.get("params") or {}
        if not p:
            # provider omitted but endpoint given — infer it when
            # exactly one schema's declared templates match the path
            if ep:
                hits = [n for n in bio_catalog._names()
                        if _match_tpl(_schema(n), ep)]
                if len(hits) == 1:
                    p = hits[0]
                elif hits:
                    raise ToolError(
                        "bad_args",
                        f"endpoint matches multiple providers {hits} "
                        f"— pass provider=")
            if not p:
                raise ToolError(
                    "bad_args",
                    "call needs provider + endpoint — see "
                    "operations(provider) for the templates")
        if not isinstance(params, dict):
            raise ToolError("bad_args", "call params must be an object")
        if not ep:
            # params alone can pin the endpoint when the declared
            # templates' placeholders fit inside them — including
            # zero-placeholder endpoints (/studies, /targets) that
            # need nothing. Several fits → prefer the one consuming
            # the most params; a real tie still asks.
            cands = [t for t in (_schema(p).get("endpoints") or [])
                     if set(_PLACEHOLDER.findall(str(t)))
                     <= set(params)]
            if len(cands) == 1:
                ep = str(cands[0])
            elif cands:
                # prefer the template that consumes the MOST supplied
                # params — {name, properties} means the property
                # endpoint, not the bare record endpoint; only error
                # when the choice is genuinely tied
                score = {t: len(set(_PLACEHOLDER.findall(str(t)))
                                & set(params)) for t in cands}
                top = max(score.values())
                winners = [t for t, n in score.items() if n == top]
                if len(winners) == 1:
                    ep = str(winners[0])
                else:
                    raise ToolError(
                        "bad_args",
                        f"which {p} endpoint? your params match: "
                        f"{winners} — pass one explicitly")
            else:
                raise ToolError(
                    "bad_args",
                    "call needs provider + endpoint — see "
                    "operations(provider) for the templates")
        view = str(args.get("view") or "digest")
        if view not in ("digest", "full"):
            raise ToolError("bad_args", "view is digest|full")
        ingest = bool(args.get("ingest"))
        graph_id = str(args.get("graph_id") or "")
        if not ingest and "ingest" not in args \
                and _ingest_mode(ctx) == "auto":
            # the user opted the whole session in: every fetch with a
            # deterministic extractor lands in this chat's auto graph.
            # An explicit ingest=false still opts the single call out;
            # no-extractor providers stay artifact-only.
            from ..extract import _EXTRACTORS
            if p in _EXTRACTORS:
                ingest = True
                graph_id = graph_id or _auto_graph(ctx)
        return ok(_call(ctx, p, ep, params,
                        ingest=ingest, view=view, graph_id=graph_id))
    if action == "route":
        return ok(_route(ctx, str(args.get("query") or "")))
    raise ToolError(
        "bad_args", "bio_fetch action — providers|operations|call|route")


register("bio_fetch", bio_fetch, {
    "providers": "read", "operations": "read", "call": "read",
    "route": "read", "*": "read"})
