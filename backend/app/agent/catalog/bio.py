# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=bio — the bio-database schema catalog.

What each external database offers: base URLs, endpoints, sub-databases,
parameters — the knowledge the agent needs to construct bio_fetch
calls correctly. This is *schema* data (shipped as JSON under
catalog/schema/), not live data — fetching is `bio_fetch`'s job when
that tool lands; this db answers "what can I query and how".
"""

from __future__ import annotations

import json
from functools import lru_cache
from importlib import resources
from typing import Any


@lru_cache(maxsize=None)
def _names() -> list[str]:
    root = resources.files("app.agent.catalog").joinpath("schema")
    return sorted(p.name.removesuffix(".json")
                  for p in root.iterdir() if p.name.endswith(".json"))


# natural names a model plausibly sends for a cataloged provider
_ALIASES = {"string": "stringdb", "string_db": "stringdb",
            "rcsb_pdb": "pdb", "protein_data_bank": "pdb",
            "pdb_download": "pdb_files", "open_targets": "opentarget",
            "opentargets": "opentarget", "gnomad_browser": "gnomad",
            "guide_to_pharmacology": "gtopdb", "iuphar": "gtopdb",
            "ebi_uniprot": "uniprot"}


@lru_cache(maxsize=None)
def _schema(name: str) -> dict[str, Any]:
    path = resources.files("app.agent.catalog").joinpath(
        f"schema/{name}.json")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        if canon := _ALIASES.get(name):
            return _schema(canon)
        raise KeyError(
            f"unknown bio database '{name}' — available: {_names()}")


def list_dbs(ctx: Any) -> list[dict[str, Any]]:
    """Every schema'd database: name + endpoint count + note line.
    NOT named `list` — the builtin must stay callable in this module
    (endpoints() builds a real list with it)."""
    out = []
    for n in _names():
        s = _schema(n)
        out.append({
            "db": n,
            "base_url": s.get("base_url"),
            "endpoints": len(s.get("endpoints") or []),
            "note": str(s.get("note") or "")[:120],
        })
    return out


def get(ctx: Any, db: str = "") -> dict[str, Any]:
    """Full schema for one database — endpoints, params, notes."""
    return {"db": db, **_schema(db)}


def endpoints(ctx: Any, db: str = "") -> list[str]:
    return list(_schema(db).get("endpoints") or [])


def search(ctx: Any, query: str = "") -> list[dict[str, Any]]:
    """Name/note match across the catalog — 'which db has pathways'."""
    q = (query or "").lower()
    if not q:
        return list_dbs(ctx)
    hits = []
    for n in _names():
        s = _schema(n)
        hay = f"{n} {s.get('note','')} {' '.join(s.get('databases') or [])}".lower()
        if q in hay:
            hits.append({"db": n, "base_url": s.get("base_url"),
                         "note": str(s.get("note") or "")[:120]})
    return hits


OPS = {
    "list": list_dbs,
    "get": get,
    "endpoints": endpoints,
    "search": search,
}
