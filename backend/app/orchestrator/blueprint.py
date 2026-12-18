# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""BlueprintFlattener — a .blueprint node inlines into the caller's plan
(CANVAS_AND_ORCHESTRATOR §blueprint execution). It does NOT spawn a
nested run: inner-node granularity is what resume, status rings, and
per-node scheduling need.

Rules:
  - namespaced ids: outer node `bp_1` → inner nodes `bp_1/<inner_id>`
  - interface.in/out[].maps_to rewires caller edges to inner sockets
  - interface.exposes[].maps_to substitutes caller params into inner params
  - LOG ATTRIBUTION: every inlined node carries origin_file = the
    *calling* runbook — blueprint internals log to the caller's
    run_events, never the blueprint file (the caller owns the run)
  - nesting composes: bp inside bp gets `bp_1/sub_2/leaf` ids

Namespace contract: `inline(doc, prefix=p)` returns every node and edge
ref already carrying `p`. Each level namespaces exactly once — callers
never re-prefix a returned id (that was the `top/top/leaf` bug).
"""

from __future__ import annotations

from dataclasses import replace
from typing import Any, Callable

from .runbook import RunbookDoc, RbNode, RbEdge, parse_runbook

# ref → runbook/blueprint resolver. The route layer supplies a real one
# (filesystem + hub); tests pass a dict lookup. None → not a blueprint.
BlueprintResolver = Callable[[str], dict[str, Any] | str | None]


def _map_ref(prefix: str, mapped: str) -> str:
    """Interface maps_to is in blueprint-local space ('inner.port') —
    resolve it into the caller namespace."""
    return f"{prefix}{mapped}"


class BlueprintFlattener:
    def __init__(self, resolve: BlueprintResolver) -> None:
        self.resolve = resolve
        self._cache: dict[str, RunbookDoc | None] = {}

    def inline(
        self,
        doc: RunbookDoc,
        *,
        caller_path: str,
        depth: int = 0,
        prefix: str = "",
    ) -> tuple[list[RbNode], list[RbEdge], dict[str, str], list[dict[str, Any]]]:
        """Splice every blueprint node in `doc` into caller space.
        Returns (flat_nodes, flat_edges, bp_map {ns→ref}, errors).
        All returned node ids and edge refs already include `prefix`."""
        errors: list[dict[str, Any]] = []
        bp_map: dict[str, str] = {}
        if depth > 8:
            return [], [], {}, [{"code": "blueprint_depth",
                                 "message": "blueprint nesting deeper than 8"}]

        bp_docs: dict[str, RunbookDoc] = {}   # outer node id → blueprint doc
        out_nodes: list[RbNode] = []
        out_edges: list[RbEdge] = []

        # ── nodes ────────────────────────────────────────────────
        for node in doc.nodes:
            bp_doc = self._bp_doc(node)
            if bp_doc is None:
                # plain node — carry the prefix verbatim, no rewrite
                out_nodes.append(
                    replace(node, id=f"{prefix}{node.id}") if prefix else node)
                continue
            bp_docs[node.id] = bp_doc
            ns = f"{prefix}{node.id}"
            bp_map[ns] = node.ref

            inner_nodes, inner_edges, inner_map, inner_errs = self.inline(
                bp_doc, caller_path=caller_path, depth=depth + 1,
                prefix=f"{ns}/",
            )
            errors.extend(inner_errs)
            bp_map.update(inner_map)

            exposes = {
                str(e.get("maps_to") or ""): e
                for e in bp_doc.interface.exposes if isinstance(e, dict)
            }
            for inner in inner_nodes:
                params = dict(inner.params)
                # interface.exposes: caller param → inner param value.
                # ids returned by the recursion are `ns/<local path>`;
                # exposes target DIRECT children (deeper refs belong to
                # the nested bp's own interface contract).
                local = inner.id[len(ns) + 1:]
                for maps_to, spec in exposes.items():
                    tgt_node = maps_to.split(".")[0]
                    if "/" not in local and tgt_node == local:
                        key = maps_to.split(".")[-1]
                        params[key] = node.params.get(
                            str(spec.get("id")), spec.get("default"))
                out_nodes.append(replace(
                    inner, params=params,
                    raw={**inner.raw,
                         "_origin_file": caller_path,
                         "_via_blueprint": node.ref},
                ))
            # edges inside the blueprint are already fully namespaced
            out_edges.extend(inner_edges)

        # ── edges — rewired once, both ends if both are blueprints ──
        for e in doc.edges:
            snode, sport = e.src
            dnode, dport = e.dst
            from_ref = f"{prefix}{e.from_ref}"
            to_ref = f"{prefix}{e.to_ref}"

            if snode in bp_docs:
                mapped = self._iface_map(bp_docs[snode], "out").get(sport)
                if not mapped:
                    errors.append({"code": "unmapped_output", "node_id": snode,
                                   "socket": sport,
                                   "message": f"blueprint output '{sport}' has no maps_to"})
                    continue
                from_ref = _map_ref(f"{prefix}{snode}/", mapped)
            if dnode in bp_docs:
                mapped = self._iface_map(bp_docs[dnode], "in").get(dport)
                if not mapped:
                    errors.append({"code": "unmapped_input", "node_id": dnode,
                                   "socket": dport,
                                   "message": f"blueprint input '{dport}' has no maps_to"})
                    continue
                to_ref = _map_ref(f"{prefix}{dnode}/", mapped)
            out_edges.append(RbEdge(
                id=f"{prefix}{e.id}", from_ref=from_ref, to_ref=to_ref))

        # ── required interface inputs must be wired ───────────────
        for node in doc.nodes:
            bp_doc = bp_docs.get(node.id)
            if bp_doc is None:
                continue
            wired = {e.dst[1] for e in doc.edges if e.dst[0] == node.id}
            inner_by_id = {n.id: n for n in bp_doc.nodes}
            for spec in bp_doc.interface.inputs:
                if not isinstance(spec, dict):
                    continue
                iid = str(spec.get("id"))
                maps_to = str(spec.get("maps_to") or "")
                tgt_node, _, tgt_port = maps_to.partition(".")
                tgt = inner_by_id.get(tgt_node)
                if tgt is None:
                    continue
                required = any(p.id == tgt_port and p.required for p in tgt.inputs)
                if required and iid not in wired:
                    errors.append({
                        "code": "missing_required", "node_id": node.id,
                        "socket": iid,
                        "message": f"required input '{iid}' on blueprint {node.ref} is unlinked",
                    })

        return out_nodes, out_edges, bp_map, errors

    # -- helpers ------------------------------------------------------

    def _iface_map(self, bp_doc: RunbookDoc, direction: str) -> dict[str, str]:
        specs = bp_doc.interface.inputs if direction == "in" else bp_doc.interface.outputs
        return {
            str(s.get("id")): str(s.get("maps_to") or "")
            for s in specs if isinstance(s, dict) and s.get("maps_to")
        }

    def _bp_doc(self, node: RbNode) -> RunbookDoc | None:
        if node.kind not in ("tool", "script") or not node.ref or node.ref.startswith("sys:"):
            return None
        if node.ref in self._cache:
            return self._cache[node.ref]
        try:
            raw = self.resolve(node.ref)
        except Exception:
            raw = None
        if raw is None:
            return None
        try:
            doc = parse_runbook(raw, path=node.ref)
        except ValueError:
            doc = None
        self._cache[node.ref] = doc
        return doc
