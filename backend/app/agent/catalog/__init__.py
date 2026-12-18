# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Catalog — the structured database surface behind db_query.

The catalog is a registry of named stores, each exposing a closed set
of named operations — never SQL, never freeform. This is what makes
agent DB access permissionable (gate on operation class), auditable
(ops are named actions), and injection-proof (params are bound, never
interpolated).

    catalog.dispatch("nodes", "search", {"query": "hic"})
      -> {"ok": True, "result": [...]}

Adding a store = a module with `ops(catalog_ctx) -> {op: fn}` plus a
row in REGISTRY — the loop, the prompt, and the gate pick it up
through the same table.
"""

from __future__ import annotations

from typing import Any, Callable

class CatalogError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


# submodule imports sit BELOW CatalogError — modules raise it, so it
# must exist before they bind `from . import CatalogError`
from . import (  # noqa: E402
    bio, campaigns, graph, hub, knowledge, memory, nodes, profile, runs,
    skills, state, tasks)


# db -> (module, read_ops, mutate_ops) — the class split feeds the
# permission gate: apprentice asks on everything, adept asks on
# mutate-class, scribe denies mutate-class.
REGISTRY: dict[str, dict[str, Any]] = {
    "nodes": {
        "ops": nodes.OPS,
        "read": {"search", "search_many", "get", "get_many", "list",
                 "by_pack"},
        "mutate": set(),
    },
    "runs": {
        "ops": runs.OPS,
        "read": {"active", "get", "status", "node_status",
                 "events_after", "artifacts", "list"},
        "mutate": set(),
    },
    "campaigns": {
        "ops": campaigns.OPS,
        "read": {"list", "get", "tree", "history"},
        "mutate": set(),
    },
    "state": {
        "ops": state.OPS,
        "read": {"get", "workspaces", "recents", "sessions", "envs",
                 "history"},
        "mutate": {"set"},
    },
    "graph": {
        "ops": graph.OPS,
        "read": {"stats", "get", "neighbors", "path", "subgraph",
                 "neighborhood", "find", "cytoscape", "communities",
                 "hubs", "surprising", "diff", "list", "search",
                 "describe", "overlap", "conflicts", "stale",
                 "summarize"},
        "mutate": {"add_node", "add_edge", "merge", "ingest",
                   "add_nodes", "add_edges", "import_file",
                   "remove_node", "clear", "create", "update_node",
                   "add_hyperedge", "combine", "resolve_entities"},
    },
    "memory": {
        "ops": memory.OPS,
        "read": {"recall", "get", "list", "stats"},
        "mutate": {"remember", "forget"},
    },
    "profile": {
        "ops": profile.OPS,
        "read": {"list", "applicable"},
        "mutate": {"add_rule", "observe", "promote", "disable", "enable",
                   "dismiss", "delete"},
    },
    "knowledge": {
        "ops": knowledge.OPS,
        "read": {"search", "get", "list", "instructions"},
        "mutate": {"add", "remove"},
    },
    "bio": {
        "ops": bio.OPS,
        "read": {"list", "get", "endpoints", "search"},
        "mutate": set(),
    },
    "skills": {
        "ops": skills.OPS,
        "read": {"list", "search", "get", "invoke",
                 "hub_search", "hub_get", "hub_runbook"},
        "mutate": set(),
    },
    "tasks": {
        "ops": tasks.OPS,
        "read": {"list", "get"},
        "mutate": {"cancel"},
    },
    # the Extension Hub registry — what packs exist, what they contain,
    # and installing them through the registry's own pipeline. Reads are
    # free; install/remove mutate (and install is what provisioning
    # hangs off, so the gate's ask is the right speed bump).
    "hub": {
        "ops": hub.OPS,
        "read": {"search", "get", "nodes", "readme", "tree", "file",
                 "versions", "installed", "verify", "install_status",
                 "wait_install"},
        "mutate": {"install", "remove"},
    },
}


def help_for(db: str) -> dict[str, Any]:
    """`operation:"help"` — every op of a db with its parameters (read
    off the real signatures, so it can't drift) plus the hand-written
    usage guide when one exists. The long guides live here instead of
    in the always-on tool description."""
    import inspect
    reg = REGISTRY[db]
    ops = []
    for name, fn in sorted(reg["ops"].items()):
        params = ", ".join(
            str(p) for p in inspect.signature(fn).parameters.values()
            if p.name != "ctx")
        row: dict[str, Any] = {
            "op": name, "params": params,
            "kind": "write" if name in reg["mutate"] else "read"}
        doc = (fn.__doc__ or "").strip().split("\n\n")[0].replace("\n", " ")
        if doc:
            row["doc"] = " ".join(doc.split())[:400]
        ops.append(row)
    out: dict[str, Any] = {"db": db, "operations": ops}
    _ensure_shapes()
    if db in _SHAPES:
        out["shapes"] = _SHAPES[db]
    from ..prompts import PromptError, prompt
    try:
        out["guide"] = prompt(f"suite/tools/db_help/{db}").strip()
    except PromptError:
        pass
    return out


def _enum_values(cls: Any) -> list[str]:
    return [e.value for e in cls]


def _graph_shapes() -> dict[str, Any]:
    """Param shapes for graph's dict-typed ops, generated from the
    dataclasses + enums so the doc can't drift from graph.py."""
    from ..graph import (
        DataSource, EdgeConfidence, EdgeType, NodeType)
    return {
        "node": {
            "required": {"id": "str — e.g. 'gene:BRCA1', 'uniprot:P38398'",
                         "label": "str — display name"},
            "optional": {
                "node_type": _enum_values(NodeType),
                "source": _enum_values(DataSource),
                "properties": "dict — any extra attributes",
                "xrefs": "list[str] — cross-references"},
        },
        "edge": {
            "required": {"source": "node id", "target": "node id"},
            "optional": {
                "relation": _enum_values(EdgeType),
                "weight": "float, default 1.0",
                "evidence": "list[str] — implies confidence=extracted",
                "confidence": _enum_values(EdgeConfidence),
                "properties": "dict — any extra attributes"},
        },
        "write_examples": {
            "add_node": graph._NODE_EXAMPLE,
            "add_edge": graph._EDGE_EXAMPLE,
        },
    }


_SHAPES: dict[str, Any] = {}


def _ensure_shapes() -> None:
    if not _SHAPES:
        _SHAPES["graph"] = _graph_shapes()


# -- learned tool-usage patterns --------------------------------------------
# Every arg-shape failure is a lesson the next session shouldn't have
# to relearn: dispatch records the correction into db=knowledge under
# category 'tool_pattern', and help output surfaces past corrections
# for the db being asked about.

_PATTERN_TAG = "tool_pattern"


def _record_pattern(ctx: Any, db: str, operation: str,
                    params: dict[str, Any], err: Exception) -> None:
    """Persist the arg correction so future sessions recall it."""
    if ctx is None or getattr(ctx, "store", None) is None:
        return
    try:
        from .. import knowledge as _k
        title = f"tool:{db}.{operation}"
        for e in _k.list_entries(ctx.store, category=_PATTERN_TAG):
            if e["title"] == title:
                _k.remove(ctx.store, e["id"])
        _k.add(ctx.store,
               f"db={db} op={operation} rejected args "
               f"{sorted(params or {})}: {err}",
               category=_PATTERN_TAG, title=title,
               tags=[_PATTERN_TAG, db, operation])
    except Exception:
        pass  # learning must never break the tool call


def _learned(ctx: Any, db: str) -> list[dict[str, str]]:
    if ctx is None or getattr(ctx, "store", None) is None:
        return []
    try:
        from .. import knowledge as _k
        rows = _k.list_entries(ctx.store, category=_PATTERN_TAG)
        return [{"title": e["title"], "content": e["content"]}
                for e in rows
                if db in (e.get("tags") or [])][-10:]
    except Exception:
        return []


def op_class(db: str, operation: str) -> str:
    """'read' | 'mutate' | 'unknown' — the gate's unit of decision."""
    reg = REGISTRY.get(db)
    if reg and operation == "help":
        return "read"
    if not reg or operation not in reg["ops"]:
        return "unknown"
    return "mutate" if operation in reg["mutate"] else "read"


def list_ops(db: str) -> list[str]:
    reg = REGISTRY.get(db)
    return sorted(reg["ops"]) if reg else []


# canonical param -> plausible alternates a model sends. Ops keep
# strict signatures; dispatch normalizes once so 'text' vs 'content'
# is not a tool error — the same tolerance the graph tools got.
_ALIASES: dict[str, tuple[str, ...]] = {
    "content": ("text", "note", "fact", "body", "value", "message"),
    "quote": ("user_said", "user_quote", "said", "evidence"),
    "memory_id": ("id", "mem_id"),
    "entry_id": ("id", "knowledge_id"),
    "node_id": ("id", "node", "query", "center"),
    "radius": ("depth", "hops", "max_depth"),
    "max_hops": ("max_depth", "depth", "hops"),
    "node_ids": ("ids", "nodes", "node_list"),
    "label_contains": ("query", "label", "contains", "name"),
    "source": ("src", "from", "start", "a"),
    "target": ("dst", "to", "end", "b"),
    "query": ("q", "term"),
    "limit": ("n", "count", "max_results"),
    # result rows carry `id`/`slug`/`name` — a model hydrating one
    # sends the field name it just read, not the op's formal
    "spell": ("id", "spell_id", "slug", "name"),
    "pack": ("pack_id", "id", "name", "package"),
    "name": ("skill", "skill_name", "id"),
    "path": ("file", "file_path", "filename"),
}


def _alias_params(fn: Any, params: dict[str, Any]) -> dict[str, Any]:
    """Rename alias keys to the op's canonical params. A canonical arg
    always wins; an alias arriving alongside it is discarded rather
    than left to trip the bind."""
    import inspect
    sig = inspect.signature(fn)
    formal = set(sig.parameters)
    out = dict(params)
    for canon, alts in _ALIASES.items():
        if canon not in formal:
            continue
        for a in alts:
            if a not in out or a in formal:   # a real param is no alias
                continue
            if canon in out:
                del out[a]
            else:
                out[canon] = out.pop(a)
            break
    return out


def _lift_graph_params(operation: str, params: dict[str, Any]) -> None:
    """Small models misplace arguments: graph_id tucked inside the
    edge/node dict (the write then silently lands in the DEFAULT graph),
    or edge/node fields sent flat. Normalise both in place."""
    if (operation == "add_edge" and "edge" not in params
            and "source" in params and "target" in params):
        params["edge"] = {k: params.pop(k) for k in list(params)
                          if k != "graph_id"}
    # `graph:"my-graph"` is the model's natural spelling of graph_id —
    # without this the call errors and the retry drops the selector,
    # silently writing to the DEFAULT graph (merge's `graph` is a dict)
    if isinstance(params.get("graph"), str) and "graph_id" not in params:
        params["graph_id"] = params.pop("graph")
    for key in ("edge", "node", "graph"):
        inner = params.get(key)
        if isinstance(inner, dict) and "graph_id" in inner:
            gid = inner.pop("graph_id")
            params.setdefault("graph_id", gid)


def dispatch(ctx: Any, db: str, operation: str,
             params: dict[str, Any] | None = None) -> dict[str, Any]:
    """Validate + invoke. ctx is the per-turn ToolContext — handlers
    pull their store/service handles from it."""
    reg = REGISTRY.get(db)
    if reg is None:
        raise CatalogError(
            "unknown_db",
            f"unknown db '{db}' — available: {sorted(REGISTRY)}")
    if operation == "help":
        res = help_for(db)
        want = (params or {}).get("op") or (params or {}).get(
            "operation") or (params or {}).get("topic")
        rows = [r for r in res["operations"] if r["op"] == want]
        if rows:   # one op asked for — don't resend the whole manual
            res["operations"] = rows
            res.pop("guide", None)
        learned = _learned(ctx, db)
        if learned:
            res["learned"] = learned
        return {"ok": True, "db": db, "operation": "help",
                "result": res}
    fn = reg["ops"].get(operation)
    if fn is None:
        raise CatalogError(
            "unknown_operation",
            f"db '{db}' has no operation '{operation}' — "
            f"ops: {sorted(reg['ops'])} (or 'help')")
    import inspect
    params = dict(params or {})
    # db=graph ops all accept an optional graph_id selecting WHICH
    # graph — peeled here so the op signatures stay graph-agnostic
    # (create takes it as its own named arg)
    if db == "graph":
        _lift_graph_params(operation, params)
    gid = params.pop("graph_id", None) if db == "graph" else None
    if db == "graph" and operation == "create" and gid:
        params["graph_id"] = gid
        gid = None
    params = _alias_params(fn, params)
    # arg-shape errors are bad_args — bind BEFORE calling so a
    # TypeError raised inside the op (a real bug) can't masquerade as
    # the model's fault
    # a READ op sent with recognized params plus extras (`offset`,
    # `full`, `node`…) runs on what it understands and says what it
    # dropped — an arg error here costs a retry round-trip for nothing.
    # Mutations stay strict, and a call with NO recognized key is still
    # bad_args: there the model's intent is genuinely unknown.
    ignored: list[str] = []
    formal = [p for p in inspect.signature(fn).parameters.values()
              if p.name != "ctx"]
    if operation not in reg["mutate"] and not any(
            p.kind == p.VAR_KEYWORD for p in formal):
        names = {p.name for p in formal}
        extra = sorted(k for k in params if k not in names)
        if extra and (not names or any(k in names for k in params)):
            ignored = extra
            params = {k: v for k, v in params.items() if k in names}
    try:
        inspect.signature(fn).bind(ctx, **(params or {}))
    except TypeError as e:
        psig = ", ".join(
            str(p) for p in inspect.signature(fn).parameters.values()
            if p.name != "ctx")
        _record_pattern(ctx, db, operation, params, e)
        raise CatalogError(
            "bad_args",
            f"{e} — {operation}({psig}) "
            f"(sent keys: {sorted(params or {})})")
    try:
        if db == "graph":
            with graph.use_graph(gid):
                result = fn(ctx, **(params or {}))
        else:
            result = fn(ctx, **(params or {}))
    except (CatalogError, ValueError) as e:
        code = getattr(e, "code", "")
        if code == "bad_args" or isinstance(e, ValueError):
            _record_pattern(ctx, db, operation, params, e)
        raise
    out = {"ok": True, "db": db, "operation": operation, "result": result}
    if ignored:
        psig = ", ".join(str(p) for p in formal)
        out["ignored_params"] = ignored
        out["note"] = (f"ran without {ignored} — {operation}({psig}); "
                       "the result stands, don't resend")
    return out


def op_names() -> dict[str, list[str]]:
    return {db: sorted(r["ops"]) for db, r in REGISTRY.items()}
