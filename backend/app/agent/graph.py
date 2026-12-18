# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Typed entity graph for the agent — stdlib + lazy networkx.

The agent accumulates biological entities (genes, proteins, pathways,
compounds, diseases...) as a directed labelled multigraph it can then
reason over: neighbours, paths, neighbourhoods, communities, diffs.
Builders are deliberately absent — provider records are parsed by
`extract.py` into plain dicts and merged through the catalog's
`graph.ingest` op.

Vocabulary (the serialized contract — stored JSON uses these values):
  NodeType      — entity classes (gene, protein, pathway, ...)
  EdgeType      — relation labels (is_a, part_of, interacts_with, ...)
  EdgeConfidence — honesty tier: extracted (seen in a record),
                   inferred (deduced), ambiguous (needs review)
  DataSource    — provenance tag per node/edge

Edges keyed by (source, target, relation) — parallel relations between
the same pair coexist; re-adding the same triple is a no-op. The graph
persists per user as a plain dict under `agent.knowledge_graph`.
"""

from __future__ import annotations

import json
import logging
from collections import deque
from dataclasses import dataclass, field, replace
from enum import Enum
from typing import Any, Callable, Iterable, Iterator, Optional

logger = logging.getLogger(__name__)


class NodeType(str, Enum):
    GENE = "gene"
    PROTEIN = "protein"
    VARIANT = "variant"
    STRUCTURE = "structure"
    REACTION = "reaction"
    PATHWAY = "pathway"
    GO_TERM = "go_term"
    COMPOUND = "compound"
    DRUG = "drug"
    DISEASE = "disease"
    PHENOTYPE = "phenotype"
    ORGANISM = "organism"
    STUDY = "study"
    PAPER = "paper"
    INTERACTION = "interaction"
    MODULE = "module"
    SCOPE = "scope"
    RULE = "rule"
    HABIT = "habit"
    OTHER = "other"


class EdgeType(str, Enum):
    IS_A = "is_a"
    SAME_AS = "same_as"
    XREF = "xref"
    PART_OF = "part_of"
    HAS_PART = "has_part"
    PARTICIPATES_IN = "participates_in"
    HAS_PARTICIPANT = "has_participant"
    ENCODES = "encodes"
    TRANSCRIBES = "transcribes"
    TRANSLATES = "translates"
    REGULATES = "regulates"
    POSITIVELY_REGULATES = "positively_regulates"
    NEGATIVELY_REGULATES = "negatively_regulates"
    CATALYZES = "catalyzes"
    PRODUCES = "produces"
    CONSUMES = "consumes"
    INTERACTS_WITH = "interacts_with"
    ASSOCIATED_WITH = "associated_with"
    RELATED_TO = "related_to"
    TARGETS = "targets"
    CAUSES = "causes"
    TREATS = "treats"
    APPLIES_TO = "applies_to"
    SUPERSEDES = "supersedes"
    OTHER = "other"


class EdgeConfidence(str, Enum):
    """Honesty tiering for a relationship — an edge parsed out of a
    fetched record is not the same as one the model guessed."""
    EXTRACTED = "extracted"
    AMBIGUOUS = "ambiguous"
    INFERRED = "inferred"


class DataSource(str, Enum):
    KEGG = "kegg"
    GENE_ONTOLOGY = "gene_ontology"
    REACTOME = "reactome"
    QUICKGO = "quickgo"
    UNIPROT = "uniprot"
    ENSEMBL = "ensembl"
    STRING = "string"
    HGNC = "hgnc"
    DISEASE_ONTOLOGY = "disease_ontology"
    CLINVAR = "clinvar"
    PUBMED = "pubmed"
    CBIOPORTAL = "cbioportal"
    GNOMAD = "gnomad"
    PUBCHEM = "pubchem"
    CHEMBL = "chembl"
    PDB = "pdb"
    ALPHAFOLD = "alphafold"
    DBSNP = "dbsnp"
    GWAS_CATALOG = "gwas_catalog"
    MONARCH = "monarch"
    CLINICALTRIALS = "clinicaltrials"
    OPENFDA = "openfda"
    DAILYMED = "dailymed"
    GEO = "geo"
    ENCODE = "encode"
    INTERPRO = "interpro"
    OPENTARGET = "opentarget"
    EMDB = "emdb"
    PBDB = "pbdb"
    PDBE = "pdbe"
    PRIDE = "pride"
    JASPAR = "jaspar"
    IUCN = "iucn"
    MPD = "mpd"
    REMAP = "remap"
    UCSC = "ucsc"
    UNICHEM = "unichem"
    WORMS = "worms"
    GTOPDB = "gtopdb"
    USER = "user"
    CUSTOM = "custom"


def _coerce_props(value: Any) -> dict[str, Any]:
    """Normalize whatever caller handed us into a plain dict.

    properties may arrive as a dict, a frozenset/set of key/value
    pairs, or any iterable of pairs — the stored form is always a
    mutable dict."""
    match value:
        case None | dict() if not value:
            return {}
        case dict():
            return dict(value)
        case _:
            return dict(list(value))


def _coerce_set(value: Any) -> set[str]:
    """None / str-iterable → set (empty on falsy)."""
    return set(value) if value else set()


@dataclass
class Node:
    """A single entity; `id` is identity, all else is annotation."""
    id: str
    label: str
    node_type: NodeType = NodeType.OTHER
    source: DataSource = DataSource.CUSTOM
    properties: Any = field(default_factory=dict)
    xrefs: Any = field(default_factory=set)

    def __post_init__(self) -> None:
        self.node_type = NodeType(self.node_type)
        self.source = DataSource(self.source)
        self.properties = _coerce_props(self.properties)
        self.xrefs = _coerce_set(self.xrefs)

    def __hash__(self) -> int:
        return hash(self.id)

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Node) and other.id == self.id

    def get_property(self, key: str, default: Any = None) -> Any:
        return self.properties.get(key, default)

    def get_properties_dict(self) -> dict[str, Any]:
        return dict(self.properties)

    def with_properties(self, **kwargs: Any) -> "Node":
        merged = {**self.properties, **kwargs}
        return replace(self, properties=merged)

    def with_xrefs(self, *xrefs: str) -> "Node":
        return replace(self, xrefs=self.xrefs | set(xrefs))

    def to_dict(self) -> dict[str, Any]:
        result = {
            "id": self.id,
            "label": self.label,
            "node_type": self.node_type.value,
            "source": self.source.value,
            "properties": dict(self.properties),
            "xrefs": sorted(self.xrefs),
        }
        return result

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "Node":
        node_id = data["id"]
        label = data.get("label") or node_id
        return cls(
            id=node_id,
            label=label,
            node_type=data.get("node_type", "other"),
            source=data.get("source", "custom"),
            properties=data.get("properties"),
            xrefs=data.get("xrefs"),
        )


@dataclass
class Edge:
    """A directed relationship; identity is the (src, dst, rel) triple."""
    source: str
    target: str
    relation: EdgeType = EdgeType.RELATED_TO
    weight: float = 1.0
    evidence: Any = field(default_factory=set)
    confidence: EdgeConfidence = EdgeConfidence.INFERRED
    properties: Any = field(default_factory=dict)

    def __post_init__(self) -> None:
        self.relation = EdgeType(self.relation)
        self.evidence = _coerce_set(self.evidence)
        self.confidence = EdgeConfidence(self.confidence)
        self.properties = _coerce_props(self.properties)

    @property
    def key(self) -> tuple[str, str, str]:
        return (self.source, self.target, self.relation.value)

    def __hash__(self) -> int:
        return hash(self.key)

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Edge) and other.key == self.key

    def get_property(self, key: str, default: Any = None) -> Any:
        return self.properties.get(key, default)

    def get_properties_dict(self) -> dict[str, Any]:
        return dict(self.properties)

    def with_properties(self, **kwargs: Any) -> "Edge":
        merged = {**self.properties, **kwargs}
        return replace(self, properties=merged)

    def with_evidence(self, *evidence: str) -> "Edge":
        # attaching evidence promotes an edge out of the inferred tier
        return replace(
            self,
            evidence=self.evidence | set(evidence),
            confidence=EdgeConfidence.EXTRACTED,
        )

    def to_dict(self) -> dict[str, Any]:
        result = {
            "source": self.source,
            "target": self.target,
            "relation": self.relation.value,
            "weight": self.weight,
            "evidence": sorted(self.evidence),
            "confidence": self.confidence.value,
            "properties": dict(self.properties),
        }
        return result

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "Edge":
        # older rows predate the confidence field: an edge carrying
        # evidence was extracted; one without is inferred
        confidence = data.get("confidence")
        if confidence is None:
            confidence = "extracted" if data.get("evidence") else "inferred"
        return cls(
            source=data["source"],
            target=data["target"],
            relation=data.get("relation", "related_to"),
            weight=data.get("weight", 1.0),
            evidence=data.get("evidence"),
            confidence=confidence,
            properties=data.get("properties"),
        )


def _nx() -> Any:
    """Lazy networkx import — analysis ops only; a missing dep fails
    with a clear error instead of an import-time crash."""
    try:
        import networkx as nx
    except ImportError:
        raise ImportError("networkx is required for graph analysis")
    return nx


class KnowledgeGraph:
    """Directed labelled multigraph over biological entities.

    Storage: nodes keyed by id; edges keyed by (source, target,
    relation) with out/in adjacency lists of edge keys for O(degree)
    neighbourhood queries.
    """

    def __init__(
        self,
        name: str = "KnowledgeGraph",
        description: Optional[str] = None,
        source: DataSource = DataSource.CUSTOM,
    ) -> None:
        self.name = name
        self.description = description
        self.source = DataSource(source)
        self._n: dict[str, Node] = {}
        self._e: dict[tuple[str, str, str], Edge] = {}
        self._out: dict[str, set[tuple[str, str, str]]] = {}
        self._in: dict[str, set[tuple[str, str, str]]] = {}

    # -- dunder / views --------------------------------------------------------

    def __len__(self) -> int:
        return len(self._n)

    def __contains__(self, node_id: str) -> bool:
        return node_id in self._n

    def __iter__(self) -> Iterator[Node]:
        return iter(self._n.values())

    def __repr__(self) -> str:
        return (f"KnowledgeGraph(name={self.name!r}, "
                f"nodes={self.node_count}, edges={self.edge_count})")

    @property
    def nodes(self) -> list[Node]:
        return list(self._n.values())

    @property
    def edges(self) -> list[Edge]:
        return list(self._e.values())

    @property
    def node_count(self) -> int:
        return len(self._n)

    @property
    def edge_count(self) -> int:
        return len(self._e)

    # -- mutation ---------------------------------------------------------------

    def add_node(self, node: Node) -> bool:
        """False if the id already exists — nodes never silently
        merge; enrich via with_properties explicitly."""
        if node.id in self._n:
            return False
        self._n[node.id] = node
        self._out[node.id] = set()
        self._in[node.id] = set()
        return True

    def add_nodes(self, nodes: Iterable[Node]) -> int:
        added = 0
        for n in nodes:
            added += 1 if self.add_node(n) else 0
        return added

    def get_node(self, node_id: str) -> Optional[Node]:
        return self._n.get(node_id)

    def has_node(self, node_id: str) -> bool:
        return node_id in self._n

    def remove_node(self, node_id: str) -> bool:
        if node_id not in self._n:
            return False
        incident = list(self._out.get(node_id, ())) + list(self._in.get(node_id, ()))
        for key in incident:
            self._drop_edge_key(key)
        del self._n[node_id]
        self._out.pop(node_id, None)
        self._in.pop(node_id, None)
        return True

    def add_edge(self, edge: Edge) -> bool:
        """False on duplicate triple or a dangling endpoint — edges
        can't reference nodes that were never added."""
        if edge.key in self._e:
            return False
        if edge.source not in self._n or edge.target not in self._n:
            return False
        self._e[edge.key] = edge
        self._out[edge.source].add(edge.key)
        self._in[edge.target].add(edge.key)
        return True

    def add_edges(self, edges: Iterable[Edge]) -> int:
        added = 0
        for e in edges:
            added += 1 if self.add_edge(e) else 0
        return added

    def _drop_edge_key(self, key: tuple[str, str, str]) -> None:
        edge = self._e.pop(key, None)
        if edge is None:
            return
        self._out.get(edge.source, set()).discard(key)
        self._in.get(edge.target, set()).discard(key)

    def get_edge(self, source: str, target: str,
                 relation: Optional[EdgeType] = None) -> Optional[Edge]:
        for key in self._out.get(source, ()):
            e = self._e[key]
            if e.target != target:
                continue
            if relation is not None and e.relation != relation:
                continue
            return e
        return None

    def has_edge(self, source: str, target: str,
                 relation: Optional[EdgeType] = None) -> bool:
        return self.get_edge(source, target, relation) is not None

    def remove_edge(self, edge: Edge) -> bool:
        if edge.key not in self._e:
            return False
        self._drop_edge_key(edge.key)
        return True

    # -- adjacency ----------------------------------------------------------------

    def _edges_of(self, keys: Iterable[tuple[str, str, str]]) -> list[Edge]:
        return [self._e[k] for k in keys if k in self._e]

    def get_outgoing_edges(self, node_id: str) -> list[Edge]:
        return self._edges_of(self._out.get(node_id, ()))

    def get_incoming_edges(self, node_id: str) -> list[Edge]:
        return self._edges_of(self._in.get(node_id, ()))

    def get_neighbors(self, node_id: str, direction: str = "both") -> list[str]:
        neighbors: set[str] = set()
        if direction in ("outgoing", "both"):
            neighbors |= {
                self._e[k].target
                for k in self._out.get(node_id, ()) if k in self._e
            }
        if direction in ("incoming", "both"):
            neighbors |= {
                self._e[k].source
                for k in self._in.get(node_id, ()) if k in self._e
            }
        return list(neighbors)

    # -- filtering ------------------------------------------------------------------

    def filter_nodes(
        self,
        predicate: Optional[Callable[[Node], bool]] = None,
        node_type: Optional[NodeType] = None,
        source: Optional[DataSource] = None,
    ) -> list[Node]:
        def keep(n: Node) -> bool:
            if node_type is not None and n.node_type != node_type:
                return False
            if source is not None and n.source != source:
                return False
            return predicate is None or predicate(n)
        return [n for n in self._n.values() if keep(n)]

    def filter_edges(
        self,
        predicate: Optional[Callable[[Edge], bool]] = None,
        relation: Optional[EdgeType] = None,
        min_weight: Optional[float] = None,
    ) -> list[Edge]:
        def keep(e: Edge) -> bool:
            if relation is not None and e.relation != relation:
                return False
            if min_weight is not None and e.weight < min_weight:
                return False
            return predicate is None or predicate(e)
        return [e for e in self._e.values() if keep(e)]

    def get_nodes_by_type(self, node_type: NodeType) -> list[Node]:
        return self.filter_nodes(node_type=node_type)

    def get_edges_by_relation(self, relation: EdgeType) -> list[Edge]:
        return self.filter_edges(relation=relation)

    # -- subgraphs / traversal ----------------------------------------------------

    def subgraph(self, node_ids: set[str]) -> "KnowledgeGraph":
        """Induced subgraph on the given ids (edges kept only when both
        endpoints are inside)."""
        sg = KnowledgeGraph(
            name=f"{self.name}_subgraph",
            description=f"Subgraph of {self.name}",
            source=self.source,
        )
        for nid in node_ids:
            node = self._n.get(nid)
            if node is not None:
                sg.add_node(node)
        for e in self._e.values():
            if e.source in node_ids and e.target in node_ids:
                sg.add_edge(e)
        return sg

    induced_subgraph = subgraph

    def neighborhood(self, node_id: str, radius: int = 1) -> "KnowledgeGraph":
        """k-hop ego network — BFS frontier expansion."""
        if node_id not in self._n:
            return KnowledgeGraph(name=f"{self.name}_empty")
        seen = {node_id}
        frontier = deque([node_id])
        depth = 0
        while frontier and depth < radius:
            for _ in range(len(frontier)):
                seen.update(self.get_neighbors(frontier.popleft()))
            depth += 1
        return self.subgraph(seen)

    def find_paths(self, source: str, target: str,
                   max_depth: int = 5,
                   max_paths: int = 100) -> list[list[str]]:
        """Simple DIRECTED paths source→target within max_depth —
        iterative DFS, capped at max_paths so dense graphs can't blow
        the enumeration up exponentially."""
        if source not in self._n or target not in self._n:
            return []
        if source == target:
            return [[source]]
        found: list[list[str]] = []
        stack: list[tuple[str, list[str]]] = [(source, [source])]
        while stack and len(found) < max_paths:
            current, path = stack.pop()
            if len(path) > max_depth:
                continue
            for nxt in self.get_neighbors(current, direction="outgoing"):
                if nxt == target:
                    found.append(path + [nxt])
                    if len(found) >= max_paths:
                        break
                elif nxt not in path and len(path) < max_depth:
                    stack.append((nxt, path + [nxt]))
        return found

    # -- merge ----------------------------------------------------------------------

    def update(self, other: "KnowledgeGraph") -> int:
        """Absorb another graph in place; returns rows actually added
        (dupes are no-ops, so this is the merge count that matters)."""
        nodes_added = self.add_nodes(other.nodes)
        edges_added = self.add_edges(other.edges)
        return nodes_added + edges_added

    def merge(self, other: "KnowledgeGraph") -> "KnowledgeGraph":
        merged = KnowledgeGraph(
            name=f"{self.name}+{other.name}",
            description=f"Merged graph from {self.name} and {other.name}",
            source=self.source,
        )
        for g in (self, other):
            merged.update(g)
        return merged

    # -- stats ---------------------------------------------------------------------

    def get_node_type_counts(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        for n in self._n.values():
            key = n.node_type.value
            counts[key] = counts.get(key, 0) + 1
        return counts

    def get_edge_type_counts(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        for e in self._e.values():
            key = e.relation.value
            counts[key] = counts.get(key, 0) + 1
        return counts

    def get_degree(self, node_id: str, direction: str = "both") -> int:
        if node_id not in self._n:
            return 0
        if direction == "outgoing":
            return len(self._out.get(node_id, ()))
        if direction == "incoming":
            return len(self._in.get(node_id, ()))
        return len(self._out.get(node_id, set()) | self._in.get(node_id, set()))

    def get_top_nodes(self, n: int = 10) -> list[tuple[str, int]]:
        """Highest-degree ids first — hub detection."""
        by_degree = ((nid, self.get_degree(nid)) for nid in self._n)
        ranked = sorted(by_degree, key=lambda kv: kv[1], reverse=True)
        return ranked[:n]

    def summary(self) -> str:
        lines = [f"KnowledgeGraph: {self.name}"]
        if self.description:
            lines.append(f"Description: {self.description}")
        lines += [f"Nodes: {self.node_count}", f"Edges: {self.edge_count}"]
        for title, counts in (("Node types", self.get_node_type_counts()),
                              ("Edge types", self.get_edge_type_counts())):
            if counts:
                lines.append(f"\n{title}:")
                for k, c in sorted(counts.items(), key=lambda kv: -kv[1]):
                    lines.append(f"  {k}: {c}")
        return "\n".join(lines)

    # -- serialization ----------------------------------------------------------------

    def to_dict(self) -> dict[str, Any]:
        """Full state as plain data — the shape persisted under
        agent.knowledge_graph and fed back to from_dict."""
        payload = {"name": self.name, "description": self.description,
                   "source": self.source.value}
        payload["nodes"] = [n.to_dict() for n in self._n.values()]
        payload["edges"] = [e.to_dict() for e in self._e.values()]
        return payload

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "KnowledgeGraph":
        g = cls(
            name=data.get("name", "KnowledgeGraph"),
            description=data.get("description"),
            source=data.get("source", "custom"),
        )
        for raw in data.get("nodes", []):
            g.add_node(Node.from_dict(raw))
        for raw in data.get("edges", []):
            g.add_edge(Edge.from_dict(raw))
        return g

    def to_json(self, indent: int = 2) -> str:
        return json.dumps(self.to_dict(), indent=indent, default=str)

    def to_cytoscape(self) -> dict[str, Any]:
        """Cytoscape.js element list for canvas rendering."""
        elements: list[dict[str, Any]] = []
        for n in self._n.values():
            node_data = {"id": n.id, "label": n.label,
                         "type": n.node_type.value, "source": n.source.value}
            node_data.update(n.properties)
            elements.append({"data": node_data})
        for e in self._e.values():
            edge_data = {
                "id": f"{e.source}->{e.target}:{e.relation.value}",
                "source": e.source, "target": e.target,
                "relation": e.relation.value, "weight": e.weight,
                "confidence": e.confidence.value,
                "evidence": sorted(e.evidence),
            }
            edge_data.update(e.properties)
            elements.append({"data": edge_data})
        return {"elements": elements}

    def to_networkx(self) -> Any:
        nx = _nx()
        g = nx.DiGraph()
        for n in self._n.values():
            attrs = {"label": n.label, "type": n.node_type.value,
                     "source": n.source.value}
            attrs.update(n.properties)
            g.add_node(n.id, **attrs)
        for e in self._e.values():
            attrs = {"relation": e.relation.value, "weight": e.weight,
                     "confidence": e.confidence.value}
            attrs.update(e.properties)
            g.add_edge(e.source, e.target, **attrs)
        return g

    # -- analysis ---------------------------------------------------------------------

    def communities(self) -> dict[str, list[str]]:
        """Greedy-modularity clusters — 'belongs-with' is undirected,
        so the projection drops direction."""
        nx = _nx()
        g = self.to_networkx().to_undirected()
        if g.number_of_nodes() == 0:
            return {}
        out: dict[str, list[str]] = {}
        for i, members in enumerate(
                nx.community.greedy_modularity_communities(g)):
            out[f"c{i}"] = sorted(members)
        return out

    def hubs(self, n: int = 10) -> list[dict[str, Any]]:
        """Most-connected entities — where answers and merge collisions
        concentrate."""
        result = []
        for nid, deg in self.get_top_nodes(n):
            node = self._n[nid]
            result.append({"id": nid, "label": node.label,
                           "type": node.node_type.value, "degree": deg})
        return result

    def surprising_edges(self) -> list[dict[str, Any]]:
        """Edges crossing community boundaries — unexpected links are
        where novel biology (and inference errors) hide."""
        owner: dict[str, str] = {}
        for cid, members in self.communities().items():
            for nid in members:
                owner[nid] = cid
        result = []
        for e in self._e.values():
            if e.source not in owner or e.target not in owner:
                continue
            if owner[e.source] == owner[e.target]:
                continue
            result.append({
                "source": e.source, "target": e.target,
                "relation": e.relation.value,
                "confidence": e.confidence.value,
                "communities": [owner[e.source], owner[e.target]],
            })
        return result

    def diff(self, other: "KnowledgeGraph") -> dict[str, Any]:
        """Set difference of node ids and edge triples — 'what changed'
        between two snapshots of the knowledge base."""
        def pack(keys):
            return [{"source": s, "target": t, "relation": r}
                    for s, t, r in sorted(keys)]
        return {
            "nodes_added": sorted(set(self._n) - set(other._n)),
            "nodes_removed": sorted(set(other._n) - set(self._n)),
            "edges_added": pack(set(self._e) - set(other._e)),
            "edges_removed": pack(set(other._e) - set(self._e)),
        }
