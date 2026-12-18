# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=nodes — the installed node catalog + the built-in sys:* palette.

Sources, in priority order:
  1. system builtins (orchestrator/sysnodes.py — mirrors the frontend
     registry): sys:data:* literals, viewers, the blueprint family,
     scripts. These are ALWAYS available — a request for a variable
     or a file path (a path is a String) must land here, never on
     a new custom node.
  2. CustomNodeStore — installed hub packs + user customs (e.g. RDKit).
     Capability requests ("drug likeness", "docking") search these.

Results are COMPACT by default: a digest is ref, title, one-line
description and typed ports (with defaults / output field names) —
never the script source or full params. Installed nodes carry their
whole `code` (~3k chars each), so a 20-hit full search was ~15k tokens
and got truncated mid-JSON by the transcript cap; the digests are
~300 chars. Read one node's full spec (and optionally its source) with
`get` / `get_many`. Discovery is batched: `search_many` answers every
capability a plan needs in ONE call.

Ops are read-only: install/uninstall stay user actions (packages
routes), the agent recommends, the user installs.
"""

from __future__ import annotations

import copy
import re
from typing import Any

from ...orchestrator import sysnodes
from ...orchestrator.nodepacks import CustomNodeStore
from . import CatalogError

COMPACT_MAX = 25      # hits per query in compact mode
FULL_MAX = 100        # legacy full-entry mode
MANY_MAX_QUERIES = 12
GET_MANY_MAX = 12
CODE_MAX_CHARS = 6000
_DESC_CHARS = 160
_FIELDS_SHOWN = 6

_STOP = frozenset((
    "a an the of for to and or with from in on by using use node nodes "
    "step tool tools run get make create build need want please that "
    "this it is are be as at into then than via").split())

# query-term expansion — domain vocabulary the node text rarely repeats
# verbatim. Each term maps to words that should also count (at a
# discount). Keep it small and bio-specific; generic stemming does the
# rest.
_SYN: dict[str, tuple[str, ...]] = {
    "qc": ("quality", "control", "fastqc"),
    "quality": ("qc",),
    "align": ("alignment", "map", "mapping", "bwa", "bowtie", "aligner"),
    "alignment": ("align", "map", "bwa", "bowtie"),
    "map": ("align", "alignment"),
    "variant": ("snp", "vcf", "calling", "indel"),
    "snp": ("variant", "vcf"),
    "admet": ("adme", "toxicity", "absorption", "pharmacokinetics"),
    "tox": ("toxicity", "admet"),
    "druglikeness": ("qed", "lipinski", "drug", "likeness"),
    "drug-likeness": ("qed", "lipinski", "likeness"),
    "lipinski": ("druglikeness", "rule", "qed"),
    "docking": ("dock", "vina", "autodock", "pose"),
    "dock": ("docking", "vina"),
    "descriptor": ("descriptors", "properties", "rdkit", "mw", "logp"),
    "property": ("properties", "descriptors"),
    "properties": ("descriptors", "property"),
    "smiles": ("molecule", "chem", "mol"),
    "molecule": ("smiles", "mol", "chem"),
    "reads": ("fastq", "sequencing"),
    "fastq": ("reads", "sequencing"),
    "peaks": ("peak", "macs", "chipseq", "macs3"),
    "chip": ("chipseq", "peaks"),
    "rna": ("rnaseq", "transcript", "expression"),
    "expression": ("rnaseq", "deseq", "counts"),
    "hic": ("hi-c", "cooler", "contact", "chromatin"),
    "model": ("train", "predict", "qsar", "ml"),
    "train": ("model", "fit", "qsar"),
    "predict": ("prediction", "model", "inference"),
    "plot": ("viewer", "visualize", "chart", "figure"),
    "view": ("viewer", "visualize", "plot"),
    "visualize": ("viewer", "plot", "view"),
    "save": ("write", "export", "output"),
    "export": ("write", "save", "output"),
    "filter": ("screen", "flag", "threshold", "select"),
    "screen": ("filter", "flag", "threshold"),
    "flag": ("filter", "screen", "threshold"),
    "similarity": ("tanimoto", "fingerprint", "search"),
    "fingerprint": ("similarity", "morgan", "ecfp"),
    "convert": ("format", "conversion", "translate"),
    "cluster": ("clustering", "group"),
    "structure": ("pdb", "protein", "3d"),
}


def _store(ctx: Any) -> CustomNodeStore:
    return CustomNodeStore(ctx.store)


def _catalog(ctx: Any) -> list[dict[str, Any]]:
    # hidden sys defs (gate, router) stay registered for execution of
    # saved canvases but are not offered to the agent
    return ([n for n in sysnodes.SYSTEM_NODES if not n.get("hidden")]
            + _store(ctx).list())


# -- tokenizing + scoring ------------------------------------------------------


def _stem(t: str) -> str:
    for suf in ("ions", "ion", "ing", "ies", "es", "ed", "s"):
        if len(t) > len(suf) + 3 and t.endswith(suf):
            base = t[: -len(suf)] + ("y" if suf == "ies" else "")
            # mapping -> mapp -> map, but keep 'all'/'pass' style stems
            if (suf in ("ing", "ed") and len(base) > 3
                    and base[-1] == base[-2] and base[-1] not in "lsz"):
                base = base[:-1]
            return base
    return t


def _tokens(text: str) -> list[str]:
    out: list[str] = []
    for t in re.findall(r"[a-z0-9]+(?:-[a-z0-9]+)*", (text or "").lower()):
        if t in _STOP:
            continue
        out.append(t)
    return out


def _variants(tok: str) -> list[tuple[str, float]]:
    """The token itself (weight 1), its stem, and domain synonyms
    (discounted) — a node matches on ANY of them."""
    seen: dict[str, float] = {tok: 1.0}
    st = _stem(tok)
    if st != tok:
        seen.setdefault(st, 0.9)
    for base in (tok, st):
        for s in _SYN.get(base, ()):
            seen.setdefault(s, 0.65)
    return list(seen.items())


def _has(text: str, var: str) -> bool:
    """Substring for real words; whole-word for short ones — 'mol' must
    not match inside 'molecular', 'map' not inside 'bitmap'."""
    if len(var) > 3:
        return var in text
    return re.search(rf"(?<![a-z0-9]){re.escape(var)}(?![a-z0-9])",
                     text) is not None


def _port_text(ports: Any) -> str:
    parts: list[str] = []
    for p in ports or []:
        if not isinstance(p, dict):
            continue
        parts += [str(p.get("id") or ""), str(p.get("dtype") or ""),
                  str(p.get("description") or "")[:80]]
        parts += [str(f) for f in (p.get("fields") or [])[:12]]
    return " ".join(parts).lower()


def _fields(e: dict[str, Any]) -> list[tuple[float, str]]:
    """(weight, lowercased text) per searchable field — title and ids
    dominate, ports/tags next, description and pack last."""
    tags = e.get("tags")
    tag_s = " ".join(map(str, tags)) if isinstance(tags, list) else str(tags or "")
    return [
        (6.0, str(e.get("title") or "").lower()),
        (4.0, " ".join(str(e.get(k) or "") for k in
                       ("node_id", "ref", "function_name")).lower()),
        (4.0, tag_s.lower()),
        (3.0, _port_text(e.get("in")) + " " + _port_text(e.get("out"))),
        (2.0, str(e.get("description") or "").lower()),
        (1.5, str(e.get("pack") or "").lower()),
        (1.0, (str(e.get("category") or "") + " "
               + str(e.get("language") or "")).lower()),
    ]


def _score(e: dict[str, Any], toks: list[str]) -> float:
    """OR-match with coverage: each query token scores its best variant
    across the fields; the total is scaled by the share of tokens that
    matched at all, so 'align reads' ranks an aligner above a node that
    only mentions 'reads' — but neither is dropped to zero hits."""
    if not toks:
        return 0.0
    fields = _fields(e)
    total, hit = 0.0, 0
    for tok in toks:
        best = 0.0
        for var, vw in _variants(tok):
            s = sum(w for w, text in fields
                    if _has(text, var)) * vw
            if s > best:
                best = s
        if best > 0:
            hit += 1
            total += best
    if hit == 0:
        return 0.0
    coverage = hit / len(toks)
    score = total * (0.35 + 0.65 * coverage)
    # reuse-the-palette principle: a builtin edges out an equal pack node
    return score + (1.0 if e.get("builtin") else 0.0)


def _rank(ctx: Any, query: str, pack: str | None = None
          ) -> list[tuple[float, dict[str, Any]]]:
    entries = _catalog(ctx)
    if pack:
        entries = [e for e in entries if e.get("pack") == pack]
    toks = _tokens(query)
    if not toks:
        return [(0.0, e) for e in entries]
    scored = [(_score(e, toks), e) for e in entries]
    hits = [(s, e) for s, e in scored if s > 0]
    hits.sort(key=lambda se: (-se[0], str(se[1].get("title") or "")))
    return hits


# -- digests ---------------------------------------------------------------------


def _short(v: Any, n: int = 24) -> str:
    s = str(v)
    return s if len(s) <= n else s[: n - 1] + "…"


def _in_port(p: dict[str, Any]) -> str:
    s = f"{p.get('id')}:{p.get('dtype') or 'any'}"
    if p.get("default") is not None:
        s += f"={_short(p['default'])}"
    role = str(p.get("role") or "")
    if role == "sink":
        # destination params reject edges — a model that wires data into
        # one needs the marker in the digest, not a compile error later
        s += " [DEST — set via params, never wire]"
    elif role == "param":
        s += " [knob]"
    return s


def _out_port(p: dict[str, Any]) -> str:
    s = f"{p.get('id')}:{p.get('dtype') or 'any'}"
    fields = p.get("fields") or []
    if fields:
        shown = ",".join(map(str, fields[:_FIELDS_SHOWN]))
        s += "{" + shown + ("…" if len(fields) > _FIELDS_SHOWN else "") + "}"
    return s


def _one_line(desc: Any) -> str:
    d = " ".join(str(desc or "").split())
    m = re.search(r"(?<=[.!?])\s", d)
    if m:
        d = d[: m.start()]
    return d if len(d) <= _DESC_CHARS else d[: _DESC_CHARS - 1] + "…"


def digest(e: dict[str, Any]) -> dict[str, Any]:
    """The compact, agent-facing view of a node — everything needed to
    pick and wire it, nothing that costs context (no source, no full
    param blobs)."""
    ref = e.get("ref") or e.get("node_id")
    d: dict[str, Any] = {
        "node_id": e.get("node_id") or ref,
        "ref": ref,
        "title": e.get("title") or ref,
        "pack": e.get("pack") or "local",
        "builtin": bool(e.get("builtin")),
        "desc": _one_line(e.get("description")),
        "in": [_in_port(p) for p in (e.get("in") or [])
               if isinstance(p, dict)],
        "out": [_out_port(p) for p in (e.get("out") or [])
                if isinstance(p, dict)],
    }
    if e.get("language"):
        d["lang"] = e["language"]
    if e.get("_dupes"):
        d["also"] = e["_dupes"]
    keys = [k for k in (e.get("params") or {})
            if k not in ("code", "function_name")]
    if keys:
        d["params"] = keys
    return d


def _dedupe(entries: Any) -> Any:
    """Same title + same typed ports installed from several packs
    (e.g. a local draft and its published copy) is one choice, not two —
    keep the best-ranked, note the other refs."""
    groups: dict[tuple, dict[str, Any]] = {}
    order: list[tuple] = []
    for e in entries:
        key = (str(e.get("title") or "").lower(),
               tuple(sorted(f"{p.get('id')}:{p.get('dtype')}"
                            for p in (e.get("in") or []))),
               tuple(sorted(f"{p.get('id')}:{p.get('dtype')}"
                            for p in (e.get("out") or []))))
        if key in groups:
            groups[key].setdefault("_dupes", []).append(
                e.get("ref") or e.get("node_id"))
        else:
            groups[key] = dict(e)
            order.append(key)
    return [groups[k] for k in order]


def _clamp(limit: Any, cap: int) -> int:
    try:
        return max(1, min(int(limit), cap))
    except (TypeError, ValueError):
        return 8


# -- ops -------------------------------------------------------------------------


def search(ctx: Any, query: str = "", limit: int = 8,
           detail: str = "compact", pack: str | None = None
           ) -> list[dict[str, Any]]:
    """Ranked node search — OR over the query words with coverage
    scoring, stemming and domain synonyms. detail='full' returns whole
    entries (heavy; prefer `get`)."""
    full = detail == "full"
    n = _clamp(limit, FULL_MAX if full else COMPACT_MAX)
    hits = _dedupe(e for _, e in _rank(ctx, query, pack))[:n]
    return hits if full else [digest(e) for e in hits]


def search_many(ctx: Any, queries: list[str] | str | None = None,
                limit_each: int = 4, pack: str | None = None,
                limit: int | None = None
                ) -> dict[str, Any]:
    """Every capability a plan needs, in ONE call. Returns
    {queries: {q: [ref…]}, nodes: {ref: digest}, no_match: [q…]} —
    nodes found by several queries appear once."""
    if limit is not None and limit_each == 4:
        limit_each = limit  # models send `limit` — it means the same
    if isinstance(queries, str):
        queries = [queries]
    if not isinstance(queries, list) or not queries:
        raise CatalogError(
            "bad_args", "search_many needs queries: [\"capability\", …]")
    if len(queries) > MANY_MAX_QUERIES:
        raise CatalogError(
            "bad_args",
            f"search_many takes at most {MANY_MAX_QUERIES} queries "
            f"(got {len(queries)}) — merge related ones")
    k = _clamp(limit_each, 10)
    per: dict[str, list[str]] = {}
    nodes: dict[str, dict[str, Any]] = {}
    no_match: list[str] = []
    for q in queries:
        q = str(q)
        hits = _dedupe(e for _, e in _rank(ctx, q, pack))[:k]
        if not hits:
            no_match.append(q)
        refs = []
        for e in hits:
            d = digest(e)
            nodes.setdefault(d["ref"], d)
            refs.append(d["ref"])
        per[q] = refs
    return {"queries": per, "nodes": nodes, "no_match": no_match}


def _find(ctx: Any, node_id: str) -> dict[str, Any] | None:
    return (sysnodes.get(node_id) or _store(ctx).get(node_id)
            or _store(ctx).get(node_id.split(":", 1)[-1]))


def _spec(node: dict[str, Any], include_code: bool) -> dict[str, Any]:
    """Full entry minus the script source — `code` rides along only on
    request (capped), with its size always reported."""
    e = copy.deepcopy(node)
    params = e.get("params")
    code = params.get("code") if isinstance(params, dict) else None
    if isinstance(code, str) and code:
        e["code_chars"] = len(code)
        if include_code:
            e["code"] = (code if len(code) <= CODE_MAX_CHARS
                         else code[:CODE_MAX_CHARS] + "\n# … truncated")
        del params["code"]
    return e


def get(ctx: Any, node_id: str = "", include_code: bool = False
        ) -> dict[str, Any]:
    node = _find(ctx, node_id)
    if node is None:
        raise KeyError(f"node not found: {node_id}")
    return _spec(node, include_code)


def get_many(ctx: Any, node_ids: list[str] | None = None,
             include_code: bool = False) -> dict[str, Any]:
    """Full specs for the nodes you've chosen — one round trip. Unknown
    ids come back in `missing` with the nearest catalog matches."""
    if not isinstance(node_ids, list) or not node_ids:
        raise CatalogError("bad_args",
                           "get_many needs node_ids: [\"ref\", …]")
    if len(node_ids) > GET_MANY_MAX:
        raise CatalogError(
            "bad_args",
            f"get_many takes at most {GET_MANY_MAX} ids (got "
            f"{len(node_ids)})")
    found: dict[str, Any] = {}
    missing: dict[str, Any] = {}
    for nid in node_ids:
        node = _find(ctx, str(nid))
        if node is None:
            missing[str(nid)] = nearest(ctx, str(nid))
        else:
            found[str(nid)] = _spec(node, include_code)
    return {"nodes": found, "missing": missing}


def nearest(ctx: Any, ref: str, n: int = 3) -> list[dict[str, str]]:
    """Closest catalog nodes to a (probably misspelled/hallucinated)
    ref — what an unknown-ref error offers instead of a dead end."""
    query = re.sub(r"[:_]+", " ", str(ref))
    out = []
    for _, e in _rank(ctx, query)[:n]:
        out.append({"ref": e.get("ref") or e.get("node_id"),
                    "title": e.get("title") or ""})
    return out


def list_nodes(ctx: Any, pack: str | None = None, limit: int = 40,
               offset: int = 0, detail: str = "compact"
               ) -> list[dict[str, Any]]:
    entries = _catalog(ctx)
    if pack:
        entries = [e for e in entries if e.get("pack") == pack]
    full = detail == "full"
    n = _clamp(limit, FULL_MAX if full else 100)
    try:
        off = max(0, int(offset))
    except (TypeError, ValueError):
        off = 0
    page = entries[off: off + n]
    return page if full else [digest(e) for e in page]


def by_pack(ctx: Any, pack: str | None = None,
            pack_id: str | None = None) -> dict[str, int] | list:
    """Pack → node-count map. Models often mean "the nodes IN pack X"
    instead — a pack arg (either spelling) returns that list."""
    want = pack or pack_id
    if want:
        return list_nodes(ctx, pack=str(want))
    counts: dict[str, int] = {}
    for e in _catalog(ctx):
        p = str(e.get("pack") or "local")
        counts[p] = counts.get(p, 0) + 1
    return dict(sorted(counts.items()))


OPS = {
    "search": search,
    "search_many": search_many,
    "get": get,
    "get_many": get_many,
    "list": list_nodes,
    "by_pack": by_pack,
}
