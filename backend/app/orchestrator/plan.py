# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""ExecutionPlan — the immutable run input (MODULES.md §plan).

Compile once, run the plan. Frozen dataclasses: a run binds plan_hash +
the doc revision; editing the file produces a NEW plan on the next cast,
never mutates an in-flight run.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from types import MappingProxyType
from typing import Any

from .models import PortDecl, dumps


def route_port_id(name: str) -> str:
    """Route display name → out-port id. Alphanumerics and
    underscore survive; anything else folds to '_'
    ('Re-dock!' → 'Re_dock_'). Used by the compiler, the
    router executor, and dead-edge evaluation."""
    import re
    return re.sub(r"[^A-Za-z0-9_]", "_", str(name)).strip("_")



@dataclass(frozen=True)
class PlanNode:
    """One executable unit. For blueprint-expanded nodes the id is
    namespaced (bp_1/inner) and `origin` records which file owns the
    log stream — the *calling* runbook, never the blueprint file."""
    id: str
    ref: str
    kind: str                                    # tool | script
    language: str = ""                           # python | r | bash | ''
    entry_fn: str = ""                           # @node fn or hub function_name
    title: str = ""
    description: str = ""
    code: str = ""                               # script nodes
    params: dict[str, Any] = field(default_factory=dict)
    in_ports: tuple[PortDecl, ...] = ()
    out_ports: tuple[PortDecl, ...] = ()
    deps: tuple[str, ...] = ()                   # plan-node ids
    env: dict[str, Any] = field(default_factory=dict)
    resources: dict[str, Any] = field(default_factory=dict)
    policy: dict[str, Any] = field(default_factory=dict)   # retry/optional/when/on_fail
    origin_file: str = ""                        # the file whose run owns logs
    via_blueprint: str = ""                      # 'name@version' when inlined
    # declared tunables (ROUTER_AND_OPTIMIZER §4) — [{"port", "type",
    # "min", "max", "choices"}]. Only these ports may be overridden by
    # a rerun; everything else the controller rejects.
    tunables: tuple[dict[str, Any], ...] = ()

    def __post_init__(self) -> None:
        # frozen dataclass only freezes attribute *assignment* — a plain
        # dict field is still mutable. Plans are the immutable run input,
        # so the dicts become read-only views too.
        for f_ in ("params", "env", "resources", "policy"):
            v = getattr(self, f_)
            if isinstance(v, dict) and not isinstance(v, MappingProxyType):
                object.__setattr__(self, f_, MappingProxyType(dict(v)))
        object.__setattr__(self, "tunables", tuple(
            MappingProxyType(dict(t)) if isinstance(t, dict) else t
            for t in self.tunables))

    def input_binding(self, port_id: str) -> dict[str, Any] | None:
        """Where this input's value comes from, resolved at compile:
        {"kind": "edge", "src_node": ..., "src_port": ...} |
        {"kind": "param"|"default", "value": ...} | None (required+unbound)"""
        return self.params.get("__bind", {}).get(port_id)


@dataclass(frozen=True)
class ExecutionPlan:
    plan_hash: str
    source_path: str                             # the .runbook cast
    nodes: tuple[PlanNode, ...] = ()
    edges: tuple[tuple[str, str], ...] = ()      # (from node.port, to node.port)
    order: tuple[str, ...] = ()                  # topo order of node ids
    levels: tuple[tuple[str, ...], ...] = ()     # parallel tiers
    blueprints: dict[str, str] = field(default_factory=dict)  # bp_id → ref@ver
    errors: tuple[dict[str, Any], ...] = ()      # CompileError dicts — block
    warnings: tuple[dict[str, Any], ...] = ()    # advisory CompileError dicts —
                                               # surfaced in the node's log,
                                               # the run proceeds
    flags_snapshot: dict[str, Any] = field(default_factory=dict)
    execution_mode: str = "dag"                  # dag (parallel) | sequential (one at a time)

    @property
    def ok(self) -> bool:
        return not self.errors

    def node(self, node_id: str) -> PlanNode | None:
        for n in self.nodes:
            if n.id == node_id:
                return n
        return None

    def to_dict(self) -> dict[str, Any]:
        return {
            "plan_hash": self.plan_hash,
            "source_path": self.source_path,
            "order": list(self.order),
            "levels": [list(lv) for lv in self.levels],
            "blueprints": self.blueprints,
            "errors": list(self.errors),
            "warnings": list(self.warnings),
            "execution_mode": self.execution_mode,
            "nodes": [
                {
                    "id": n.id, "ref": n.ref, "kind": n.kind,
                    "language": n.language, "title": n.title,
                    "deps": list(n.deps), "origin_file": n.origin_file,
                }
                for n in self.nodes
            ],
        }


def plan_hash(nodes: list[PlanNode], edges: list[tuple[str, str]]) -> str:
    """Deterministic fingerprint — sorted canonical JSON (TESTING:
    compile determinism)."""
    canon = dumps({
        "nodes": [
            {
                "id": n.id, "ref": n.ref, "params": n.params,
                "in": [p.to_dict() for p in n.in_ports],
                "out": [p.to_dict() for p in n.out_ports],
                "deps": sorted(n.deps),
            }
            for n in sorted(nodes, key=lambda x: x.id)
        ],
        "edges": sorted(edges),
    })
    return hashlib.sha256(canon.encode()).hexdigest()[:16]


def node_sig(n: PlanNode, edges) -> str:
    """Per-node fingerprint for cone resume. plan_hash moves whenever
    ANY node is edited — editing a downstream node must not invalidate
    the upstream's artifacts. This sig covers what actually determines
    the node's outputs: its own definition plus its in-edges (rewiring
    invalidates)."""
    ins = sorted((f, t) for f, t in edges if t.split(".", 1)[0] == n.id)
    canon = dumps({
        "ref": n.ref, "kind": n.kind, "language": n.language,
        "entry_fn": n.entry_fn, "code": n.code, "params": n.params,
        "in": [p.to_dict() for p in n.in_ports],
        "out": [p.to_dict() for p in n.out_ports],
        "deps": sorted(n.deps),
        "in_edges": ins,
    })
    return hashlib.sha256(canon.encode()).hexdigest()[:16]


def upstream_cone(plan: ExecutionPlan, node_id: str) -> set[str]:
    """Transitive upstream of node_id over edges AND deps — deps carry
    implicit refs (e.g. gate rule sources) that have no edge but whose
    artifacts the node still reads."""
    preds: dict[str, set[str]] = {n.id: set(n.deps) for n in plan.nodes}
    for frm, to in plan.edges:
        preds.setdefault(to.split(".", 1)[0], set()).add(
            frm.split(".", 1)[0])
    cone: set[str] = set()
    stack = [node_id]
    while stack:
        for u in preds.get(stack.pop(), ()):
            if u in preds and u not in cone:
                cone.add(u)
                stack.append(u)
    return cone


def check_tunable_overrides(plan: ExecutionPlan, frm: str,
                            overrides: dict) -> str | None:
    """ROUTER_AND_OPTIMIZER §3–4: every override key must be a declared
    tunable of a node inside `from`'s descendant set (the child rerun
    can only touch what re-executes), an unwired in-port, and the value
    must satisfy the tunable's type and range. Returns an error string
    or None — used by the router's verdict gate AND the controller.

    Declaration lives in two places: the node's own 'tunables' (pack
    authors mark ports optimizable) or any plan router's 'tunables'
    param ({target: 'node.port', ...}) — the runbook author declaring
    the search space in the Optimize tab IS consent. Wired-port and
    downstream-cone checks apply either way."""
    targets = downstream_cone(plan, frm) | {str(frm)}
    edge_feeds = {to for _, to in plan.edges}
    router_space: dict[str, Any] = {}
    for pn in plan.nodes:
        if pn.ref == "sys:agent:router":
            for t in (pn.params.get("tunables") or []):
                if hasattr(t, "get") and t.get("target"):
                    router_space[str(t["target"])] = t
    for key, value in (overrides or {}).items():
        nn, _, pp = str(key).partition(".")
        node = plan.node(nn)
        if node is None:
            return f"override {key!r}: no node {nn!r} in the plan"
        if nn not in targets:
            return (f"override {key!r}: {nn!r} is not in {frm!r}'s "
                    f"descendant set — the child run could never "
                    f"apply it")
        if pp in {p.id for p in node.in_ports}:
            if f"{nn}.{pp}" in edge_feeds:
                return (f"override {key!r} is a WIRED input — an edge "
                        f"beats a pin, so the override would silently "
                        f"do nothing")
        elif not (node.ref.startswith("sys:data:") and pp in node.params):
            return (f"override {key!r}: {nn!r} has no in-port {pp!r} "
                    f"— tunables are declared as ports (sys:data:* "
                    f"params like 'molecule.value' also tune: the pin "
                    f"re-emits the literal on rerun)")
        tun = {t.get("port"): t for t in node.tunables
               if hasattr(t, "get")}
        decl = tun.get(pp) or router_space.get(f"{nn}.{pp}")
        if decl is None:
            return (f"override {key!r}: port {pp!r} is not a "
                    f"declared tunable of {nn!r} — declare it in the "
                    f"node def's 'tunables' or the router's Optimize "
                    f"tab")
        err = _tunable_typecheck(key, value, decl)
        if err:
            return err
    return None


def _tunable_typecheck(key: str, value: Any, t: dict) -> str | None:
    # router-declared 'values' is a choice list by another name
    vals = t.get("values")
    if vals is not None:
        vals = list(vals)
        if vals and value not in vals:
            return f"override {key!r}: {value!r} not in values {vals}"
        return None
    ty = str(t.get("type") or "")
    if ty == "choice":
        choices = list(t.get("choices") or [])
        if choices and value not in choices:
            return (f"override {key!r}: {value!r} not in "
                    f"choices {choices}")
        return None
    if ty in ("int", "float", "number"):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return f"override {key!r}: {value!r} is not numeric"
        if ty == "int" and not float(value).is_integer():
            return f"override {key!r}: {value!r} is not an int"
        if t.get("min") is not None and value < t["min"]:
            return f"override {key!r}: {value!r} < min {t['min']}"
        if t.get("max") is not None and value > t["max"]:
            return f"override {key!r}: {value!r} > max {t['max']}"
        return None
    if ty == "str" and not isinstance(value, str):
        return f"override {key!r}: {value!r} is not a string"
    if ty == "bool" and not isinstance(value, bool):
        return f"override {key!r}: {value!r} is not a bool"
    # untyped range declaration (router {target, min, max, step}):
    # min/max still constrain numeric values
    if not ty and (t.get("min") is not None or t.get("max") is not None):
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return f"override {key!r}: {value!r} is not numeric"
        if t.get("min") is not None and value < t["min"]:
            return f"override {key!r}: {value!r} < min {t['min']}"
        if t.get("max") is not None and value > t["max"]:
            return f"override {key!r}: {value!r} > max {t['max']}"
    return None


def downstream_cone(plan: ExecutionPlan, node_id: str) -> set[str]:
    """Transitive downstream of node_id — edges AND reverse deps: a
    node that *depends on* node_id is downstream even with no edge
    (the router's `inputs[]` refs, gate rule sources). Mirror image
    of upstream_cone; `cast_from` uses it to pick the sub-plan."""
    succ: dict[str, set[str]] = {}
    for n in plan.nodes:
        for d in n.deps:
            succ.setdefault(d, set()).add(n.id)
    for frm, to in plan.edges:
        succ.setdefault(frm.split(".", 1)[0], set()).add(
            to.split(".", 1)[0])
    cone: set[str] = set()
    stack = [node_id]
    while stack:
        for d in succ.get(stack.pop(), ()):
            if d not in cone:
                cone.add(d)
                stack.append(d)
    return cone
