# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Compiler — .runbook → ExecutionPlan (MODULES.md §compiler).

Stages, in order; each collects CompileError dicts and the plan still
returns — canvas renders errors as annotations, nothing raises past the
API boundary:

  1. schema shape (nodes/edges parse — done in parse_runbook)
  2. BlueprintFlattener.inline() — bp refs → namespaced plan nodes
  3. script-node analysis — code → ports when the node declares none
  4. edge type-check + required-socket satisfaction
  5. topo levels (Kahn) + cycle detection with path
  6. env/resource sanity
  7. plan_hash — deterministic canonical hash
"""

from __future__ import annotations

from dataclasses import replace
from itertools import chain
from typing import Any

from .analysis import analyze_code
from .analysis.r_lang import (defs_never_called as _r_defs_never_called,
                              function_names as _r_fn_names)
from .blueprint import BlueprintFlattener, BlueprintResolver
from .flags import OrchestratorFlags
from .infer import dtypes_compatible, port_role
from .models import CompileError, GATE_OPS, PortDecl
from .plan import ExecutionPlan, PlanNode, plan_hash
from .runbook import RunbookDoc, RbNode, RbEdge, parse_runbook

_LANG_BY_REF = {
    "sys:script:python": "python",
    "sys:script:r": "r",
    "sys:script:bash": "bash",
}

# `when` trigger conditions over dep outcomes — supervisor.py honors
# exactly these; anything else is a typo worth a compile error
_WHEN_VALUES = {
    "on_success", "on_failure", "on_failed",
    "always", "all_done", "never", "none", "false",
}


# param paths whose values name canvas nodes WITHOUT an edge — the
# scheduler can't order "capture/tag" references by dataflow, so the
# compiler lifts them into real deps (BLUEPRINT_BACKEND §2.4)
_TAG_DEP_TABLE = (
    # (ref, extractor(node) → iterable of tagged node ids)
    ("sys:blueprint:notebook",
     lambda n: (c.get("node") for c in (n.params.get("captures") or [])
                if isinstance(c, dict))),
    ("sys:blueprint:runbook",
     lambda n: chain(
         (v.get("node")
          for v in (n.params.get("input_map") or {}).values()
          if isinstance(v, dict) and v.get("kind") == "tag"),
         (v.get("tag")
          for v in (n.params.get("extra_inputs") or [])
          if isinstance(v, dict) and v.get("kind") == "tag"))),
    ("sys:blueprint:gate",
     lambda n: (r.get("node") for r in (n.params.get("rules") or [])
                if isinstance(r, dict))),
    ("sys:agent:router",
     lambda n: (i.get("node")
                for i in (n.params.get("inputs") or [])
                if isinstance(i, dict))),
)

# reverse-dep refs — validated against bad_ref, and the NAMED node gets
# a dep ON the referrer (flow direction, not data direction). A Router's
# routes[].node is the HANDOFF target: the router must run first so its
# activation exists when the target's `when` is evaluated. Making the
# router depend on the target instead inverted the flow (target ran
# unconditionally before the decision) and flagged a false cycle when
# the natural router→target edge existed.
_TAG_RDEP_TABLE = (
    ("sys:agent:router",
     lambda n: (r.get("node")
                for r in (n.params.get("routes") or [])
                if isinstance(r, dict))),
)

_NB_STAMP = {"none", "prefix", "suffix"}
_NB_MODE = {"append", "replace"}
_GATE_TIMEOUT = {"abort", "continue"}


def _defs_never_called(code: str) -> bool:
    """A python body that defines functions but whose top level never
    calls any of them — with no entry point the executor runs it as a
    script, so the defs are inert and the node 'succeeds' empty."""
    import ast
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return False
    defs = {n.name for n in tree.body
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
    if not defs:
        return False
    return not any(
        isinstance(c, ast.Call) and isinstance(c.func, ast.Name)
        and c.func.id in defs
        for n in tree.body
        if not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef,
                              ast.ClassDef))
        for c in ast.walk(n))


class Compiler:
    def __init__(
        self,
        flags: OrchestratorFlags | None = None,
        resolve_blueprint: BlueprintResolver | None = None,
        resolve_custom=None,
        resolve_runbook=None,
    ) -> None:
        self.flags = flags or OrchestratorFlags()
        self.flattener = BlueprintFlattener(resolve_blueprint or (lambda ref: None))
        # custom:<node_id> → installed pack entry (runtime_ref, params,
        # ports) — canvas stamps runtime_ref into ref at instantiate, but
        # saved docs and agent ops may carry the palette ref instead
        self.resolve_custom = resolve_custom or (lambda node_id: None)
        # (optional) runbook-path resolver → (text, resolved_path); the
        # service injects the ws-confined one per call so static
        # blueprint/loop body paths fold their content hash into
        # plan_hash (§8.2)
        self.resolve_runbook = resolve_runbook

    def compile(
        self,
        runbook: dict[str, Any] | str | RunbookDoc,
        *,
        source_path: str = "",
        caller_path: str | None = None,
        resolve_runbook=None,
        body_mode: bool = False,
    ) -> ExecutionPlan:
        doc = runbook if isinstance(runbook, RunbookDoc) else parse_runbook(
            runbook, path=source_path,
        )
        source = source_path or doc.path
        caller = caller_path or source          # the file that owns run logs
        errors: list[CompileError] = []
        warnings: list[CompileError] = []

        def err(code: str, message: str, node_id: str = "", socket: str = "") -> None:
            errors.append(CompileError(code=code, message=message,
                                       node_id=node_id, socket=socket))

        def warn(code: str, message: str, node_id: str = "", socket: str = "") -> None:
            warnings.append(CompileError(code=code, message=message,
                                         node_id=node_id, socket=socket))

        if len(doc.nodes) > self.flags.max_nodes:
            err("too_many_nodes",
                f"{len(doc.nodes)} nodes exceeds max_nodes={self.flags.max_nodes}")

        # 2 — flatten blueprints
        flat_nodes, flat_edges, bp_map, bp_errors = self.flattener.inline(
            doc, caller_path=caller,
        )
        for e in bp_errors:
            errors.append(CompileError(**{k: v for k, v in e.items()
                                          if k in CompileError.__dataclass_fields__}))
        _ = bp_map

        # gate rules with no node read the value wired into the gate's
        # own `in` socket — the common case (score → gate) shouldn't
        # need the source named twice. Resolved here so validation,
        # implicit deps and the executor all see an explicit node.
        wired_in = {e.dst[0]: e.src[0] for e in flat_edges
                    if e.dst[1] == "in"}
        for i, n in enumerate(flat_nodes):
            if n.ref != "sys:blueprint:gate" or n.id not in wired_in:
                continue
            rules = n.params.get("rules")
            if not isinstance(rules, list) or not any(
                    isinstance(r, dict) and not r.get("node")
                    for r in rules):
                continue
            flat_nodes[i] = replace(n, params={**n.params, "rules": [
                {**r, "node": wired_in[n.id]}
                if isinstance(r, dict) and not r.get("node") else r
                for r in rules]})

        # 3 — derive ports for script nodes from their code
        specs: dict[str, PlanNode] = {}
        seen_ids: set[str] = set()
        for n in flat_nodes:
            if n.id in seen_ids:
                err("duplicate_node_id", f"node id '{n.id}' declared twice", n.id)
                continue
            seen_ids.add(n.id)
            # '.' and '\' are illegal in ids: 'node.port' refs parse on
            # the first '.', and ids land in filesystem paths — a dot or
            # backslash silently mis-wires edges or escapes dirs
            if "." in n.id or "\\" in n.id or "\x00" in n.id:
                err("bad_node_id",
                    f"node id '{n.id}' may not contain '.', '\\' or NUL", n.id)
                continue
            when = str(n.when or "").lower()
            if when and when not in _WHEN_VALUES:
                err("bad_when", f"unknown when '{n.when}' "
                                f"({'|'.join(sorted(_WHEN_VALUES))})", n.id)
            self._validate_blueprint_params(n, err)
            specs[n.id] = self._plan_node(n, caller, err, doc.env,
                                          resolve_runbook)
            ps = specs[n.id]
            # R's `function_name` doubles as a label ('r_script') on
            # script nodes — only a name backed by a real
            # `fn <- function(` counts as an entry point
            if (ps.code
                    and ((ps.language == "python" and not ps.entry_fn
                          and _defs_never_called(ps.code))
                         or (ps.language == "r"
                             and ps.entry_fn not in _r_fn_names(ps.code)
                             and _r_defs_never_called(ps.code)))):
                warn("never_called",
                     f"node '{n.id}' defines function(s) but never calls "
                     "them and has no function_name — it runs as a script "
                     "and will produce no outputs. Set params.function_name "
                     "(or call the function at the end of the script).",
                     n.id)

        # 4 — edge validation + dep wiring
        dep_edges: list[tuple[str, str]] = []
        deps_of: dict[str, set[str]] = {nid: set() for nid in specs}
        fed_inputs: dict[str, set[str]] = {nid: set() for nid in specs}
        for e in flat_edges:
            sn, sp = e.src
            dn, dp = e.dst
            if sn == dn:
                err("self_loop", "node cannot connect to itself", sn, sp)
                continue
            src = specs.get(sn)
            dst = specs.get(dn)
            if src is None:
                err("bad_ref", f"edge source '{e.from_ref}' has no node", dn)
                continue
            if dst is None:
                err("bad_ref", f"edge target '{e.to_ref}' has no node", dn)
                continue
            out_port = next((p for p in src.out_ports if p.id == sp), None)
            in_port = next((p for p in dst.in_ports if p.id == dp), None)
            if out_port is None:
                err("bad_socket", f"node '{sn}' has no output '{sp}'", sn, sp)
                continue
            if in_port is None:
                err("bad_socket", f"node '{dn}' has no input '{dp}'", dn, dp)
                continue
            if in_port.role == "sink" and not src.ref.startswith(
                    ("sys:data:", "sys:chem:")):
                # out_file/png_path/csv_path… are DESTINATIONS the node
                # writes — feeding a produced ARTIFACT into one hands
                # the node the upstream file's path to overwrite (the
                # umap.h5ad → plot.png_path bug). A literal-carrier edge
                # (sys:data:/sys:chem:) is fine — it resolves to the
                # literal VALUE ("use this path"), same as a param;
                # every other source must set it via params, not an edge.
                err("sink_port",
                    f"'{dn}.{dp}' is an output-destination param, not a "
                    f"data input — set it on the node (set_param) or "
                    f"feed it a literal (sys:data:*); wiring "
                    f"'{e.from_ref}' in would clobber that artifact",
                    dn, dp)
                continue
            if not in_port.multi and dp in fed_inputs[dn]:
                err("multi_link", f"input '{dn}.{dp}' accepts one edge", dn, dp)
                continue
            if not dtypes_compatible(out_port.dtype, in_port.dtype,
                                     strict=self.flags.strict_types):
                if self.flags.strict_types:
                    err("type_mismatch",
                        f"{out_port.dtype} → {in_port.dtype} not compatible",
                        dn, dp)
                    continue
                # advisory default — a dtype mismatch is a hint, not a
                # refusal: scientists wire a string into an int port to
                # parse it all the time. The edge still wires; the
                # warning lands in the node's log + canvas annotation.
                warn("type_mismatch",
                     f"{out_port.dtype} → {in_port.dtype} may not be compatible",
                     dn, dp)
            fed_inputs[dn].add(dp)
            deps_of[dn].add(sn)
            dep_edges.append((e.from_ref if "/" not in e.from_ref else e.from_ref,
                              e.to_ref))

        # required sockets: edge or a REAL value covers them. For data
        # ports a "" default is an 'unset' sentinel, not a value —
        # `h5ad=""` unwired used to pass compile and then die at run
        # time on 'h5ad is not a file'.
        for nid, pn in specs.items():
            for p in pn.in_ports:
                if p.id in fed_inputs[nid]:
                    continue
                if p.role == "data":
                    if not p.required and p.default != "":
                        continue
                    pv = pn.params.get(p.id)
                    if pv is not None and pv != "":
                        continue
                    missing = True
                else:
                    if not p.required:
                        continue
                    missing = p.default is None and p.id not in pn.params
                if missing:
                    if body_mode:
                        # a loop/blueprint body's unwired inputs are
                        # its INTERFACE — item binding + input_map
                        # fill them at dispatch. Surface them as
                        # iface hints, not errors.
                        warn("iface_input",
                             f"unwired required input "
                             f"'{nid}.{p.id}' — bound by the "
                             f"caller", nid, p.id)
                    else:
                        err("missing_required",
                            f"required input '{p.id}' is unlinked",
                            nid, p.id)

        # implicit tag deps — params that name nodes without an edge
        # (notebook captures, blueprint input_map tags, router refs)
        # must still ORDER the graph; they join deps (and therefore
        # cycle detection) but never the data edges
        for n in flat_nodes:
            pn = specs.get(n.id)
            if pn is None:
                continue
            for ref, extract in _TAG_DEP_TABLE:
                if pn.ref != ref:
                    continue
                for tag in extract(n):
                    if not tag:
                        continue
                    tag = str(tag)
                    if tag not in specs:
                        err("bad_ref",
                            f"tagged node '{tag}' does not exist",
                            n.id)
                        continue
                    deps_of[n.id].add(tag)
        # flow-direction refs run AFTER every forward dep exists: the
        # named node is ordered behind the referrer — unless the
        # referrer already (transitively) depends on it, in which case
        # the ordering holds and a reverse edge would only fabricate a
        # cycle in a doc that always compiled
        for n in flat_nodes:
            pn = specs.get(n.id)
            if pn is None:
                continue
            for ref, extract in _TAG_RDEP_TABLE:
                if pn.ref != ref:
                    continue
                for tag in extract(n):
                    if not tag:
                        continue
                    tag = str(tag)
                    if tag not in specs:
                        err("bad_ref",
                            f"tagged node '{tag}' does not exist",
                            n.id)
                    elif tag != n.id and not _reaches(
                            deps_of, n.id, tag):
                        deps_of[tag].add(n.id)

        # 5 — topo + cycle check
        order, levels, cyc = _topo(list(specs), deps_of)
        if cyc:
            err("cycle", "circular dependency: " + " → ".join(cyc))
        # deps land on the frozen PlanNodes
        nodes = [
            PlanNode(**{**specs[nid].__dict__, "deps": tuple(sorted(deps_of[nid]))})
            for nid in specs
        ]

        edges_canon = sorted(
            (e.from_ref, e.to_ref) for e in flat_edges
            if e.src[0] in specs and e.dst[0] in specs
        )
        phash = plan_hash(nodes, edges_canon)
        bp_refs = {ns: ref for ns, ref in bp_map.items()}

        # schema_hints.execution_mode — "sequential" runs one node at a
        # time in topo order (the Run-all button as a pipeline); unset
        # falls back to the deployment flag, defaulting to parallel dag.
        hint = str(doc.schema_hints.get("execution_mode") or "").lower()
        if hint in ("sequential", "seq", "serial"):
            exec_mode = "sequential"
        elif hint in ("", "dag", "parallel"):
            exec_mode = "sequential" if self.flags.sequential_default else "dag"
        else:
            err("bad_execution_mode",
                f"unknown execution_mode '{hint}' (dag|sequential)")
            exec_mode = "dag"

        return ExecutionPlan(
            plan_hash=phash,
            source_path=source,
            nodes=tuple(nodes),
            edges=tuple(edges_canon),
            order=tuple(order),
            levels=tuple(tuple(lv) for lv in levels),
            blueprints=bp_refs,
            errors=tuple(e.to_dict() for e in errors),
            warnings=tuple(w.to_dict() for w in warnings),
            flags_snapshot=self.flags.snapshot(),
            execution_mode=exec_mode,
        )

    def compile_node(
        self,
        runbook: dict[str, Any] | str | RunbookDoc,
        node_id: str,
        *,
        source_path: str = "",
    ) -> ExecutionPlan:
        """cast_node path — a one-node plan. Upstream inputs resolve from
        artifacts at dispatch (resume semantics), so the plan contains
        just this node with its edges recorded as external inputs."""
        plan = self.compile(runbook, source_path=source_path)
        target = plan.node(node_id)
        if target is None:
            return ExecutionPlan(
                plan_hash="", source_path=source_path,
                errors=({"code": "bad_ref", "message": f"no node '{node_id}'",
                         "node_id": node_id, "socket": ""},),
            )
        solo = ExecutionPlan(
            plan_hash=plan.plan_hash,        # same graph → same hash (resume key)
            source_path=plan.source_path,
            nodes=(target,),
            edges=plan.edges,
            order=(node_id,),
            levels=((node_id,),),
            blueprints=plan.blueprints,
            errors=plan.errors,
            warnings=plan.warnings,
            flags_snapshot=plan.flags_snapshot,
            execution_mode=plan.execution_mode,
        )
        return solo

    # -- internals ------------------------------------------------------

    def _plan_node(self, n: RbNode, caller: str, err,
                   doc_env: dict[str, Any] | None = None,
                   resolve_runbook=None) -> PlanNode:
        ref = n.ref
        params = n.params
        n_inputs, n_outputs = n.inputs, n.outputs
        # precedence: doc-level defaults < pack entry < node env — a pack
        # that pins its interpreter wins over the toolbar select; a node
        # that names its own wins over both
        env = {**(doc_env or {}), **n.env}
        if ref.startswith("custom:"):
            # palette ref reached compile — resolve against the user's
            # installed set; the entry supplies runtime_ref → language,
            # plus code/env/ports the doc may not carry
            entry = self.resolve_custom(ref.split(":", 1)[1])
            if entry:
                ref = str(entry.get("runtime_ref") or ref)
                params = {**entry.get("params", {}), **n.params}
                env = {**(doc_env or {}), **entry.get("env", {}), **n.env}
                if not n_inputs and entry.get("in"):
                    n_inputs = entry["in"]
                if not n_outputs and entry.get("out"):
                    n_outputs = entry["out"]
            else:
                # detached custom node — the runbook carries a full
                # script snapshot (code + function_name + language +
                # declared ports) stamped when the pack was installed.
                # Run it like a plain script node so runbooks stay
                # portable across installs; the installed entry still
                # wins when present (env + derived contract). Only
                # refuse when the snapshot itself can't execute.
                doc_lang = str(n.raw.get("language") or "")
                if doc_lang in ("python", "r", "bash") and \
                        params.get("code"):
                    ref = f"sys:script:{doc_lang}"
                else:
                    err("unknown_node",
                        f"custom node not installed: {ref}", n.id)
        lang = _LANG_BY_REF.get(ref, "")
        code = str(params.get("code") or "")
        in_ports = tuple(_to_decl(p) for p in n_inputs)
        out_ports = tuple(_to_decl(p) for p in n_outputs)
        desc = str(n.raw.get("description") or "")

        # router: every declared route is a real out-port — the verdict's
        # activation is a port id, and dead-edge killing needs edges off
        # the chosen socket. Derived ports UNION with doc-declared ones
        # ('continue'/'decision' stay for legacy runbooks).
        if ref == "sys:agent:router":
            import re
            declared = {p.id for p in out_ports}
            derived: list[PortDecl] = []
            for r in (params.get("routes") or []):
                if not isinstance(r, dict) or not r.get("name"):
                    continue
                pid = re.sub(r"[^A-Za-z0-9_]", "_",
                             str(r["name"])).strip("_")
                if not pid:
                    err("bad_node",
                        f"router route name {r['name']!r} yields no "
                        "usable port id", n.id)
                    continue
                if pid == "decision":
                    err("bad_node",
                        f"router route {r['name']!r} collides with "
                        "the reserved 'decision' out-port", n.id)
                    continue
                if pid in declared:
                    continue   # doc already declares this route's port
                if any(d.id == pid for d in derived):
                    err("bad_node",
                        f"router routes sanitize to the same "
                        f"out-port {pid!r}", n.id)
                    continue
                derived.append(PortDecl(
                    id=pid, name=str(r["name"]), dtype="any"))
            seen = declared | {d.id for d in derived}
            if "decision" not in seen:
                derived.append(PortDecl(
                    id="decision", name="decision", dtype="dict"))
            out_ports = out_ports + tuple(derived)

        entry_fn = str(params.get("function_name") or "")
        # script nodes derive sockets from code when the doc didn't
        # declare them — signature IS the contract. Hub-declared
        # function_name (params.function_name) selects the entry point;
        # declared ports in the doc still win over derivation.
        if n.kind in ("script", "tool") and lang and code:
            if not (in_ports and out_ports) or not entry_fn:
                analysis = analyze_code(code, lang, entry_fn=entry_fn or None)
                if analysis.ok:
                    if not (in_ports or out_ports):
                        in_ports = tuple(analysis.inputs)
                        out_ports = tuple(analysis.outputs)
                    desc = desc or analysis.description
                    entry_fn = entry_fn or (analysis.function_name or "")
                else:
                    err("bad_node_code", analysis.error or "analysis failed", n.id)

        # port roles — classify every input socket now that both sides
        # are final (doc-declared, pack-merged, or analyzer-derived).
        # A declared role wins; the name/dtype/default heuristic fills
        # the rest. Ports the analyzer made get the same pass — a
        # script's `out_file=""` is a sink exactly like a pack node's.
        out_ids = {p.id for p in out_ports}
        in_ports = tuple(
            replace(p, role=p.role or port_role(
                p.id, dtype=p.dtype, out_ids=out_ids, default=p.default))
            for p in in_ports)

        # blueprint family: a static body path folds its content hash
        # into params → plan_hash invalidates resume when the body
        # changes; dynamic (socket-fed) bodies hash at run start
        rr = resolve_runbook or self.resolve_runbook
        if rr and ref.startswith("sys:blueprint:"):
            for key in ("path",):
                p = str(params.get(key) or "")
                if ref == "sys:blueprint:runbook" \
                        and p.endswith((".runbook", ".blueprint")):
                    try:
                        resolved = rr(p)
                    except Exception:
                        resolved = None
                    if resolved is not None:
                        import hashlib
                        params = {**params,
                                  f"__{key}_hash": hashlib.sha256(
                                      resolved[0].encode()).hexdigest()[:16]}

        # a recorder records failures too — the default on_success
        # skip rule would silence it alongside its failed dep
        when = n.when or ("always" if ref == "sys:blueprint:notebook"
                          else "")

        return PlanNode(
            id=n.id, ref=ref, kind=n.kind, language=lang, entry_fn=entry_fn,
            title=n.label or n.raw.get("title") or n.ref,  # type: ignore[arg-type]
            description=desc, code=code,
            params=dict(params),
            in_ports=in_ports, out_ports=out_ports,
            env=env, resources=dict(n.resources),
            policy={
                "on_fail": n.on_fail, "retry": n.retry, "when": when,
                "timeout_s": n.resources.get("timeout_s") or self.flags.node_timeout_s,
            },
            origin_file=str(n.raw.get("_origin_file") or caller),
            via_blueprint=str(n.raw.get("_via_blueprint") or ""),
            tunables=tuple(
                dict(t) for t in (n.raw.get("tunables") or [])
                if isinstance(t, dict) and t.get("port")),
        )

    def _validate_blueprint_params(self, n: RbNode, err) -> None:
        """Compile-time bounds for the blueprint family (§6 of the
        backend plan). Enum + numeric violations are errors — a bad
        knob failing mid-run is worse than failing at cast."""
        p = n.params
        if n.ref == "sys:blueprint:runbook":
            if not str(p.get("path") or "").strip():
                err("bad_param", "path is required", n.id, "path")
        elif n.ref == "sys:blueprint:gate":
            try:
                if float(p.get("timeout") or 0) < 0:
                    err("bad_param", "timeout must be ≥ 0", n.id,
                        "timeout")
            except (TypeError, ValueError):
                err("bad_param", "timeout must be a number", n.id,
                    "timeout")
            if str(p.get("on_timeout") or "abort") not in _GATE_TIMEOUT:
                err("bad_param",
                    f"on_timeout must be abort|continue, got "
                    f"{p.get('on_timeout')!r}", n.id, "on_timeout")
            if str(p.get("rules_mode") or "all") not in ("all", "any"):
                err("bad_param",
                    "rules_mode must be all|any", n.id, "rules_mode")
            for key in ("when_true", "when_false"):
                if str(p.get(key)
                       or ("approve" if key == "when_true" else "ask")) \
                        not in ("approve", "reject", "ask"):
                    err("bad_param",
                        f"{key} must be approve|reject|ask",
                        n.id, key)
            for i, r in enumerate(p.get("rules") or []):
                if not isinstance(r, dict):
                    err("bad_param", f"rules[{i}] must be an object",
                        n.id, "rules")
                    continue
                if str(r.get("op") or "is") not in GATE_OPS:
                    err("bad_param",
                        f"rules[{i}].op must be one of "
                        f"{sorted(GATE_OPS)}", n.id, "rules")
                if not str(r.get("node") or ""):
                    err("bad_param",
                        f"rules[{i}].node is required", n.id, "rules")
                if not str(r.get("path") or ""):
                    err("bad_param",
                        f"rules[{i}].path is required", n.id, "rules")
        elif n.ref == "sys:blueprint:notebook":
            path = str(p.get("path") or "").strip()
            if not path:
                err("bad_param", "path is required", n.id, "path")
            elif not path.endswith((".nbk", ".nbook")):
                err("bad_param", "path must end in .nbk or .nbook",
                    n.id, "path")
            if str(p.get("stamp") or "none") not in _NB_STAMP:
                err("bad_param",
                    f"stamp must be none|prefix|suffix, got "
                    f"{p.get('stamp')!r}", n.id, "stamp")
            if str(p.get("mode") or "append") not in _NB_MODE:
                err("bad_param",
                    f"mode must be append|replace, got "
                    f"{p.get('mode')!r}", n.id, "mode")


def _to_decl(p) -> PortDecl:
    if isinstance(p, dict):  # custom-node entries carry raw port dicts
        return PortDecl(id=p["id"], name=p.get("name") or p["id"],
                        dtype=p.get("dtype") or "any",
                        required=p.get("required") is True,
                        default=p.get("default"),
                        multi=p.get("multi") is True,
                        role=str(p.get("role") or ""))
    return PortDecl(id=p.id, name=p.name or p.id, dtype=p.dtype,
                    required=p.required, default=p.default, multi=p.multi,
                    role=getattr(p, "role", "") or "")


def _reaches(deps: dict[str, set[str]], start: str, target: str) -> bool:
    """True when `start` transitively depends on `target`."""
    seen: set[str] = set()
    stack = [start]
    while stack:
        cur = stack.pop()
        for d in deps.get(cur, ()):
            if d == target:
                return True
            if d not in seen:
                seen.add(d)
                stack.append(d)
    return False


def _topo(
    ids: list[str], deps: dict[str, set[str]],
) -> tuple[list[str], list[list[str]], list[str]]:
    """Kahn's algorithm with level detection + a cycle path when the
    graph isn't a DAG (BUG: never special-case back-edges — zones, not
    cycles, express loops)."""
    import collections

    dependents: dict[str, list[str]] = collections.defaultdict(list)
    in_degree = {nid: 0 for nid in ids}
    for nid, ds in deps.items():
        in_degree[nid] = len(ds)
        for d in ds:
            dependents[d].append(nid)

    queue = collections.deque(nid for nid in ids if in_degree[nid] == 0)
    levels: list[list[str]] = []
    order: list[str] = []
    while queue:
        level: list[str] = []
        for _ in range(len(queue)):
            nid = queue.popleft()
            level.append(nid)
            order.append(nid)
            for dep in dependents[nid]:
                in_degree[dep] -= 1
                if in_degree[dep] == 0:
                    queue.append(dep)
        levels.append(level)

    if len(order) == len(ids):
        return order, levels, []

    # cycle path for the error — DFS on remaining nodes
    remaining = set(ids) - set(order)
    cycle: list[str] = []
    color = {nid: 0 for nid in ids}
    parent: dict[str, str] = {}

    def dfs(nid: str) -> bool:
        color[nid] = 1
        for nxt in deps.get(nid, ()):
            if nxt not in remaining:
                continue
            if color.get(nxt) == 1:
                cycle.append(nxt)
                cur = nid
                while cur != nxt:
                    cycle.append(cur)
                    cur = parent.get(cur, nxt)
                cycle.reverse()
                return True
            if color.get(nxt) == 0:
                parent[nxt] = nid
                if dfs(nxt):
                    return True
        color[nid] = 2
        return False

    for nid in remaining:
        if color.get(nid) == 0 and dfs(nid):
            break
    return order, levels, cycle or sorted(remaining)
