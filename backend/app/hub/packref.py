# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Runbook → required-packs resolution.

A runbook's pack nodes reference `custom:<node_id>` — the bare content
id, not a pack name — so installing a workflow means answering "which
published pack carries this node?". The answer is registry-global
(public reads need no auth), cached process-wide: 95 packs × a detail
fetch is a few seconds once, not per install click.

Failure posture: an unreachable registry yields an EMPTY index — the
bundle install still lands its files, just without pack auto-install
(never block the user's download on the registry being down).
"""

from __future__ import annotations

import json
import time
import urllib.request
from typing import Any

from ..core import endpoints

_TTL_S = 600  # registry churn is slow; installs are the freshness check
_cache: dict[str, Any] = {"at": 0.0, "map": {}}


def runbook_node_refs(files: list[dict[str, Any]]) -> set[str]:
    """custom:<node_id> refs across a bundle's runbook files. Anything
    unparseable contributes nothing — a broken runbook fails loudly at
    run time, not at download time."""
    refs: set[str] = set()
    for f in files:
        if not str(f.get("filename") or "").endswith(".runbook"):
            continue
        try:
            doc = json.loads(f.get("content") or "")
        except (TypeError, ValueError):
            continue
        for n in doc.get("nodes") or []:
            ref = str(n.get("ref") or "")
            if ref.startswith("custom:") and len(ref) > len("custom:"):
                refs.add(ref[len("custom:"):])
    return refs


def reverse_index(config: Any = None) -> dict[str, str]:
    """node_id → 'owner/name' pack id, cached. First build walks every
    public pack's detail (nodes are embedded there — the list endpoint
    doesn't carry them)."""
    now = time.monotonic()
    if now - _cache["at"] < _TTL_S:
        return _cache["map"]
    out: dict[str, str] = {}
    try:
        eps = endpoints.resolve(config)
        for base in eps.hub_candidates():
            try:
                # paginate — the registry caps limit (500 422s; 100 is
                # the ceiling today) and the catalog will outgrow one page
                packs = []
                for offset in range(0, 2000, 100):
                    listing = json.loads(urllib.request.urlopen(
                        f"{base}/v1/packages?limit=100&offset={offset}",
                        timeout=15).read())
                    page = listing.get("packages") or []
                    packs.extend(page)
                    if len(page) < 100:
                        break
                for p in packs:
                    pid = p.get("id")
                    if not pid:
                        continue
                    try:
                        detail = json.loads(urllib.request.urlopen(
                            f"{base}/v1/packages/{pid}", timeout=15).read())
                    except Exception:
                        continue  # one unreadable pack never blocks the rest
                    for n in detail.get("nodes") or []:
                        nid = n.get("node_id")
                        # first writer wins — duplicate node ids across
                        # packs are a registry smell, not a fatal error
                        if nid and nid not in out:
                            out[nid] = pid
                break  # a reachable registry answered — no fallback needed
            except Exception:
                continue  # transport failure → next candidate base
    except Exception:
        pass
    _cache.update(at=now, map=out)
    return out
