# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Seed the agent's knowledge graph with real fetched data.

Fetches live records from public providers (UniProt, STRING, KEGG,
Ensembl, Reactome) and runs them through the same extract→merge loop
the agent's `graph.ingest` op uses, writing the merged graph back to
the user's `agent.knowledge_graph` store so the Experiments →
Knowledge tab has real entities to render.

Run from the repo root:

    cd backend && uv run python ../scripts/seed-kg.py [user_dir]

`user_dir` defaults to the user's own data dir (~/.sorcery/users/<id>).
"""

from __future__ import annotations

import json
import sys
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))

from app.agent.extract import extract  # noqa: E402
from app.agent.graph import (  # noqa: E402
    DataSource, Edge, EdgeConfidence, EdgeType, KnowledgeGraph, Node,
    NodeType,
)
from app.core.store import Store  # noqa: E402

if len(sys.argv) < 2:
    raise SystemExit("usage: seed-kg.py <user_dir>")
USER_DIR = Path(sys.argv[1]).expanduser()

UA = {"User-Agent": "sorcery-studio-kg-seed/0.1",
      "Accept": "application/json,text/plain"}


def fetch(url: str) -> object:
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=20) as r:
        body = r.read()
        ctype = r.headers.get("content-type", "")
    if "json" in ctype or body[:1] in (b"{", b"["):
        return json.loads(body)
    return body.decode("utf-8", "replace")


# three disconnected clusters → the visualization shows three graphs:
# apoptosis (TP53), DNA repair (BRCA1), PARP inhibition (PARP1 — the
# protein behind the 7AAD session)
FETCHES: list[tuple[str, str]] = [
    # cluster 1 — apoptosis
    ("uniprot", "https://rest.uniprot.org/uniprotkb/P04637.json"),
    ("stringdb", "https://string-db.org/api/json/network"
                 "?identifiers=TP53&species=9606&limit=10"),
    ("kegg", "https://rest.kegg.jp/list/pathway/hsa"),
    # cluster 2 — DNA repair
    ("uniprot", "https://rest.uniprot.org/uniprotkb/P38398.json"),
    ("ensembl", "https://rest.ensembl.org/lookup/symbol/homo_sapiens/"
                "BRCA1?expand=1;content-type=application/json"),
    ("stringdb", "https://string-db.org/api/json/network"
                 "?identifiers=BRCA1&species=9606&limit=10"),
    # cluster 3 — PARP inhibition
    ("uniprot", "https://rest.uniprot.org/uniprotkb/P09874.json"),
    ("stringdb", "https://string-db.org/api/json/network"
                 "?identifiers=PARP1&species=9606&limit=10"),
    ("reactome", "https://reactome.org/ContentService/data/pathway/"
                 "R-HSA-73894/containedEvents"),
]


def apply_extraction(g: KnowledgeGraph, ext: dict) -> tuple[int, int]:
    nn = ne = 0
    for n in ext["nodes"]:
        if g.add_node(Node(
            id=n["id"], label=n["label"],
            node_type=NodeType(n.get("node_type", "other")),
            source=DataSource(n.get("source", "custom")),
            properties=n.get("properties"),
            xrefs=n.get("xrefs"),
        )):
            nn += 1
    for e in ext["edges"]:
        if g.add_edge(Edge(
            source=e["source"], target=e["target"],
            relation=EdgeType(e.get("relation", "related_to")),
            weight=float(e.get("weight") or 1.0),
            evidence=e.get("evidence"),
            confidence=EdgeConfidence(e.get("confidence", "extracted")),
            properties=e.get("properties"),
        )):
            ne += 1
    return nn, ne


def main() -> None:
    store = Store(USER_DIR)

    # same load-mutate-save discipline as catalog/graph._mutate
    def merge(current: dict | None) -> dict:
        g = (KnowledgeGraph.from_dict(current)
             if isinstance(current, dict) and current.get("nodes")
             else KnowledgeGraph(name="session-graph"))
        stats["before"] = (g.node_count, g.edge_count)
        for provider, url in FETCHES:
            try:
                data = fetch(url)
            except Exception as e:
                stats["fetches"].append(f"{provider} FAILED: {e}")
                continue
            ext = extract(provider, data)
            # containedEvents is a flat list — the extractor makes
            # nodes but no parent edges; wire each to the queried
            # pathway so the cluster isn't 400 orphans
            if provider == "reactome" and ext["nodes"]:
                parent = url.rsplit("/", 2)[-2]
                ext["nodes"].append({
                    "id": f"reactome:{parent}", "label": "DNA Repair",
                    "node_type": "pathway", "source": "reactome",
                    "properties": {"stId": parent},
                })
                for n in ext["nodes"]:
                    if n["id"] != f"reactome:{parent}":
                        ext["edges"].append({
                            "source": f"reactome:{parent}",
                            "target": n["id"], "relation": "has_part",
                            "confidence": "extracted",
                            "evidence": [f"reactome:{parent}"],
                        })
            nn, ne = apply_extraction(g, ext)
            stats["fetches"].append(
                f"{provider}: +{nn}n +{ne}e "
                f"(saw {len(ext['nodes'])}n {len(ext['edges'])}e)")
        return g.to_dict()

    stats: dict = {"fetches": []}
    store.update_setting_json("agent.knowledge_graph", merge)
    for line in stats["fetches"]:
        print(" ", line)
    print(f"before {stats['before']} → ", end="")
    g = KnowledgeGraph.from_dict(
        store.get_setting("agent.knowledge_graph"))
    print(f"after ({g.node_count} nodes, {g.edge_count} edges)")


if __name__ == "__main__":
    main()
