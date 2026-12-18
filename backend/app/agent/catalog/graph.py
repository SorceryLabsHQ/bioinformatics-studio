# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=graph — the agent's knowledge graph, persisted per user.

Backed by agent.graph.KnowledgeGraph serialized under the
`agent.knowledge_graph` setting — the agent builds entity graphs
(genes, proteins, pathways) from fetch results and reasons over them:
neighbors, paths, merges. Mutations go through ops here, never direct
store edits, so provenance (source per node/edge) survives.
"""

from __future__ import annotations

import re
import time
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

from ..graph import (
    _nx,
    DataSource, Edge, EdgeConfidence, EdgeType, KnowledgeGraph, Node,
    NodeType)
from . import CatalogError

KEY = "agent.knowledge_graph"
INDEX_KEY = "agent.knowledge_graph_index"
MAIN = "main"
MAIN_TITLE = "Main knowledge graph"
PROFILE = "profile"   # reserved: the user-profile graph (db=profile)

# The graph an op addresses. The default graph keeps its historical
# setting key (`agent.knowledge_graph`); named graphs live beside it as
# `agent.knowledge_graph.<id>` with a title index. dispatch scopes this
# per call so every op stays a plain (ctx, ...) function.
_ACTIVE: ContextVar[str] = ContextVar("kg_active", default=MAIN)


ALL = "*"  # search/overlap/list scope: every graph at once


@contextmanager
def use_graph(graph_id: str | None):
    tok = _ACTIVE.set(ALL if graph_id == ALL else norm_id(graph_id))
    try:
        yield
    finally:
        _ACTIVE.reset(tok)


def norm_id(graph_id: Any) -> str:
    s = re.sub(r"[^a-z0-9_-]+", "-", str(graph_id or "").strip().lower()).strip("-")
    return s[:48] or MAIN


def key_for(graph_id: Any) -> str:
    gid = norm_id(graph_id)
    return KEY if gid == MAIN else f"{KEY}.{gid}"


def _index(store: Any) -> dict[str, dict[str, Any]]:
    idx = store.get_setting(INDEX_KEY)
    return idx if isinstance(idx, dict) else {}


def _register(store: Any, gid: str, title: str,
              meta: dict[str, Any] | None = None) -> None:
    if gid == MAIN:
        return

    def apply(cur: dict | None) -> dict:
        cur = dict(cur) if isinstance(cur, dict) else {}
        cur.setdefault(gid, {"title": title, "created_at": time.time(),
                             **(meta or {})})
        return cur

    store.update_setting_json(INDEX_KEY, apply)


def _blank(store: Any, gid: str) -> KnowledgeGraph:
    title = (_index(store).get(gid) or {}).get("title") or gid
    return KnowledgeGraph(name=MAIN_TITLE if gid == MAIN else title)


def load_graph(store: Any, graph_id: Any = MAIN) -> KnowledgeGraph:
    gid = norm_id(graph_id)
    data = store.get_setting(key_for(gid))
    if isinstance(data, dict) and data.get("nodes"):
        g = KnowledgeGraph.from_dict(data)
        if gid == MAIN and g.name in ("", "session-graph"):
            g.name = MAIN_TITLE
        return g
    return _blank(store, gid)


def list_graphs(store: Any) -> list[dict[str, Any]]:
    """Every graph the agent has built — default first (only when it has
    content), then named graphs newest first."""
    out: list[dict[str, Any]] = []
    main = load_graph(store, MAIN)
    if main.node_count:
        out.append({"id": MAIN, "title": main.name,
                    "nodes": main.node_count, "edges": main.edge_count})
    for gid, meta in sorted(_index(store).items(),
                            key=lambda kv: -float(kv[1].get("created_at", 0))):
        g = load_graph(store, gid)
        row = {"id": gid, "title": meta.get("title") or gid,
               "nodes": g.node_count, "edges": g.edge_count}
        if meta.get("kind"):
            row["kind"] = meta["kind"]
            row["members"] = list(meta.get("members") or [])
        if meta.get("system"):
            row["system"] = True   # backend-only — UIs hide it
        out.append(row)
    return out


def _single(what: str = "this op") -> str:
    gid = _ACTIVE.get()
    if gid == ALL:
        raise CatalogError(
            "bad_args",
            f"graph_id='*' (all graphs) only works with search, overlap "
            f"and list — {what} needs one graph_id")
    return gid


def _load(ctx: Any) -> KnowledgeGraph:
    return load_graph(ctx.store, _single())


def _mutate(ctx: Any, fn) -> Any:
    """load-mutate-save under the store lock — two sessions editing
    the graph can't lose each other's nodes."""
    out: dict[str, Any] = {}
    gid = _single()
    if gid == PROFILE:
        raise CatalogError(
            "bad_args", "graph 'profile' holds the user's rules/habits — "
            "write it through db=profile (add_rule / observe)")
    _register(ctx.store, gid, gid)

    def apply(current: dict | None) -> dict:
        g = (KnowledgeGraph.from_dict(current)
             if isinstance(current, dict) and current.get("nodes")
             else _blank(ctx.store, gid))
        out["result"] = fn(g)
        return g.to_dict()

    ctx.store.update_setting_json(key_for(gid), apply)
    return out.get("result")


def _evidence(v: Any) -> frozenset[str]:
    """evidence arrives as a list OR a bare string — frozenset("PMID:1")
    would explode it into characters."""
    if not v:
        return frozenset()
    if isinstance(v, str):
        return frozenset([v])
    return frozenset(str(x) for x in v)


_EDGE_KEYS = {"source", "target", "relation", "weight", "evidence",
              "confidence", "properties"}
_EDGE_ALIAS = {"type": "relation", "relation_type": "relation",
               "predicate": "relation", "rel": "relation",
               "from": "source", "to": "target", "src": "source",
               "dst": "target", "score": "weight"}
_NODE_KEYS = {"id", "label", "node_type", "source", "properties", "xrefs"}
_NODE_ALIAS = {"type": "node_type", "kind": "node_type", "name": "label"}


def _strict(d: dict[str, Any], keys: set[str], alias: dict[str, str],
            what: str) -> dict[str, Any]:
    """Unknown keys are an error, never a silent default — an edge sent
    as {type:'positively_regulates'} used to land as related_to."""
    out = dict(d)
    for k in list(out):
        if k not in keys and k in alias and alias[k] not in out:
            out[alias[k]] = out.pop(k)
    bad = sorted(set(out) - keys)
    if bad:
        raise CatalogError(
            "bad_args", f"unknown {what} field(s) {bad} — valid: "
            f"{sorted(keys)} (extra data goes in properties)")
    return out


_NODE_EXAMPLE = (
    '{"node":{"id":"gene:BRCA1","label":"BRCA1","node_type":"gene",'
    '"source":"uniprot","properties":{…}}}')
_EDGE_EXAMPLE = (
    '{"edge":{"source":"gene:BRCA1","target":"disease:breast_cancer",'
    '"relation":"associated_with","confidence":"inferred"}}')


def _node(d: dict[str, Any]) -> Node:
    if not isinstance(d, dict):
        raise CatalogError("bad_args",
                           f"node must be a dict — e.g. {_NODE_EXAMPLE}")
    try:
        d = _strict(d, _NODE_KEYS, _NODE_ALIAS, "node")
        return Node(
            id=str(d["id"]),
            label=str(d.get("label") or d["id"]),
            node_type=_enum(NodeType, d.get("node_type"), NodeType.OTHER),
            source=_enum(DataSource, d.get("source"), DataSource.CUSTOM),
            # a plain dict — _as_props normalizes; frozenset(items)
            # dies on unhashable values (list/dict properties)
            properties=dict(d.get("properties") or {}),
            xrefs=frozenset(d.get("xrefs") or []),
        )
    except KeyError as e:
        raise CatalogError(
            "bad_args", f"node missing {e} — e.g. {_NODE_EXAMPLE}")
    except ValueError as e:
        raise CatalogError("bad_args", str(e))


def _edge(d: dict[str, Any]) -> Edge:
    if not isinstance(d, dict):
        raise CatalogError("bad_args",
                           f"edge must be a dict — e.g. {_EDGE_EXAMPLE}")
    try:
        d = _strict(d, _EDGE_KEYS, _EDGE_ALIAS, "edge")
        evidence = _evidence(d.get("evidence"))
        # no explicit confidence? evidence implies extracted
        conf = _enum(EdgeConfidence, d.get("confidence"),
                     EdgeConfidence.EXTRACTED if evidence
                     else EdgeConfidence.INFERRED)
        return Edge(
            source=str(d["source"]), target=str(d["target"]),
            relation=_enum(EdgeType, d.get("relation"),
                           EdgeType.RELATED_TO),
            weight=float(d.get("weight", 1.0)),
            evidence=evidence, confidence=conf,
            properties=dict(d.get("properties") or {}),
        )
    except KeyError as e:
        raise CatalogError(
            "bad_args", f"edge missing {e} — e.g. {_EDGE_EXAMPLE}")
    except ValueError as e:
        raise CatalogError("bad_args", str(e))


def _enum(cls: Any, v: Any, default: Any) -> Any:
    if v in (None, ""):
        return default
    try:
        return cls(str(v))
    except ValueError:
        raise ValueError(
            f"unknown {cls.__name__} '{v}' — valid: {[e.value for e in cls]}")


# -- reads ------------------------------------------------------------------

def stats(ctx: Any) -> dict[str, Any]:
    g = _load(ctx)
    return {"name": g.name, "nodes": g.node_count,
            "edges": g.edge_count,
            "node_types": g.get_node_type_counts(),
            "edge_types": g.get_edge_type_counts()}


def get(ctx: Any, node_id: str = "") -> dict[str, Any]:
    n = _load(ctx).get_node(node_id)
    if n is None:
        raise KeyError(f"graph node not found: {node_id}")
    return n.to_dict()


def _alias(g: KnowledgeGraph, nid: str) -> str:
    """An id that no longer exists may be an alias of a resolved
    entity (resolve_entities folded gene:TP53 into uniprot:P04637) —
    follow it instead of failing or silently dropping the write."""
    if g.has_node(nid):
        return nid
    for n in g.nodes:
        if nid in (n.properties.get("aliases") or ()) or nid in n.xrefs:
            return n.id
    return nid


def _seeds(g: KnowledgeGraph, node_id: str,
           node_ids: Any) -> list[str]:
    """The id list an adjacency op works over — singular and plural
    params merge; a missing node lists near matches, not a bare 404."""
    ids = ([str(node_id)] if node_id else []) + \
        [str(i) for i in (node_ids or [])]
    if not ids:
        raise CatalogError(
            "bad_args", "needs node_id (or a node_ids list)")
    ids = [_alias(g, i) for i in ids]
    missing = [i for i in ids if not g.has_node(i)]
    if missing:
        known = sorted(n.id for n in g.nodes)
        near = [k for m in missing for k in known
                if str(m).split(":")[-1].lower() in k.lower()
                or k.split(":")[-1].lower() in str(m).lower()][:6]
        raise CatalogError(
            "not_found",
            f"graph node(s) not found: {missing}"
            + (f" — close matches: {near}" if near else
               f" — {len(known)} nodes exist; 'find' locates by "
               "label/type"))
    return ids


def _project(rows: list[dict[str, Any]], fields: Any,
             limit: int) -> list[dict[str, Any]]:
    """Field projection that never loses identity: id+label always stay
    (a row without an id is unusable) and a requested field may live
    at the top level or inside `properties` (e.g. in_graphs)."""
    if isinstance(fields, list) and fields:
        keep = {str(f) for f in fields}
        out = []
        for r in rows:
            props = r.get("properties") or {}
            row = {k: r[k] for k in ("id", "label") if k in r}
            for k in keep:
                if k in r and k not in row:
                    row[k] = r[k]
                elif k in props:
                    row[k] = props[k]
            out.append(row)
        rows = out
    return rows[: max(0, int(limit or 50))]


def neighbors(ctx: Any, node_id: str = "", node_ids: Any = None,
              direction: str = "both", fields: Any = None,
              limit: int = 50, radius: Any = None,
              node_type: str | None = None,
              relation: str | None = None) -> Any:
    # 'radius/depth' >1 is neighborhood semantics — delegate instead
    # of erroring; =1 stays the plain adjacency list
    if radius and int(radius) > 1:
        return neighborhood(ctx, node_id=node_id, node_ids=node_ids,
                            radius=int(radius))
    g = _load(ctx)
    ids = _seeds(g, node_id, node_ids)
    want_t = (_enum(NodeType, node_type, NodeType.OTHER)
              if node_type else None)
    want_r = _enum(EdgeType, relation, None) if relation else None

    def nbrs(i: str) -> list[str]:
        if not want_r:
            return g.get_neighbors(i, direction)
        out: list[str] = []
        if direction in ("both", "outgoing"):
            out += [e.target for e in g.get_outgoing_edges(i)
                    if e.relation == want_r]
        if direction in ("both", "incoming"):
            out += [e.source for e in g.get_incoming_edges(i)
                    if e.relation == want_r]
        return list(dict.fromkeys(out))

    per = {i: _project([g.get_node(n).to_dict() for n in nbrs(i)
                        if not want_t
                        or g.get_node(n).node_type == want_t],
                       fields, limit)
           for i in ids}
    return per[ids[0]] if len(per) == 1 else per


def path(ctx: Any, source: str = "", target: str = "",
         max_hops: int = 6, undirected: bool = False,
         exclude_types: Any = None, exclude_relations: Any = None,
         limit: int = 10, min_weight: float = 0.0,
         weighted: bool = False) -> list[list[str]]:
    """Paths source→target, shortest first, at most `limit`. Directed by
    default (edge direction is meaning: encodes, regulates…); pass
    undirected=true to ignore direction — what "how are A and B
    connected" usually means for symmetric relations like
    interacts_with. Generic annotation hubs (GO terms) make cheap,
    uninformative bridges: exclude_types:["go_term"] and/or
    exclude_relations:["xref"] keep only the meaningful routes.
    Edge weights (STRING scores 0..1…): min_weight drops weaker edges,
    weighted=true returns the single STRONGEST route (min sum of
    1/weight) instead of the fewest hops."""
    g = _load(ctx)
    source, target = _alias(g, source), _alias(g, target)
    bad_t = {_enum(NodeType, t, NodeType.OTHER) for t in (exclude_types or [])}
    bad_r = {_enum(EdgeType, r, EdgeType.OTHER)
             for r in (exclude_relations or [])}
    mw = float(min_weight or 0)
    if bad_t or bad_r or mw:
        f = KnowledgeGraph(name=g.name)
        for n in g.nodes:
            if n.id in (source, target) or n.node_type not in bad_t:
                f.add_node(n)
        for e in g.edges:
            if e.relation not in bad_r and e.weight >= mw:
                f.add_edge(e)
        g = f
    limit = max(1, int(limit or 10))
    if weighted:
        if not (g.has_node(source) and g.has_node(target)):
            return []
        nx = _nx()
        nxg = (g.to_networkx().to_undirected() if undirected
               else g.to_networkx())
        for _, _, d in nxg.edges(data=True):
            d["cost"] = 1.0 / max(float(d.get("weight") or 0), 1e-3)
        try:
            p_ = nx.shortest_path(nxg, source, target, weight="cost")
        except nx.NetworkXNoPath:
            return []
        return [p_] if len(p_) - 1 <= int(max_hops) else []
    if not undirected:
        return sorted(g.find_paths(source, target, max_depth=max_hops),
                      key=len)[:limit]
    if not (g.has_node(source) and g.has_node(target)):
        return []
    found: list[list[str]] = []
    layer = [[source]]
    for _ in range(max(1, int(max_hops))):
        nxt_layer = []
        for p_ in layer:
            for nb in g.get_neighbors(p_[-1], "both"):
                if nb in p_:
                    continue
                if nb == target:
                    found.append(p_ + [nb])
                else:
                    nxt_layer.append(p_ + [nb])
        if found or not nxt_layer or len(nxt_layer) > 20000:
            break
        layer = nxt_layer
    return found[:limit]


def _capped(g: KnowledgeGraph, limit: int) -> dict[str, Any]:
    """Graph dict bounded for the agent's context: keep the
    highest-degree nodes and only edges between them; say so."""
    total = g.node_count
    limit = max(1, int(limit or 120))
    if total > limit:
        keep = {nid for nid, _ in g.get_top_nodes(limit)}
        g = g.subgraph(keep)
    d = g.to_dict()
    if total > limit:
        d["truncated"] = True
        d["total_nodes"] = total
        d["hint"] = (f"showing the {limit} best-connected of {total} "
                     "nodes — raise limit, or use search/describe")
    return d


def subgraph(ctx: Any, node_ids: list[str] | None = None,
             limit: int = 120) -> dict[str, Any]:
    g = _load(ctx)
    return _capped(g.subgraph(set(node_ids or [])), limit)


def neighborhood(ctx: Any, node_id: str = "", node_ids: Any = None,
                 radius: int = 1, limit: int = 120) -> dict[str, Any]:
    g = _load(ctx)
    ids = _seeds(g, node_id, node_ids)
    merged = KnowledgeGraph(name="neighborhood")
    for i in ids:
        merged.update(g.neighborhood(i, radius=int(radius)))
    return _capped(merged, limit)


def find(ctx: Any, node_type: str | None = None,
         label_contains: str | None = None,
         limit: int = 50) -> list[dict[str, Any]]:
    g = _load(ctx)
    nodes = g.nodes
    if node_type:
        t = _enum(NodeType, node_type, NodeType.OTHER)
        nodes = g.get_nodes_by_type(t)
    if label_contains:
        q = label_contains.lower()
        nodes = [n for n in nodes if q in n.label.lower() or q in n.id.lower()]
    return [n.to_dict() for n in nodes[:limit]]


def cytoscape(ctx: Any, limit: int = 200) -> dict[str, Any]:
    g = _load(ctx)
    if g.node_count > int(limit or 200):
        g = g.subgraph({n for n, _ in g.get_top_nodes(int(limit or 200))})
    return g.to_cytoscape()


def communities(ctx: Any) -> dict[str, Any]:
    """Detected clusters (greedy modularity) — which entities belong
    together. Member lists are bounded for context."""
    g = _load(ctx)
    comms = g.communities()
    return {"communities": [
        {"id": cid, "size": len(members),
         "members": [f"{nid}:{g.get_node(nid).label}"
                     if g.get_node(nid) else nid
                     for nid in members[:50]]}
        for cid, members in comms.items()]}


def hubs(ctx: Any, limit: int = 10, by: str = "degree",
         exclude_types: Any = None) -> list[dict[str, Any]]:
    """Most important entities. by: degree (raw connections), pagerank
    (connected to well-connected nodes — weights respected), betweenness
    (bridges between clusters). exclude_types:["go_term"] ignores
    annotation noise, which otherwise dominates raw degree."""
    g = _load(ctx)
    limit = min(int(limit or 10), 50)
    if by not in ("degree", "pagerank", "betweenness"):
        raise CatalogError("bad_args",
                           "by must be degree|pagerank|betweenness")
    bad = {_enum(NodeType, t, NodeType.OTHER) for t in (exclude_types or [])}
    if by == "degree" and not bad:
        return g.hubs(limit)
    nx = _nx()
    u = g.to_networkx().to_undirected()
    u.remove_nodes_from([n.id for n in g.nodes if n.node_type in bad])
    if not u.number_of_nodes():
        return []
    if by == "pagerank":
        score = nx.pagerank(u, weight="weight")
    elif by == "betweenness":
        score = nx.betweenness_centrality(
            u, k=min(200, u.number_of_nodes()), seed=7)
    else:
        score = dict(u.degree())
    top = sorted(score.items(), key=lambda kv: -kv[1])[:limit]
    return [{"id": i, "label": g.get_node(i).label,
             "type": g.get_node(i).node_type.value, "degree": u.degree(i),
             by: round(float(v), 5)} for i, v in top]


def surprising(ctx: Any, limit: int = 20) -> list[dict[str, Any]]:
    """Cross-community edges — the interesting/unexpected links."""
    return _load(ctx).surprising_edges()[: min(int(limit), 100)]


def diff(ctx: Any, graph: dict[str, Any] | None = None) -> dict[str, Any]:
    """Current graph minus a passed-in graph dict — the review lens."""
    other = _validate_graph(graph)
    return _load(ctx).diff(other)


def _validate_graph(data: Any) -> KnowledgeGraph:
    """Merge/diff input contract — a graph dict is {nodes:[], edges:[]}
    where every node has an id and every edge has source+target. A
    malformed blob gets a typed error, not a silent partial merge."""
    if not isinstance(data, dict):
        raise CatalogError("bad_args",
                           "graph must be an object {nodes, edges}")
    nodes, edges = data.get("nodes"), data.get("edges")
    if not isinstance(nodes, list) or not isinstance(edges, list):
        raise CatalogError(
            "bad_args", "graph needs 'nodes' and 'edges' lists")
    for n in nodes:
        if not isinstance(n, dict) or not n.get("id"):
            raise CatalogError("bad_args",
                               "every node needs an 'id'")
    for e in edges:
        if not isinstance(e, dict) or not e.get("source") \
                or not e.get("target"):
            raise CatalogError(
                "bad_args", "every edge needs 'source' and 'target'")
    return KnowledgeGraph.from_dict(data)


# -- mutates ----------------------------------------------------------------

def add_node(ctx: Any, node: dict[str, Any]) -> dict[str, Any]:
    n = _node(node)
    added = _mutate(ctx, lambda g: g.add_node(n))
    return {"added": added, "node": n.to_dict()}


def add_edge(ctx: Any, edge: dict[str, Any]) -> dict[str, Any]:
    e = _edge(edge)
    e.properties.setdefault("fetched_at", round(time.time()))
    out: dict[str, Any] = {}

    def apply(g: KnowledgeGraph) -> None:
        # follow aliases, and refuse loudly when an endpoint is unknown —
        # a silent drop reads as "already there"
        e.source, e.target = _alias(g, e.source), _alias(g, e.target)
        _seeds(g, "", [e.source, e.target])
        out["added"] = g.add_edge(e)
        if not out["added"]:
            out["reason"] = "duplicate: same source/target/relation exists"

    _mutate(ctx, apply)
    return {"edge": e.to_dict(), **out}


def _build_batch(items: Any, build, what: str,
                 skip_invalid: bool) -> tuple[list, list[str]]:
    """Validate a whole batch up front: nothing is written unless every
    row is good (or the caller opted into skip_invalid) — a typo in
    row 1,400 must not leave half a graph behind."""
    if not isinstance(items, list) or not items:
        raise CatalogError("bad_args", f"{what} needs a non-empty list")
    ok_rows, errs = [], []
    for i, raw in enumerate(items):
        try:
            ok_rows.append(build(raw))
        except CatalogError as e:
            errs.append(f"{what}[{i}]: {e.message}")
    if errs and not skip_invalid:
        raise CatalogError(
            "bad_args", f"{len(errs)} invalid of {len(items)} — nothing "
            f"written (pass skip_invalid:true to load the valid rows). "
            f"First: {'; '.join(errs[:3])}")
    return ok_rows, errs


def _absorb_batch(ctx: Any, nodes: list, edges: list) -> dict[str, Any]:
    now = round(time.time())
    for e in edges:
        e.properties.setdefault("fetched_at", now)

    def apply(g: KnowledgeGraph) -> tuple[int, int]:
        a = sum(1 for n in nodes if g.add_node(n))
        b = sum(1 for e in edges if g.add_edge(e))
        return a, b

    added_n, added_e = _mutate(ctx, apply)
    return {"nodes_added": added_n, "edges_added": added_e, **stats(ctx)}


def add_nodes(ctx: Any, nodes: Any = None,
              skip_invalid: bool = False) -> dict[str, Any]:
    """Batch add_node — `nodes` is a list of the same dicts add_node
    takes (id, label, node_type, source, properties, xrefs). One
    validated, atomic write for the whole list. For thousands of rows
    write them to a JSON file and use import_file instead."""
    rows, errs = _build_batch(nodes, _node, "node", skip_invalid)
    return {**_absorb_batch(ctx, rows, []), "skipped": errs[:5]}


def add_edges(ctx: Any, edges: Any = None,
              skip_invalid: bool = False) -> dict[str, Any]:
    """Batch add_edge — `edges` is a list of edge dicts (source, target,
    relation, confidence, evidence…). Atomic; endpoints should exist."""
    rows, errs = _build_batch(edges, _edge, "edge", skip_invalid)
    return {**_absorb_batch(ctx, [], rows), "skipped": errs[:5]}


_IMPORT_MAX_BYTES = 64 * 1024 * 1024


def import_file(ctx: Any, path: str = "", ws: str = "",
                skip_invalid: bool = False) -> dict[str, Any]:
    """Bulk-load a JSON file {nodes:[…], edges:[…]} from a workspace
    into the selected graph — the data never passes through the model.
    Write the file with a script (terminal_op/file_op), then one call
    here. Same row contracts as add_node/add_edge; atomic unless
    skip_invalid."""
    import json as _json
    from ..tools.base import ToolError, ws_id
    from ..tools.file_ops import _resolve_path
    if not path:
        raise CatalogError("bad_args", "import_file needs {ws, path}")
    try:
        folders = list(ctx.workspaces.list()) if not ws else []
        if len(folders) == 1:     # one workspace → no ambiguity
            ws = folders[0].id
        file = _resolve_path(ctx, ws_id(ctx, ws or None), path)
        if file.stat().st_size > _IMPORT_MAX_BYTES:
            raise CatalogError("bad_args", "file over 64MB — split it")
        data = _json.loads(file.read_text(encoding="utf-8"))
    except ToolError as e:
        raise CatalogError("bad_args", str(e))
    except (OSError, ValueError) as e:
        raise CatalogError("bad_args", f"cannot read JSON: {e}")
    if not isinstance(data, dict) or not isinstance(
            data.get("nodes", []), list):
        raise CatalogError(
            "bad_args", 'file must be {"nodes":[…],"edges":[…]}')
    nodes, nerr, edges, eerr = [], [], [], []
    if data.get("nodes"):
        nodes, nerr = _build_batch(data["nodes"], _node, "node",
                                   skip_invalid)
    if data.get("edges"):
        edges, eerr = _build_batch(data["edges"], _edge, "edge",
                                   skip_invalid)
    return {**_absorb_batch(ctx, nodes, edges),
            "skipped": (nerr + eerr)[:5], "source": str(path)}


def merge(ctx: Any, graph: dict[str, Any]) -> dict[str, Any]:
    other = _validate_graph(graph)
    n = _mutate(ctx, lambda g: g.update(other))
    return {"merged": n, **stats(ctx)}


def ingest(ctx: Any, provider: str = "", data: Any = None,
           endpoint: str = "") -> dict[str, Any]:
    """Fetch record -> verified graph. Runs the deterministic extractor
    for the provider — every edge lands as confidence=extracted with
    the provider id as evidence (earned by parsing, not claimed)."""
    from ..extract import extract
    if not provider:
        raise CatalogError("bad_args", "ingest needs a provider")
    if data is None:
        raise CatalogError("bad_args", "ingest needs record data")
    extraction = extract(str(provider), data)
    other = _validate_graph(
        {"nodes": extraction["nodes"], "edges": extraction["edges"]})
    now = round(time.time())

    def absorb(g: KnowledgeGraph) -> int:
        for e in other.edges:
            e.properties.setdefault("fetched_at", now)
            e.properties.setdefault("via", str(provider))
            old = g.get_edge(e.source, e.target, e.relation)
            if old is not None:   # re-seen: refresh, don't duplicate
                old.properties["last_seen"] = now
        return g.update(other)

    n = _mutate(ctx, absorb)
    return {"provider": provider, "extracted": True,
            "nodes_seen": len(extraction["nodes"]),
            "edges_seen": len(extraction["edges"]),
            "merged": n, **stats(ctx)}


def remove_node(ctx: Any, node_id: str = "") -> dict[str, Any]:
    removed = _mutate(ctx, lambda g: g.remove_node(node_id))
    return {"removed": removed}


def clear(ctx: Any) -> dict[str, Any]:
    gid = _single("clear")
    if gid == PROFILE:
        raise CatalogError("bad_args", "the profile graph is cleared by "
                           "the user (Knowledge tab), not by db=graph")
    ctx.store.delete_setting(key_for(gid))
    if gid != MAIN:
        def drop(cur: dict | None) -> dict:
            cur = dict(cur) if isinstance(cur, dict) else {}
            cur.pop(gid, None)
            return cur
        ctx.store.update_setting_json(INDEX_KEY, drop)
    return {"cleared": True, "graph_id": gid}


def drop_graph(store: Any, graph_id: str) -> dict[str, Any]:
    """User-initiated delete (Knowledge tab): the graph's data and its
    index entry. `main` is emptied (it always exists); combined graphs
    that were built from it keep their own snapshot."""
    gid = norm_id(graph_id)
    g = load_graph(store, gid)
    if gid != MAIN and gid not in _index(store):
        raise KeyError(f"graph not found: {gid}")
    store.delete_setting(key_for(gid))
    if gid != MAIN:
        def drop(cur: dict | None) -> dict:
            cur = dict(cur) if isinstance(cur, dict) else {}
            cur.pop(gid, None)
            return cur
        store.update_setting_json(INDEX_KEY, drop)
    return {"deleted": gid, "nodes": g.node_count, "edges": g.edge_count}


def rename_graph(store: Any, graph_id: Any, title: Any) -> dict[str, Any]:
    """Rename a Knowledge-tab card — index title and the persisted
    graph name stay in sync. `main`'s title is fixed (MAIN_TITLE)."""
    gid = norm_id(graph_id)
    if gid == MAIN:
        raise CatalogError("bad_args", "the main graph can't be renamed")
    t = str(title or "").strip()
    if not t:
        raise CatalogError("bad_args", "rename needs a non-empty title")
    if gid not in _index(store):
        raise KeyError(f"graph not found: {gid}")

    def apply(cur: dict | None) -> dict:
        cur = dict(cur) if isinstance(cur, dict) else {}
        if gid in cur:
            cur[gid] = {**cur[gid], "title": t}
        return cur

    store.update_setting_json(INDEX_KEY, apply)
    g = load_graph(store, gid)
    if g.name != t:
        g.name = t
        store.set_setting(key_for(gid), g.to_dict())
    return {"id": gid, "title": t}


def duplicate_graph(store: Any, graph_id: Any) -> dict[str, Any]:
    """Clone a graph card into a new named graph (the Knowledge tab's
    Duplicate). `profile` is a fixed concept — cloning rules/habits into
    an entity graph makes no sense. A combined graph's copy keeps the
    members metadata so its refresh path still works."""
    gid = norm_id(graph_id)
    if gid == PROFILE:
        raise CatalogError(
            "bad_args", "the profile graph can't be duplicated")
    idx = _index(store)
    if gid == MAIN:
        src = load_graph(store, MAIN)
        if not src.node_count:
            raise KeyError("graph not found: main")
        meta: dict[str, Any] = {}
    else:
        if gid not in idx:
            raise KeyError(f"graph not found: {gid}")
        src = load_graph(store, gid)
        meta = {k: idx[gid][k] for k in ("kind", "members")
                if k in idx[gid]}
    taken = set(idx) | {MAIN, PROFILE}
    base, n = f"{gid}-copy", 2
    new_gid = base
    while new_gid in taken:
        new_gid, n = f"{base}-{n}", n + 1
    clone = KnowledgeGraph.from_dict(src.to_dict())
    clone.name = f"{src.name or gid} copy"
    store.set_setting(key_for(new_gid), clone.to_dict())
    _register(store, new_gid, clone.name, meta)
    return {"id": new_gid, "title": clone.name,
            "nodes": clone.node_count, "edges": clone.edge_count}


def create(ctx: Any, title: str = "", graph_id: str = "") -> dict[str, Any]:
    """Start a new named graph. Pass a descriptive title (e.g. 'DNA
    repair: TP53/PARP1/BRCA1'); then address it with graph_id on later
    db=graph ops and bio_fetch(ingest=true, graph_id=...)."""
    title = str(title or "").strip()
    if not title and not graph_id:
        raise CatalogError("bad_args", "create needs a title")
    gid = norm_id(graph_id or title)
    taken = set(_index(ctx.store)) | {MAIN, PROFILE}
    base, n = gid, 2
    while gid in taken and not graph_id:
        gid, n = f"{base}-{n}", n + 1
    if gid in taken:
        raise CatalogError("bad_args", f"graph '{gid}' already exists")
    _register(ctx.store, gid, title or gid)
    out = {"graph_id": gid, "title": title or gid}
    if gid != base and not graph_id:
        out["note"] = (
            f"a graph '{base}' already exists — this is a NEW, EMPTY "
            f"graph '{gid}'. To extend the existing topic, use "
            f"graph_id:'{base}' and do not call create again.")
    return out


def list_op(ctx: Any) -> list[dict[str, Any]]:
    return list_graphs(ctx.store)


# -- agent-facing orientation, search, enrichment, multi-graph --------------

_STOP = frozenset((
    "a an the of for to in on and or is are was were be which what who how "
    "that this these those with from by as at it its do does did show list "
    "find me my all any about related give tell known between have has "
    "interact interacts interacting").split())


def _tokens(q: str) -> list[str]:
    return [t for t in re.findall(r"[a-z0-9]+", str(q or "").lower())
            if t not in _STOP]


def _type_word(tok: str) -> str | None:
    """'proteins' -> 'protein', 'go terms' handled by go_term — a type
    word in a natural question filters/boosts by node_type instead of
    being searched as text."""
    for cand in (tok, tok.rstrip("s"), tok[:-3] + "y" if tok.endswith("ies") else ""):
        if cand and cand in {t.value for t in NodeType}:
            return cand
    return None


def _score(n: Node, toks: list[str]) -> tuple[int, list[str]]:
    label = n.label.lower()
    words = set(re.findall(r"[a-z0-9]+", label))
    nid = n.id.lower()
    hay = " ".join(
        [str(v).lower() for v in n.properties.values()]
        + [str(x).lower() for x in n.xrefs])
    pts, hit = 0, []
    for t in toks:
        if t in words:
            pts += 4
        elif t in label:
            pts += 3
        elif t in nid:
            pts += 3
        elif t in hay:
            pts += 1
        else:
            continue
        hit.append(t)
    return pts, hit


def _row(g: KnowledgeGraph, n: Node, **extra: Any) -> dict[str, Any]:
    return {"id": n.id, "label": n.label, "type": n.node_type.value,
            "source": n.source.value, "degree": g.get_degree(n.id),
            **extra}


def search(ctx: Any, query: str = "", node_type: str | None = None,
           relation: str | None = None, limit: int = 15) -> Any:
    """Natural-language-friendly node search — tokenised, ranked, over
    label + id + properties + xrefs; type words ('proteins') filter by
    node_type; stop-words are dropped. graph_id='*' searches EVERY graph
    (rows carry graph_id) — use it to decide where something lives."""
    toks_all = _tokens(query)
    types = {t for t in map(_type_word, toks_all) if t}
    toks = [t for t in toks_all if not _type_word(t)]
    if node_type:
        types.add(_enum(NodeType, node_type, NodeType.OTHER).value)
    rel = _enum(EdgeType, relation, None).value if relation else None
    if not toks and not types and not rel:
        raise CatalogError(
            "bad_args", "search needs a query (entity names / words), "
            "or node_type / relation")
    if _ACTIVE.get() == ALL:
        scopes = [(i["id"], load_graph(ctx.store, i["id"]))
                  for i in list_graphs(ctx.store)]
    else:
        scopes = [(_ACTIVE.get(), _load(ctx))]
    out: list[tuple[int, int, dict[str, Any]]] = []
    for gid, g in scopes:
        for n in g.nodes:
            if types and n.node_type.value not in types:
                continue
            if rel and not any(e.relation.value == rel
                               for e in g.get_outgoing_edges(n.id)
                               + g.get_incoming_edges(n.id)):
                continue
            pts, hit = _score(n, toks)
            if toks and not pts:
                continue
            extra: dict[str, Any] = {"matched": hit} if hit else {}
            if _ACTIVE.get() == ALL:
                extra["graph_id"] = gid
            deg = g.get_degree(n.id)
            out.append((pts, deg, _row(g, n, **extra)))
    out.sort(key=lambda t: (-t[0], -t[1]))
    rows = [r for _, _, r in out[: max(1, min(int(limit or 15), 100))]]
    return {"query": query, "total": len(out), "results": rows}


def describe(ctx: Any, node_id: str = "") -> dict[str, Any]:
    """Orient before querying. No node_id: the graph's shape — types,
    relations, confidence mix, sources, top hubs, and the OTHER graphs
    that exist. With node_id: that entity's relations grouped by kind
    with counts, confidence and examples (compact, never the full
    edge list)."""
    g = _load(ctx)
    if node_id:
        ids = _seeds(g, node_id, None)
        n = g.get_node(ids[0])
        groups: dict[str, dict[str, Any]] = {}
        for direction, edges in (("out", g.get_outgoing_edges(n.id)),
                                 ("in", g.get_incoming_edges(n.id))):
            for e in edges:
                other = e.target if direction == "out" else e.source
                grp = groups.setdefault(e.relation.value, {
                    "out": 0, "in": 0, "confidence": {}, "examples": []})
                grp[direction] += 1
                c = e.confidence.value
                grp["confidence"][c] = grp["confidence"].get(c, 0) + 1
                if len(grp["examples"]) < 5:
                    o = g.get_node(other)
                    grp["examples"].append(
                        {"id": other, "label": o.label if o else other,
                         "evidence": sorted(e.evidence)[:2]})
        return {"node": n.to_dict(), "degree": g.get_degree(n.id),
                "relations": groups}
    conf: dict[str, int] = {}
    for e in g.edges:
        conf[e.confidence.value] = conf.get(e.confidence.value, 0) + 1
    srcs: dict[str, int] = {}
    for n in g.nodes:
        srcs[n.source.value] = srcs.get(n.source.value, 0) + 1
    gid = _ACTIVE.get()
    meta = _index(ctx.store).get(gid) or {}
    return {
        "graph_id": gid, "title": g.name, "nodes": g.node_count,
        "edges": g.edge_count, "node_types": g.get_node_type_counts(),
        "edge_types": g.get_edge_type_counts(), "confidence": conf,
        "sources": srcs,
        "isolated": sum(1 for n in g.nodes if g.get_degree(n.id) == 0),
        "hubs": [{"id": nid, "label": (g.get_node(nid).label
                                       if g.get_node(nid) else nid),
                  "degree": d} for nid, d in g.get_top_nodes(8)],
        **({"kind": meta["kind"], "members": meta.get("members", [])}
           if meta.get("kind") else {}),
        "other_graphs": [i for i in list_graphs(ctx.store)
                         if i["id"] != gid],
    }


def update_node(ctx: Any, node_id: str = "", label: str | None = None,
                properties: dict[str, Any] | None = None,
                xrefs: Any = None, node_type: str | None = None
                ) -> dict[str, Any]:
    """Enrich an EXISTING entity — merge properties/xrefs, fix label or
    type. add_node never overwrites, and re-ingesting a record never
    changes a node's properties; this is how new information lands."""
    if not node_id:
        raise CatalogError("bad_args", "update_node needs node_id")
    if not (label or properties or xrefs or node_type):
        raise CatalogError(
            "bad_args", "update_node needs label, properties, xrefs "
            "or node_type")
    changed: list[str] = []

    def apply(g: KnowledgeGraph) -> None:
        n = g.get_node(node_id)
        if n is None:
            _seeds(g, node_id, None)  # raises not_found with near matches
        props = dict(n.properties)
        if properties:
            props.update({str(k): v for k, v in dict(properties).items()})
            changed.append("properties")
        xs = set(n.xrefs)
        if xrefs:
            xs |= {str(x) for x in (xrefs if isinstance(xrefs, list)
                                    else [xrefs])}
            changed.append("xrefs")
        new = Node(
            id=n.id, label=str(label) if label else n.label,
            node_type=(_enum(NodeType, node_type, n.node_type)
                       if node_type else n.node_type),
            source=n.source, properties=props, xrefs=xs)
        if label and new.label != n.label:
            changed.append("label")
        if node_type and new.node_type != n.node_type:
            changed.append("node_type")
        g._n[n.id] = new

    _mutate(ctx, apply)
    return {"updated": node_id, "changed": sorted(set(changed))}


def add_hyperedge(ctx: Any, label: str = "", members: Any = None,
                  relation: str = "has_participant",
                  evidence: Any = None,
                  confidence: str | None = None) -> dict[str, Any]:
    """An n-ary relation (complex, pathway step, co-occurrence set) as a
    hyperedge: one `interaction` node + a participant edge to each
    member. Members must already exist. Confidence is explicit and
    honest: default `inferred` (your claim); `extracted` is only
    accepted WITH evidence (record ids / PMIDs); `ambiguous` for shaky
    claims. Evidence never silently upgrades a claim."""
    ids = [str(m) for m in (members or [])]
    if not label or len(set(ids)) < 2:
        raise CatalogError(
            "bad_args", "add_hyperedge needs a label and >=2 members")
    rel = _enum(EdgeType, relation, EdgeType.HAS_PARTICIPANT)
    ev = _evidence(evidence)
    conf = _enum(EdgeConfidence, confidence,
                 EdgeConfidence.EXTRACTED if ev and confidence is None
                 else EdgeConfidence.INFERRED)
    if conf == EdgeConfidence.EXTRACTED and not ev:
        raise CatalogError(
            "bad_args", "confidence=extracted needs evidence "
            "(record ids / PMIDs) — use inferred for your own claim")
    hid = "hyper:" + re.sub(r"[^a-z0-9]+", "-", label.lower()).strip("-")[:40]
    out: dict[str, Any] = {}

    def apply(g: KnowledgeGraph) -> None:
        ids[:] = _seeds(g, "", ids)
        if g.has_node(hid):
            out["added"] = False
            return
        g.add_node(Node(id=hid, label=label, node_type=NodeType.INTERACTION,
                        source=DataSource.CUSTOM,
                        properties={"kind": "hyperedge",
                                    "arity": len(set(ids))}))
        for m in dict.fromkeys(ids):
            g.add_edge(Edge(
                source=hid, target=m, relation=rel, evidence=ev,
                confidence=conf))
        out["added"] = True

    _mutate(ctx, apply)
    return {"hyperedge": hid, "members": list(dict.fromkeys(ids)),
            "confidence": conf.value, **out}


def _resolve_ids(ctx: Any, graph_ids: Any) -> list[str]:
    ids = [norm_id(i) for i in (graph_ids or []) if i]
    if graph_ids == ALL or ids == [norm_id(ALL)] or str(graph_ids) == ALL:
        ids = [i["id"] for i in list_graphs(ctx.store)]
    known = {i["id"] for i in list_graphs(ctx.store)}
    missing = [i for i in ids if i not in known]
    if missing:
        raise CatalogError(
            "not_found", f"graph(s) not found: {missing} — "
            f"existing: {sorted(known)}")
    return list(dict.fromkeys(ids))


def _norm_label(label: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", str(label).lower())


def _same_label_groups(nodes: list[Node]) -> list[list[Node]]:
    """Entities named identically under different ids — the same gene
    arrives as uniprot:P04637, gene:TP53 and protein:TP53 depending on
    the provider. GO terms etc. are skipped (their ids are canonical)."""
    by: dict[str, list[Node]] = {}
    for n in nodes:
        k = _norm_label(n.label)
        if len(k) >= 3 and n.node_type in (
                NodeType.GENE, NodeType.PROTEIN, NodeType.COMPOUND,
                NodeType.DRUG, NodeType.DISEASE):
            by.setdefault(k, []).append(n)
    return [grp for grp in by.values()
            if len({n.id for n in grp}) > 1][:200]


def overlap(ctx: Any, graph_ids: Any = None) -> dict[str, Any]:
    """How much do graphs share? Shared entity ids per pair (Jaccard +
    samples). Decide with this whether combining is worthwhile."""
    ids = _resolve_ids(ctx, graph_ids)
    if len(ids) < 2:
        raise CatalogError("bad_args", "overlap needs >=2 graph_ids")
    gs = {i: load_graph(ctx.store, i) for i in ids}
    pairs = []
    for ai in range(len(ids)):
        for bi in range(ai + 1, len(ids)):
            a, b = ids[ai], ids[bi]
            sa = {n.id for n in gs[a].nodes}
            sb = {n.id for n in gs[b].nodes}
            shared = sa & sb
            union = sa | sb
            pairs.append({
                "a": a, "b": b, "shared": len(shared),
                "jaccard": round(len(shared) / len(union), 3) if union else 0,
                "samples": [{"id": i, "label": gs[a].get_node(i).label}
                            for i in sorted(shared)[:8]]})
    # same name, different id — shared by NAME across graphs but invisible
    # to id matching; combine(link_same_label=true) links these
    named: dict[str, dict[str, set[str]]] = {}
    for gid, g in gs.items():
        for n in g.nodes:
            k = _norm_label(n.label)
            if len(k) >= 3 and n.node_type in (
                    NodeType.GENE, NodeType.PROTEIN, NodeType.COMPOUND,
                    NodeType.DRUG, NodeType.DISEASE):
                named.setdefault(k, {}).setdefault(gid, set()).add(n.id)
    same_name = [
        {"name": k, "graphs": {gid: sorted(v) for gid, v in per.items()}}
        for k, per in named.items()
        if len(per) > 1 and len({i for v in per.values() for i in v}) > 1]
    return {"graphs": {i: {"nodes": gs[i].node_count,
                           "edges": gs[i].edge_count} for i in ids},
            "pairs": pairs,
            "same_name_different_id": same_name[:25]}


def combine(ctx: Any, graph_ids: Any = None, title: str = "",
            link_same_label: bool = True) -> dict[str, Any]:
    """Union several graphs into a NEW graph (sources untouched). Nodes
    with the same id unify; every node gets `in_graphs` provenance, so
    entities that bridge topics are visible; an `extracted` edge beats
    an `inferred` duplicate; the same entity under different provider
    ids is linked `same_as` (inferred). Records the member graphs.

    REFRESH: a combined graph is a snapshot. Pass graph_id=<combined id>
    (graph_ids optional — defaults to its recorded members) to pull in
    what the members gained since; curation made in the combined graph
    (hyperedges, updated nodes) is kept, nothing is overwritten."""
    target = _ACTIVE.get()
    existing_meta = _index(ctx.store).get(target) if target != MAIN else None
    refreshing = bool(existing_meta and existing_meta.get("kind") == "combined")
    if target == ALL or (target != MAIN and not refreshing):
        raise CatalogError(
            "bad_args",
            "graph_id on combine means REFRESH an existing combined graph"
            if target != ALL else "combine needs explicit graph_ids")
    if refreshing and not graph_ids:
        graph_ids = existing_meta.get("members") or []
    ids = _resolve_ids(ctx, graph_ids)
    if len(ids) < 2:
        raise CatalogError("bad_args", "combine needs >=2 graph_ids")
    gs = {i: load_graph(ctx.store, i) for i in ids}
    merged = KnowledgeGraph(name="combined")
    if refreshing:
        merged.update(load_graph(ctx.store, target))
    membership: dict[str, list[str]] = {}
    first_label: dict[str, str] = {}
    conflicts = 0
    for gid in ids:
        for n in gs[gid].nodes:
            membership.setdefault(n.id, []).append(gid)
            if n.id in first_label and first_label[n.id] != n.label:
                conflicts += 1
            first_label.setdefault(n.id, n.label)
            cur = merged.get_node(n.id)
            if cur is None:
                merged.add_node(Node(
                    id=n.id, label=n.label, node_type=n.node_type,
                    source=n.source, properties=dict(n.properties),
                    xrefs=set(n.xrefs)))
                continue
            cur.properties = {**dict(n.properties), **cur.properties}
            cur.xrefs = set(cur.xrefs) | set(n.xrefs)
        for e in gs[gid].edges:
            have = merged.get_edge(e.source, e.target, e.relation)
            if have is None:
                merged.add_edge(e)
            elif (have.confidence != EdgeConfidence.EXTRACTED
                  and e.confidence == EdgeConfidence.EXTRACTED):
                merged.remove_edge(have)
                merged.add_edge(e)
    shared = sum(1 for g_ in membership.values() if len(g_) > 1)
    for nid, gids in membership.items():
        n = merged.get_node(nid)
        n.properties = {**dict(n.properties), "in_graphs": ",".join(gids)}
    linked = 0
    if link_same_label:
        # same entity under different provider ids → same_as, honestly
        # `inferred` (produced here by a name match, not parsed from a
        # record); star-linked to the best-connected node of the group
        for grp in _same_label_groups(merged.nodes):
            grp = grp[:8]
            hub = max(grp, key=lambda n: merged.get_degree(n.id))
            for n in grp:
                if n.id != hub.id and merged.add_edge(Edge(
                        source=n.id, target=hub.id,
                        relation=EdgeType.SAME_AS,
                        confidence=EdgeConfidence.INFERRED,
                        properties={"basis": "identical label"})):
                    linked += 1
    if refreshing:
        gid, title = target, existing_meta.get("title") or target
        before = load_graph(ctx.store, target)
        added = (merged.node_count - before.node_count,
                 merged.edge_count - before.edge_count)
    else:
        title = str(title or "").strip() or " + ".join(
            (_index(ctx.store).get(i) or {}).get("title") or gs[i].name
            for i in ids)
        taken = set(_index(ctx.store)) | {MAIN, PROFILE}
        base = gid = norm_id(title)
        n_ = 2
        while gid in taken:
            gid, n_ = f"{base}-{n_}", n_ + 1
        _register(ctx.store, gid, title,
                  {"kind": "combined", "members": ids})
        added = None
    merged.name = title
    ctx.store.set_setting(key_for(gid), merged.to_dict())
    return {"graph_id": gid, "title": title, "members": ids,
            "nodes": merged.node_count, "edges": merged.edge_count,
            "shared_nodes": shared, "label_conflicts": conflicts,
            "same_as_links": linked,
            **({"refreshed": True, "added_nodes": added[0],
                "added_edges": added[1]} if refreshing else {})}


# -- analysis: resolve / conflicts / summarize / stale ------------------------

_ENTITY_TYPES = (NodeType.GENE, NodeType.PROTEIN, NodeType.COMPOUND,
                 NodeType.DRUG, NodeType.DISEASE)
_PREF = {"uniprot": 0, "hgnc": 1, "ensembl": 2, "gene": 3, "protein": 4}

_OPPOSED = [("positively_regulates", "negatively_regulates"),
            ("treats", "causes"), ("activates", "inhibits")]


def _canonical(grp: list[Node], deg) -> Node:
    def rank(n: Node) -> tuple:
        return (_PREF.get(n.id.split(":", 1)[0], 9), -deg(n.id), n.id)
    return sorted(grp, key=rank)[0]


def resolve_entities(ctx: Any, dry_run: bool = True,
                     node_types: Any = None) -> dict[str, Any]:
    """Entity resolution: collapse the same entity stored under several
    ids (uniprot:P04637 / gene:TP53 / protein:TP53) into ONE canonical
    node. Matching is conservative — identical normalised label within
    gene/protein/compound/drug/disease (or `node_types`). The canonical
    id prefers UniProt, then the best-connected; the others become
    aliases (xrefs + properties.aliases) and their edges are rewired
    (confidence/evidence kept; self-loops dropped). dry_run=true (the
    default) only reports the plan — review it, then call again with
    dry_run=false."""
    types = ({_enum(NodeType, t, NodeType.OTHER) for t in node_types}
             if node_types else set(_ENTITY_TYPES))

    def plan(g: KnowledgeGraph) -> list[tuple[Node, list[Node]]]:
        parent: dict[str, str] = {}

        def find(x: str) -> str:
            while parent.setdefault(x, x) != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        by: dict[str, list[Node]] = {}
        for n in g.nodes:
            k = _norm_label(n.label)
            if len(k) >= 3 and n.node_type in types:
                by.setdefault(k, []).append(n)
        for grp in by.values():
            for n in grp[1:]:
                parent[find(n.id)] = find(grp[0].id)
        # a gene that `encodes` exactly ONE protein is that protein
        # entity — the label differs (symbol vs recommended name) so
        # label matching alone misses uniprot:P04637 vs gene:TP53
        enc: dict[str, list[str]] = {}
        for e in g.edges:
            if e.relation == EdgeType.ENCODES:
                s_, t_ = g.get_node(e.source), g.get_node(e.target)
                if (s_ and t_ and s_.node_type in types
                        and t_.node_type in types):
                    enc.setdefault(e.source, []).append(e.target)
        for src, tgts in enc.items():
            if len(set(tgts)) == 1:
                parent[find(src)] = find(tgts[0])
        groups: dict[str, list[Node]] = {}
        for nid in list(parent):
            groups.setdefault(find(nid), []).append(g.get_node(nid))
        out = []
        for grp in groups.values():
            if len(grp) > 1:
                c = _canonical(grp, g.get_degree)
                out.append((c, [n for n in grp if n.id != c.id]))
        return out

    def view(p: list) -> list[dict[str, Any]]:
        return [{"keep": c.id, "label": c.label,
                 "merge": [m.id for m in ms]} for c, ms in p[:50]]

    if dry_run:
        p = plan(_load(ctx))
        return {"dry_run": True, "groups": len(p), "plan": view(p),
                "hint": "call again with dry_run:false to apply"}

    def apply(g: KnowledgeGraph) -> dict[str, Any]:
        p = plan(g)
        merged = rewired = 0
        for canon, dups in p:
            for d in dups:
                edges = g.get_outgoing_edges(d.id) + g.get_incoming_edges(d.id)
                for e in edges:
                    s = canon.id if e.source == d.id else e.source
                    t = canon.id if e.target == d.id else e.target
                    if s != t:
                        ne = Edge(source=s, target=t, relation=e.relation,
                                  weight=e.weight, evidence=e.evidence,
                                  confidence=e.confidence,
                                  properties=dict(e.properties))
                        rewired += int(g.add_edge(ne))
                aliases = set(canon.properties.get("aliases") or [])
                aliases |= {d.id, *d.xrefs}
                canon.xrefs = set(canon.xrefs) | {d.id} | set(d.xrefs)
                canon.properties["aliases"] = sorted(aliases)
                g.remove_node(d.id)
                merged += 1
        return {"groups": len(p), "merged_nodes": merged,
                "rewired_edges": rewired, "plan": view(p)}

    return {"dry_run": False, **(_mutate(ctx, apply) or {}), **stats(ctx)}


def conflicts(ctx: Any, limit: int = 25,
              node_id: str = "") -> dict[str, Any]:
    """Contradictions worth a human/agent look: (1) opposed relations
    between the same pair (positively vs negatively regulates, treats vs
    causes); (2) the same pair+relation asserted in BOTH directions with
    differing confidence tiers; (3) claims that are only inferred/
    ambiguous yet touch a hub. Evidence strings are returned so the
    disagreement can be judged, not just counted. node_id restricts to
    conflicts touching one entity."""
    g = _load(ctx)
    focus = _alias(g, node_id) if node_id else ""
    by_pair: dict[tuple[str, str], list[Edge]] = {}
    for e in g.edges:
        by_pair.setdefault((e.source, e.target), []).append(e)
    out = []
    for (s, t), es in by_pair.items():
        rels = {e.relation.value: e for e in es}
        for a, b in _OPPOSED:
            if a in rels and b in rels:
                out.append({"kind": "opposed_relations", "source": s,
                            "target": t, "relations": [a, b],
                            "evidence": {a: sorted(rels[a].evidence)[:3],
                                         b: sorted(rels[b].evidence)[:3]},
                            "confidence": {a: rels[a].confidence.value,
                                           b: rels[b].confidence.value}})
    for e in g.edges:
        r = g.get_edge(e.target, e.source, e.relation)
        if (r is not None and e.source < e.target
                and e.confidence != r.confidence):
            out.append({"kind": "confidence_mismatch",
                        "source": e.source, "target": e.target,
                        "relation": e.relation.value,
                        "confidence": [e.confidence.value,
                                       r.confidence.value]})
    if focus:
        out = [c for c in out if focus in (c["source"], c["target"])]
    lim = max(1, min(int(limit or 25), 100))
    return {"count": len(out), "conflicts": out[:lim]}


def stale(ctx: Any, older_than_days: float = 30,
          limit: int = 25) -> dict[str, Any]:
    """Edges whose newest sighting (last_seen / fetched_at) is older
    than N days — candidates to re-fetch. Edges with no timestamp
    (pre-dating provenance stamps) are counted as `unknown_age`."""
    g = _load(ctx)
    cutoff = time.time() - float(older_than_days) * 86400
    old, unknown = [], 0
    for e in g.edges:
        ts = e.properties.get("last_seen") or e.properties.get("fetched_at")
        if ts is None:
            unknown += 1
        elif float(ts) < cutoff:
            old.append((float(ts), e))
    old.sort(key=lambda x: x[0])
    lim = max(1, min(int(limit or 25), 100))
    return {"older_than_days": older_than_days, "stale": len(old),
            "unknown_age": unknown,
            "edges": [{"source": e.source, "target": e.target,
                       "relation": e.relation.value,
                       "age_days": round((time.time() - ts) / 86400, 1),
                       "via": e.properties.get("via")}
                      for ts, e in old[:lim]]}


def summarize(ctx: Any, top: int = 5) -> dict[str, Any]:
    """Compact digest for reasoning without reading raw nodes: each
    community's size, dominant type, best-ranked members (PageRank,
    annotation terms excluded) and the strongest links BETWEEN
    communities."""
    g = _load(ctx)
    if not g.node_count:
        return {"communities": [], "bridges": []}
    nx = _nx()
    u = g.to_networkx().to_undirected()
    rank = nx.pagerank(u, weight="weight") if u.number_of_edges() else {}
    comms = g.communities()
    owner = {n: c for c, ms in comms.items() for n in ms}
    top = max(1, min(int(top or 5), 15))
    rows = []
    for cid, ms in sorted(comms.items(), key=lambda kv: -len(kv[1]))[:12]:
        nodes = [g.get_node(m) for m in ms]
        types: dict[str, int] = {}
        for n in nodes:
            types[n.node_type.value] = types.get(n.node_type.value, 0) + 1
        key = [n for n in nodes
               if n.node_type not in (NodeType.GO_TERM,)] or nodes
        key.sort(key=lambda n: -rank.get(n.id, 0))
        rows.append({"id": cid, "size": len(ms),
                     "dominant_type": max(types, key=types.get),
                     "types": types,
                     "key_members": [{"id": n.id, "label": n.label}
                                     for n in key[:top]]})
    bridges = sorted(
        ({"source": e.source, "target": e.target,
          "relation": e.relation.value, "weight": e.weight,
          "confidence": e.confidence.value,
          "between": [owner[e.source], owner[e.target]]}
         for e in g.edges
         if e.source in owner and e.target in owner
         and owner[e.source] != owner[e.target]
         and e.relation != EdgeType.XREF),
        key=lambda b: -b["weight"])[:10]
    return {"nodes": g.node_count, "edges": g.edge_count,
            "communities": rows, "bridges": bridges}


OPS = {
    "stats": stats, "get": get, "neighbors": neighbors, "path": path,
    "subgraph": subgraph, "neighborhood": neighborhood, "find": find,
    "cytoscape": cytoscape, "communities": communities, "hubs": hubs,
    "surprising": surprising, "diff": diff,
    "add_node": add_node, "add_edge": add_edge, "merge": merge,
    "add_nodes": add_nodes, "add_edges": add_edges,
    "import_file": import_file,
    "ingest": ingest,
    "remove_node": remove_node, "clear": clear,
    "create": create, "list": list_op,
    "search": search, "describe": describe, "update_node": update_node,
    "add_hyperedge": add_hyperedge, "overlap": overlap, "combine": combine,
    "resolve_entities": resolve_entities, "conflicts": conflicts,
    "stale": stale, "summarize": summarize,
}
