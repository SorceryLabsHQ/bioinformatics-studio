# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Blueprint-family executors — Loop / Blueprint / Gate / Notebook.

Mixed into Orchestrator (supervisor.py owns the dispatch machinery —
this file owns the *semantics* for refs that schedule or observe other
nodes, per problems/design/BLUEPRINT_BACKEND.md).

Expects on self (provided by Orchestrator):
    rt, artifacts, events, flags, _loop, _live, _publish, _notify,
    _fail_node, _run_scope, _resolve_inputs, bus, owner,
    compiler           — injected by OrchestratorService
    body_compiler      — callable(ws_root, rel_path) -> (text, abs_path)
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import mimetypes
import threading
import time
from contextlib import suppress
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from ..core import notifications as _ntf
from . import nbk as _nbk
from . import tbk as _tbk
from .models import GATE_OPS, NODE_TERMINAL, OrchestratorError
from .plan import (ExecutionPlan, PlanNode, route_port_id,
                   check_tunable_overrides, upstream_cone)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _sql_dt(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%d %H:%M:%S")


_OP_SYMBOL = {"is": "is", "is_not": "is not", "lt": "<", "le": "≤",
              "gt": ">", "ge": "≥", "contains": "contains",
              "exists": "exists", "missing": "is missing",
              "non_empty": "is non-empty", "finite": "is finite",
              "in_range": "in range", "unique": "has unique rows"}

_NO_VALUE_OPS = {"exists", "missing", "non_empty", "finite", "unique"}

# ai_parse — how long the Notebook node waits on the agent run before
# completing anyway (a still-running agent isn't a node failure;
# overwrite falls back to the raw capture)
_AI_PARSE_WAIT_S = 600.0

# Blueprint campaign defaults — mirrors frontend model/loop.ts
# (loopOf/optimizerOf/aiOf). The backend normalizes the same shape so a
# saved doc reads identically on both sides.
_LOOP_DEFAULTS: dict[str, Any] = {
    "enabled": True, "source": "items", "items": [], "count": 0,
    "range": {"start": 0, "stop": 0, "step": 1}, "decider": "agent",
    "seed": 0, "binds": [], "item_slot": "", "item_name": "item",
    "batch": 1, "parallel": False, "xargs": 4, "on_error": "stop",
    "objective": {}, "rules": [], "combine": "all",
    "max_iterations": 50, "max_seconds": 0, "max_llm_calls": 10,
    "keep": 0, "seeds": "", "trace": "", "trace_every": 1,
}

_OPT_DEFAULTS: dict[str, Any] = {
    "policy": "", "scores": [], "score": "", "direction": "min",
    "tunables": [], "seed": 0, "ai_assist": False,
    "evolutionary": {}, "mcmc": {},
}


class _LlmBudgetHit(Exception):
    """Internal — the ai proposer hit loop.max_llm_calls; the driver
    seals the loop rather than erroring it."""


def _bind_value(b: Any) -> Any:
    """One injected binding → its trace-facing value: inline payloads
    as-is, artifact bindings as their content sha — the provenance the
    trace needs without the payload."""
    if not isinstance(b, dict):
        return b
    if "value" in b:
        return b["value"]
    if b.get("sha"):
        return {"sha": b["sha"]}
    return b.get("kind")


def _artifact_digest(body: Any) -> str | None:
    """A shape summary of a decoded artifact — type, keys, length and
    a head sample — so the ai_parse agent knows what a big value IS
    without the value itself crossing the prompt."""
    try:
        if isinstance(body, dict):
            keys = list(body)
            d: dict[str, Any] = {
                "_type": "object", "_keys": len(keys),
                "keys": [str(k)[:40] for k in keys[:20]]}
            for k in keys[:8]:
                v = body[k]
                if isinstance(v, (list, tuple)):
                    d[str(k)[:40]] = f"[list ×{len(v)}]"
                elif isinstance(v, dict):
                    d[str(k)[:40]] = f"[dict ×{len(v)}]"
                elif isinstance(v, (str, int, float, bool)) \
                        or v is None:
                    d[str(k)[:40]] = \
                        v[:80] if isinstance(v, str) else v
        elif isinstance(body, (list, tuple)):
            d = {"_type": "list", "_length": len(body),
                 "head": [repr(x)[:80] for x in body[:4]]}
        else:
            d = str(body)[:400]
        return json.dumps(d, ensure_ascii=False, default=str)[:2000]
    except Exception:
        return None


def _num(v: Any) -> float | None:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _gate_rule_eval(op: str, actual: Any, missing: bool,
                    expected: Any) -> bool:
    """One comparison. A missing path satisfies 'missing', fails
    'exists'; every other op evaluates False on absence ('is_not'
    too — you can't assert what isn't there)."""
    if op == "missing":
        return missing
    if op == "exists":
        return not missing
    if missing:
        return False
    # shape ops — judged on `actual` alone (in_range parses its own
    # bounds); they must precede the expected-value coercions below,
    # which would reject a numeric actual when there's no expected
    if op == "non_empty":
        if isinstance(actual, (str, bytes, list, tuple, dict, set)):
            return len(actual) > 0
        return actual is not None
    if op == "finite":
        a = _num(actual)
        return a is not None and math.isfinite(a)
    if op == "in_range":
        a = _num(actual)
        if a is None:
            return False
        # expected as [lo, hi] or "lo,hi"; an open side is ''/None
        pair = expected if isinstance(expected, (list, tuple)) \
            else str(expected).split(",")
        if len(pair) != 2:
            return False
        lo, hi = pair
        lo_v, hi_v = (None if lo in (None, "") else _num(lo)), \
                     (None if hi in (None, "") else _num(hi))
        return (lo_v is None or a >= lo_v) and \
               (hi_v is None or a <= hi_v)
    if op == "unique":
        if not isinstance(actual, list):
            return False
        seen = {json.dumps(x, sort_keys=True, default=str)
                for x in actual}
        return len(seen) == len(actual)
    exp = expected
    # bool-ness comes from the TYPE alone — `exp in (True, False)` used
    # to let a numeric 0/1 threshold boolify both sides (5 gt 1 → False,
    # 0.5 ge 1 → True). Only a real bool operand triggers coercion.
    if isinstance(actual, bool) or isinstance(exp, bool):
        actual = bool(actual)
        exp = exp if isinstance(exp, bool) else \
            str(exp).strip().lower() in ("true", "1", "yes")
    elif isinstance(actual, (int, float)):
        c = _num(exp)
        if c is None:
            return False
        exp = c
    if op == "is":
        return actual == exp
    if op == "is_not":
        return actual != exp
    a, e = _num(actual), _num(exp)
    if op == "lt":
        return a is not None and e is not None and a < e
    if op == "le":
        return a is not None and e is not None and a <= e
    if op == "gt":
        return a is not None and e is not None and a > e
    if op == "ge":
        return a is not None and e is not None and a >= e
    if op == "contains":
        if isinstance(actual, str):
            return str(exp) in actual
        if isinstance(actual, (list, tuple, set)):
            return exp in actual or str(exp) in {
                str(x) for x in actual}
        if isinstance(actual, dict):
            return str(exp) in actual
        return False
    return False


def _json_body(art: dict) -> Any:
    """Artifact row → value when the body is small JSON; else a
    file_path reference (bytes never cross the control plane)."""
    p = Path(str(art.get("path") or ""))
    try:
        if int(art.get("bytes") or 0) <= 8_000_000:
            return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        pass
    return {"file_path": str(p)}


def _dig(body: Any, keys: list[str]) -> tuple[Any, str]:
    """Walk `keys` into a JSON value → (value, "") on success, or
    (value-at-miss, missing-key) — the parent stays available so the
    report can list its keys."""
    for k in keys:
        if isinstance(body, dict) and k in body:
            body = body[k]
        elif isinstance(body, list) and k.isdigit() \
                and int(k) < len(body):
            body = body[int(k)]
        else:
            return body, k
    return body, ""


def _unwrap_binding(v: Any) -> Any:
    """{kind:inline|artifact} envelope → plain value."""
    if isinstance(v, dict):
        if v.get("kind") == "inline":
            return v.get("value")
        if v.get("kind") == "artifact":
            try:
                return json.loads(
                    Path(str(v.get("path"))).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return {"file_path": v.get("path")}
    return v


_route_port_id = route_port_id


class BlueprintExecMixin:
    # ------------------------------------------------------------------
    # shared helpers
    # ------------------------------------------------------------------

    def _confined(self, entry: dict, raw: str) -> Path:
        """ws-confined path resolution — the one choke point (§11)."""
        from .supervisor import _confined_ws_path
        return _confined_ws_path(entry, raw)

    # -- trace emitters (problems/agentic_loops/DESIGN_campaign_trace.md) --

    def _tbk_open(self, entry: dict, raw_trace: Any, run_id: str,
                  node_id: str, auto_stem: str = "",
                  ) -> tuple[_tbk.Tbk, Path] | None:
        """`trace` param → (index writer, detail dir), or None when
        unset AND no auto stem exists. `auto_stem` is the body's own
        path-stem — a blank param journals next to the blueprint (the
        UI's "auto" promise). Detail writers are minted per iteration
        by _tbk_det — the suffixes are fixed by tbk.stems, the param
        names a stem, it can never mint a non-trace file."""
        raw = str(raw_trace or "").strip() or str(auto_stem or "")
        if not raw:
            return None
        try:
            stem = self._confined(entry, raw)
        except PermissionError:
            # an auto-derived stem outside the workspace can't be
            # confined — tracing skips rather than failing the run
            return None
        idx_path, det_dir = _tbk.stems(stem)
        return _tbk.Tbk(idx_path, _tbk.TBK_FORMAT), det_dir

    @staticmethod
    def _tbk_det(det_dir: Path, run_id: str, node_id: str,
                 it: int) -> _tbk.Tbk:
        """The detail writer for ONE iteration — its own file, so
        parallel iterations append disjoint files."""
        return _tbk.Tbk(
            _tbk.detail_path(det_dir, run_id, node_id, it),
            _tbk.MTK_FORMAT)

    @staticmethod
    def _ms(t0: float) -> int:
        return int((time.monotonic() - t0) * 1000)

    @staticmethod
    def _tbk_rel(entry: dict, path: Any) -> str:
        """Body path → workspace-relative when it lives under the root —
        a trace travels with the workspace, absolute paths don't."""
        root = entry.get("ws_root")
        try:
            p = Path(str(path or ""))
            if root and p.is_absolute():
                return str(p.relative_to(Path(root).resolve()))
        except (ValueError, OSError):
            pass
        return str(path or "")

    def _tbk_scope_spans(self, w: _tbk.Tbk, run_id: str, scope: str,
                         parent: str,
                         titles: dict[str, str] | None = None,
                         refs: dict[str, str] | None = None) -> None:
        """Project the runtime store for one body scope into node_call
        spans. rt already records every scoped node run (status, times,
        inputs, artifacts) — this is a view over it, not new
        instrumentation (DESIGN §4)."""
        rows = [dict(r) for r in self.rt.store.read(
            """SELECT node_id, kind, language, status, started_at,
                      ended_at, error
                 FROM node_runs WHERE run_id=? AND scope_path=?
                 ORDER BY started_at""", (run_id, scope))]
        for r in rows:
            err = r.get("error")
            if isinstance(err, str):
                try:
                    err = json.loads(err)
                except (TypeError, ValueError):
                    pass
            msg = (err.get("message") if isinstance(err, dict)
                   else str(err) if err else None)
            ins: dict[str, Any] = {}
            for ni in self.rt.node_inputs(run_id, r["node_id"], scope):
                port = str(ni.get("port_id") or "in")
                b: dict[str, Any] = {"source": ni.get("source") or "",
                                     "sha": ni.get("value_hash")}
                aid = ni.get("artifact_id")
                if aid:
                    art = self.artifacts.get(aid)
                    if art:
                        b["sha"] = art.get("checksum")
                ins[port] = b
            outs = {str(a.get("port_id") or "out"): _tbk.ref_of(a)
                    for a in self.artifacts.for_node(
                        run_id, r["node_id"], scope)}
            status = str(r.get("status") or "")
            started = str(r.get("started_at") or "").replace(" ", "T")
            nid = str(r["node_id"])
            w.span(f"{parent}/{nid}", "node_call",
                   (titles or {}).get(nid) or nid,
                   parent=parent, run_id=run_id,
                   started=started, status=status,
                   latency_ms=self._latency_ms(r.get("started_at"),
                                               r.get("ended_at")),
                   level="error" if status in ("failed", "cancelled")
                   else "default",
                   status_message=(str(msg)[:500] if msg else None),
                   scope=scope,
                   attrs={k: v for k, v in (
                       ("node_kind", r.get("kind")),
                       ("lang", r.get("language")),
                       ("ref", (refs or {}).get(nid))) if v},
                   input=ins or None, output=outs or None)

    @staticmethod
    def _latency_ms(started: Any, ended: Any) -> int | None:
        try:
            t0 = datetime.strptime(str(started), "%Y-%m-%d %H:%M:%S")
            t1 = datetime.strptime(str(ended), "%Y-%m-%d %H:%M:%S")
            return max(0, int((t1 - t0).total_seconds() * 1000))
        except (TypeError, ValueError):
            return None

    def _edge_sources(self, n: PlanNode, plan: ExecutionPlan,
                      port: str) -> list[str]:
        out = []
        for frm, to in plan.edges:
            dn, _, dp = to.partition(".")
            if dn == n.id and dp == port:
                out.append(frm.split(".", 1)[0])
        return out

    def _edge_artifact(self, run_id: str, plan: ExecutionPlan,
                       node_id: str, port_id: str,
                       scope_path: str) -> dict | None:
        for frm, to in plan.edges:
            dn, dp = to.split(".", 1) if "." in to else (to, "")
            if dn != node_id or dp != port_id:
                continue
            sn, sp = frm.split(".", 1) if "." in frm else (frm, "")
            return self.artifacts.find_upstream(
                run_id, sn, sp, scope_path=scope_path)
        return None

    def _compile_body(self, entry: dict, raw_path: str,
                      caller: str) -> tuple[ExecutionPlan, str, str]:
        """(ws-confined load + compile) → (plan, abs_path, sha16).
        Cached in entry["body_cache"] by (path, content hash) — the
        loop compiles once per loop run, not per item (§3.2)."""
        if not self.body_compiler:
            raise RuntimeError(
                f"{caller}: no runbook resolver configured "
                "(OrchestratorService injects one)")
        text, abs_path = self.body_compiler(
            entry.get("ws_root"), raw_path)
        sha = hashlib.sha256(text.encode()).hexdigest()[:16]
        key = (abs_path, sha)
        hit = entry.setdefault("body_cache", {}).get(key)
        if hit is not None:
            return hit[0], abs_path, sha
        if not self.compiler:
            raise RuntimeError(
                f"{caller}: no compiler configured "
                "(OrchestratorService injects one)")
        plan = self.compiler.compile(text, source_path=abs_path,
                                     caller_path=caller,
                                     body_mode=True)
        if not plan.ok:
            raise RuntimeError(
                f"{caller}: body {raw_path!r} fails to compile: "
                + "; ".join(e.get("message", "?") for e in plan.errors))
        entry["body_cache"][key] = (plan, abs_path, sha)
        return plan, abs_path, sha

    @staticmethod
    def _plan_titles(plan: ExecutionPlan | None) -> dict[str, str]:
        """node_id → span label overrides. PlanNode.title merges
        label→title→ref, so `title != ref` means a real label exists —
        that wins; readable ids (sq, vina) keep themselves; only the
        auto `n_…` ids fall back to the ref tail (`script:python`)."""
        if plan is None:
            return {}
        out: dict[str, str] = {}
        for pn in plan.nodes:
            nid = pn.id
            t = str(getattr(pn, "title", "") or "")
            ref = str(getattr(pn, "ref", "") or "")
            if t and t != ref:
                out[nid] = t
            elif nid.startswith("n_") and ref:
                out[nid] = (ref[4:] if ref.startswith("sys:") else ref)
        return out

    @staticmethod
    def _plan_refs(plan: ExecutionPlan | None) -> dict[str, str]:
        """node_id → tool/node ref (`bio:dock:vina`, `sys:script:python`).
        The runtime record's `kind` is just 'tool' — the ref is the
        stable identity the trace viewer uses to pick a per-node
        icon."""
        if plan is None:
            return {}
        return {pn.id: str(getattr(pn, "ref", "") or "")
                for pn in plan.nodes if getattr(pn, "ref", "")}

    @staticmethod
    def _scope_depth(scope_path: str) -> int:
        """Nesting level of a scope — derived from the path itself, so
        concurrent sibling iterations can never inflate each other's
        depth the way a shared counter would."""
        return len(scope_path.split("/")) if scope_path else 0

    @staticmethod
    def _scope_loop_depth(scope_path: str) -> int:
        return scope_path.count("[")

    def _child_scope(self, parent_scope: str, local: str) -> str:
        return f"{parent_scope}/{local}" if parent_scope else local

    def _path_body_targets(self, item_name: str, bplan: ExecutionPlan,
                           caller: str,
                           exclude: set | None = None) -> list:
        """Path-body item binding: name match wins, else the lone
        unwired required in-port; ambiguous → explicit error (§3.6).
        `exclude` hides slots a static input_map already feeds — the
        loop varies what's left, it never stomps a declared input."""
        fed = {to.split(".", 1)[0] + "." + to.split(".", 1)[1]
               for _, to in bplan.edges if "." in to}
        fed |= exclude or set()
        unwired: list[tuple[str, str, str]] = []   # (node, port, name)
        for node in bplan.nodes:
            for port in node.in_ports:
                if port.required and f"{node.id}.{port.id}" not in fed:
                    unwired.append((node.id, port.id,
                                    port.name or port.id))
        if item_name:
            hits = [(nid, pid) for nid, pid, name in unwired
                    if name == item_name or pid == item_name]
            if not hits:
                raise RuntimeError(
                    f"{caller}: item_name {item_name!r} matches no "
                    f"unwired required input "
                    f"({[f'{n}.{p}' for n, p, _ in unwired]})")
            return hits
        if len(unwired) == 1:
            return [(unwired[0][0], unwired[0][1])]
        if not unwired:
            raise RuntimeError(
                f"{caller}: body has no unwired required input to "
                f"bind items to")
        raise RuntimeError(
            f"{caller}: body has {len(unwired)} unwired required "
            f"inputs {[f'{n}.{p}' for n, p, _ in unwired]} — set "
            f"item_slot/item_name to pick one")

    def _resolve_input_map(self, run_id: str, bp_params: dict,
                           plan: ExecutionPlan, bp_node_id: str,
                           scope_path: str) -> dict:
        """input_map + extra_inputs → injected bindings for the inner
        graph. socket → the edge into the blueprint's own in-port at
        the caller's scope; const → literal; tag → tagged node's
        latest artifact at the caller's scope."""
        injected: dict[str, dict[str, Any]] = {}

        def put(target: str, binding: Any) -> None:
            tn, _, tp = target.partition(".")
            if not tn or not tp:
                return
            injected.setdefault(tn, {})[tp] = (
                binding if isinstance(binding, dict)
                and "kind" in binding
                else {"kind": "inline", "value": binding})

        input_map = bp_params.get("input_map") or {}
        hidden = set(bp_params.get("hidden_inputs") or [])
        # iface-declared slots missing from input_map are implicit
        # sockets — the canvas renders exactly this default, so a
        # wired edge must reach the inner port even when the user
        # never touched the map. hidden_inputs stay unbound: the
        # body's own value feeds them.
        for i in (bp_params.get("iface") or {}).get("inputs") or []:
            if not isinstance(i, dict):
                continue
            slot = str(i.get("slot") or "")
            if not slot or slot in input_map or slot in hidden:
                continue
            art = self._edge_artifact(
                run_id, plan, bp_node_id, slot, scope_path)
            if art is not None:
                put(slot, self._art_binding(art))
        for slot, spec in input_map.items():
            if not isinstance(spec, dict):
                continue
            kind = spec.get("kind") or "socket"
            if kind == "const":
                put(slot, spec.get("value"))
            elif kind == "tag":
                tag = str(spec.get("node") or "")
                arts = self.artifacts.for_node(
                    run_id, tag, scope_path) if tag else []
                if arts:
                    latest = max(arts, key=lambda a: a.get("id", ""))
                    put(slot, self._art_binding(latest))
            else:  # socket — the blueprint's in-port named `slot`
                art = self._edge_artifact(
                    run_id, plan, bp_node_id, slot, scope_path)
                if art is not None:
                    put(slot, self._art_binding(art))
        for e in (bp_params.get("extra_inputs") or []):
            if not isinstance(e, dict):
                continue
            name = str(e.get("name") or "")
            target = f"{e.get('node')}.{e.get('port')}"
            kind = e.get("kind") or "socket"
            if kind == "const":
                put(target, e.get("value"))
            elif kind == "tag":
                tag = str(e.get("tag") or "")
                arts = (self.artifacts.for_node(
                    run_id, tag, scope_path) if tag else [])
                if arts:
                    latest = max(arts, key=lambda a: a.get("id", ""))
                    put(target, self._art_binding(latest))
            else:
                art = self._edge_artifact(
                    run_id, plan, bp_node_id, name, scope_path)
                if art is not None:
                    put(target, self._art_binding(art))
        return injected

    def _loop_commit_results(self, run_id: str, n: PlanNode,
                             results: list, scope_path: str) -> None:
        dest = self.artifacts.path(run_id, n.id, "results",
                                   scope_path)
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(".tmp")
        tmp.write_text(json.dumps(results, default=str), encoding="utf-8")
        art = self.artifacts.commit(
            run_id, n.id, "results", tmp, dtype="list",
            scope_path=scope_path, meta={"format": "json"})
        self.events.append(run_id, "artifact", node_id=n.id,
                           scope_path=scope_path,
                           payload={"port": "results",
                                    "path": art["path"],
                                    "bytes": art["bytes"],
                                    "dtype": "list"})

    # ------------------------------------------------------------------
    # blueprint campaign — params.loop + params.optimizer drive
    # propose→bind→run→rules→score→history via constraint_design
    # ------------------------------------------------------------------

    @staticmethod
    def _loop_cfg(raw: Any) -> dict:
        """params.loop → normalized LoopCfg — the frontend loopOf
        defaults plus its legacy folds (objective→rules,
        item_slot→binds) so a saved doc reads the same here."""
        l = dict(raw) if isinstance(raw, dict) else {}
        cfg = {**_LOOP_DEFAULTS, **l,
               "range": {**_LOOP_DEFAULTS["range"],
                         **(l.get("range") or {})}}
        rules = [dict(r) for r in cfg.get("rules") or []
                 if isinstance(r, dict)]
        obj = dict(cfg.get("objective") or {})
        if obj.get("metric"):
            rules.append({
                "slot": str(obj["metric"]),
                "op": "<=" if obj.get("goal") == "min" else ">=",
                "value": obj.get("at")})
        binds = [{"slot": str(b.get("slot") or ""),
                  "name": str(b.get("name") or "")}
                 for b in cfg.get("binds") or []
                 if isinstance(b, dict) and b.get("slot")]
        legacy = str(cfg.get("item_slot") or "")
        if legacy and not any(b["slot"] == legacy for b in binds):
            binds.append({"slot": legacy,
                          "name": str(cfg.get("item_name") or "")})
        cfg["rules"] = rules
        cfg["binds"] = binds
        cfg["items"] = list(cfg.get("items") or [])
        cfg["combine"] = "any" if cfg.get("combine") == "any" else "all"
        cfg["keep"] = max(0, int(cfg.get("keep") or 0))
        cfg["trace_every"] = max(1, int(cfg.get("trace_every") or 1))
        cfg["max_iterations"] = max(
            1, int(cfg.get("max_iterations") or 50))
        cfg["max_seconds"] = max(
            0.0, float(cfg.get("max_seconds") or 0))
        cfg["batch"] = max(1, int(cfg.get("batch") or 1))
        cfg["xargs"] = max(1, int(cfg.get("xargs") or 1))
        cfg["count"] = max(0, int(cfg.get("count") or 0))
        return cfg

    @staticmethod
    def _opt_cfg(raw: Any) -> dict:
        """params.optimizer → normalized OptimizerCfg — legacy `score`
        folds into scores[0], deduped (optimizerOf parity)."""
        o = dict(raw) if isinstance(raw, dict) else {}
        cfg = {**_OPT_DEFAULTS, **o}
        scores = [{"out": str(t.get("out") or ""),
                   "weight": float(t.get("weight") or 1.0)}
                  for t in cfg.get("scores") or []
                  if isinstance(t, dict) and t.get("out")]
        legacy = str(cfg.get("score") or "")
        if legacy and not any(s["out"] == legacy for s in scores):
            scores.insert(0, {"out": legacy, "weight": 1.0})
        cfg["scores"] = scores
        # a tunable with no domain payload (values emptied, kind
        # unchosen) is config residue, not a domain — drop it so the
        # slot falls through to wired/items/ai proposers instead of
        # failing on 'list domain has no values'
        cfg["tunables"] = [dict(t) for t in cfg.get("tunables") or []
                         if isinstance(t, dict) and t.get("target")
                         and (t.get("seq") or t.get("iter")
                              or isinstance(t.get("min"), (int, float))
                              or isinstance(t.get("max"), (int, float))
                              or t.get("values"))]
        cfg["direction"] = "max" if cfg.get("direction") == "max" \
            else "min"
        cfg["seed"] = int(cfg.get("seed") or 0)
        return cfg

    @staticmethod
    def _ai_cfg(raw: Any) -> dict:
        a = dict(raw) if isinstance(raw, dict) else {}
        # no agent named → the built-in proposer resolves by name in
        # RouterDecider._routine_for (id or name lookup)
        return {"enabled": bool(a.get("enabled")),
                "agent": str(a.get("agent") or "scout"),
                "prompt": str(a.get("prompt") or "")}

    @staticmethod
    def _gen_cfg(raw: Any) -> dict:
        """params.generator → normalized GeneratorCfg — a runbook
        invoked inside the loop that materializes candidates (proto's
        Generator): the proposer picks its input params, the runbook
        builds the bind values.

        mode: materialize — the ai/policy's picks feed `in` slots and
              `out` maps gen outs onto body binds; propose — gen IS
              the proposer (decider 'generator'), `feed` is its
              conditioning; once — run once up front, list output zips.
        feed: proposer | best | last | history | none — the payload a
              `from:'feed'` in-row injects (keyed F[slot], else whole
              payload); 'feed:<dotted>' digs inside it. iteration /
              literal / bindings:<key> round out `from` sources."""
        g = dict(raw) if isinstance(raw, dict) else {}
        mode = str(g.get("mode") or "materialize")
        feed = str(g.get("feed") or "proposer")
        return {
            "enabled": bool(g.get("enabled")),
            "path": str(g.get("path") or ""),
            "mode": mode if mode in ("materialize", "propose", "once")
                    else "materialize",
            "feed": feed if feed in ("proposer", "best", "last",
                                     "history", "none") else "proposer",
            "in": [{"slot": str(m.get("slot") or ""),
                    "from": str(m.get("from") or "feed"),
                    "value": m.get("value")}
                   for m in g.get("in") or [] if isinstance(m, dict)],
            "out": [{"port": str(m.get("port") or ""),
                     "to": str(m.get("to") or "")}
                    for m in g.get("out") or [] if isinstance(m, dict)],
            "on_empty": ("skip" if g.get("on_empty") == "skip"
                         else "stop"),
        }

    @staticmethod
    def _loop_active(loop: dict, opt: dict) -> bool:
        """Does params describe a real campaign? `enabled` is always
        true (frontend writes it unconditionally) — repetition needs a
        payload: binds, items, a count/range, rules, seeds, a keep
        pool, a step/plan source, or an optimizer policy."""
        if not loop.get("enabled"):
            return False
        r = loop.get("range") or {}
        return bool(
            loop.get("binds") or loop.get("items") or loop.get("rules")
            or int(loop.get("count") or 0) > 0
            or float(r.get("stop") or 0) != float(r.get("start") or 0)
            or str(loop.get("seeds") or "")
            or int(loop.get("keep") or 0) > 0
            or str(loop.get("source") or "items") in ("step", "plan")
            or str(opt.get("policy") or "")
            or bool((opt.get("_gen") or {}).get("enabled")))

    def _bp_seed_history(self, run_id: str, seeds_node: str,
                         scope_path: str) -> list[dict]:
        """loop.seeds → a sibling node's best/results artifact rows,
        loaded as history (proto shares the result pool across stages;
        stage chaining = one blueprint's pool seeds the next)."""
        if not seeds_node:
            return []
        arts = self.artifacts.for_node(run_id, seeds_node, scope_path)
        pick = next((a for a in arts
                     if a.get("port_id") == "best"), None)
        if pick is None:
            pick = next((a for a in arts
                         if a.get("port_id") == "results"), None)
        if pick is None:
            raise RuntimeError(
                f"blueprint loop: seeds node {seeds_node!r} has no "
                "best/results artifact at this scope")
        rows = _json_body(pick)
        if not isinstance(rows, list):
            raise RuntimeError(
                f"blueprint loop: seeds from {seeds_node!r} are not a "
                "list of result rows")
        return [dict(r) for r in rows if isinstance(r, dict)]

    @staticmethod
    def _bp_rule_targets(omap: list, bplan: ExecutionPlan,
                         rules: list) -> dict[str, tuple[str, str]]:
        """Rule slot-refs → inner (node, port) — a ref resolves via the
        output_map's name first, else literal ``node.port`` inside the
        body. Only resolvable refs can gate incrementally."""
        from .constraint_design.energy import parse_ref
        by_name = {str(m.get("name")):
                   (str(m.get("node")), str(m.get("port")))
                   for m in omap if isinstance(m, dict)}
        node_ids = {bn.id for bn in bplan.nodes}
        out: dict[str, tuple[str, str]] = {}
        for r in rules:
            slot, _field = parse_ref(str(r.get("slot") or ""))
            if not slot or slot in out:
                continue
            tgt = by_name.get(slot)
            if tgt is None:
                tn, _, tp = slot.partition(".")
                if tp and tn in node_ids:
                    tgt = (tn, tp)
            if tgt is not None:
                out[slot] = tgt
        return out

    def _bp_partial_outs(self, run_id: str,
                         targets: dict[str, tuple[str, str]],
                         scope: str) -> dict:
        """The outs that exist right now — one artifact read per
        rule-referenced port (the incremental-eval contract)."""
        out: dict[str, Any] = {}
        for slot, (nid, pid) in targets.items():
            for a in self.artifacts.for_node(run_id, nid, scope):
                if str(a.get("port_id")) == pid:
                    out[slot] = _json_body(a)
                    break
        return out

    def _bp_collect_outs(self, run_id: str, omap: list,
                         scope: str) -> dict:
        """Mapped outs keyed by map name AND inner ``node.port`` —
        score/rule refs of either form resolve."""
        out: dict[str, Any] = {}
        for m in omap:
            if not isinstance(m, dict):
                continue
            art = self.artifacts.find_upstream(
                run_id, str(m.get("node")), str(m.get("port")),
                scope_path=scope)
            v = _json_body(art) if art else None
            out[str(m.get("name"))] = v
            out.setdefault(f"{m.get('node')}.{m.get('port')}", v)
        return out

    def _gen_collect(self, run_id: str, gen: dict,
                     scope: str) -> dict:
        """generator `out` rows → {bind_slot: value} — `port` is a
        'node.port' inside the generator body."""
        outs: dict[str, Any] = {}
        for m in gen["out"]:
            gn, _, gp = str(m.get("port") or "").partition(".")
            if not gp:
                continue
            art = self.artifacts.find_upstream(
                run_id, gn, gp, scope_path=scope)
            outs[str(m.get("to") or "")] = (
                _json_body(art) if art else None)
        return outs

    def _bp_emit(self, run_id: str, n: PlanNode, omap: list,
                 demanded: set, src_scope: str,
                 scope_path: str) -> None:
        """Re-commit demanded mapped outs from a body scope at the
        caller's scope — copy the artifact, don't move the inner one."""
        import shutil
        for m in omap:
            name = str(m.get("name") or "")
            if name not in demanded:
                continue
            art = self.artifacts.find_upstream(
                run_id, str(m.get("node")), str(m.get("port")),
                scope_path=src_scope)
            if art is None:
                continue
            dest = self.artifacts.path(run_id, n.id, name, scope_path)
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_suffix(".tmp")
            shutil.copy2(Path(art["path"]), tmp)
            committed = self.artifacts.commit(
                run_id, n.id, name, tmp,
                dtype=str(m.get("dtype") or art.get("dtype") or "any"),
                scope_path=scope_path)
            self.events.append(
                run_id, "artifact", node_id=n.id,
                scope_path=scope_path,
                payload={"port": name, "path": committed["path"],
                         "bytes": committed["bytes"],
                         "dtype": committed["dtype"]})

    def _bp_commit(self, run_id: str, n: PlanNode, port: str,
                   payload: Any, dtype: str, scope_path: str) -> None:
        art = self.artifacts.commit_inline(
            run_id, n.id, port, payload, dtype=dtype,
            scope_path=scope_path)
        self.events.append(run_id, "artifact", node_id=n.id,
                           scope_path=scope_path,
                           payload={"port": port, "path": art["path"],
                                    "bytes": art["bytes"],
                                    "dtype": dtype})

    async def _exec_bp_campaign(
            self, run_id: str, n: PlanNode, plan: ExecutionPlan,
            entry: dict, scope_path: str, loop: dict, opt: dict,
            omap: list, demanded: set) -> str:
        """The repetition path — deterministic propose→bind→run→rules
        →score→history driven by constraint_design's spaces, policies
        and records."""
        from . import constraint_design as cd
        from .constraint_design.journal import LoopJournal

        p = n.params
        ai = self._ai_cfg(p.get("ai"))
        source = str(loop.get("source") or "items")
        decider = str(loop.get("decider") or "agent")
        if source not in ("items", "count", "range", "step", "plan"):
            raise RuntimeError(
                f"blueprint loop: unknown source {source!r}")
        # who proposes: the ai routine (step+agent, or a plan the
        # routine expands once) — only when ai participation is ON;
        # the optimizer policy (step+search); or the foreach payload
        # (items/count/range feed binds). ai.enabled=false used to
        # still call the routine when decider stayed 'agent'.
        gen = self._gen_cfg(p.get("generator"))
        gen_on = bool(gen["enabled"] and gen["path"])
        gen_materialize = gen_on and gen["mode"] == "materialize"
        gen_iterates = gen_on and gen["mode"] != "once"
        ai_on = bool(ai["enabled"] or opt.get("ai_assist"))
        if ai_on and (source == "plan"
                      or (source == "step" and decider == "agent")):
            proposer = "ai"
        elif source == "step" and decider == "generator":
            proposer = "gen"
        elif source == "step":
            proposer = "search"
        else:
            proposer = None
        # agent asked but ai off: a configured generator takes the
        # seat (feed-driven); without one it falls back to search
        if proposer == "search" and decider == "agent" \
                and not ai_on and gen_on:
            proposer = "gen"
        if source == "plan" and not ai_on:
            raise RuntimeError(
                "blueprint loop: source 'plan' needs ai participation "
                "enabled (params.ai.enabled) — the routine expands the "
                "plan into the item list")
        if (ai["enabled"] or opt.get("ai_assist")) \
                and proposer != "ai" and decider != "generator":
            raise RuntimeError(
                "blueprint loop: ai participation needs source 'step' "
                "with decider 'agent', or source 'plan'")
        if source == "step" \
                and decider not in ("search", "agent", "generator"):
            raise RuntimeError(
                f"blueprint loop: decider {decider!r} isn't "
                "implemented — 'search' is the deterministic decider, "
                "'agent' the ai proposer, 'generator' a generator "
                "runbook")
        if proposer == "gen" and not gen_on:
            raise RuntimeError(
                "blueprint loop: decider 'generator' needs "
                "params.generator.enabled + params.generator.path — "
                "the runbook that builds each candidate")
        if proposer == "ai" and self.decide_fn is None:
            raise RuntimeError(
                "blueprint loop: decider 'agent'/'plan' needs a "
                "decision service (OrchestratorService.decide_fn)")
        if self._scope_depth(scope_path) >= self.flags.max_blueprint_depth:
            raise RuntimeError(
                f"blueprint depth exceeds "
                f"{self.flags.max_blueprint_depth}")

        raw = str(p.get("path") or "")
        bplan, abs_path, sha = self._compile_body(entry, raw,
                                                caller=n.id)
        gplan = None
        if gen_on:
            gplan, _gabs, _gsha = self._compile_body(
                entry, gen["path"], caller=n.id)
        seed = opt.get("seed") or loop.get("seed") or 0
        direction = str(opt.get("direction") or "min")
        scores_cfg = opt.get("scores") or []
        rules = [r for r in loop.get("rules") or []
                 if isinstance(r, dict)]
        reject_rules = [r for r in rules
                        if str(r.get("action") or "stop") == "reject"]
        stop_rules = [r for r in rules
                      if str(r.get("action") or "stop") == "stop"]
        combine_mode = str(loop.get("combine") or "all")
        binds = list(loop.get("binds") or [])
        max_it = int(loop.get("max_iterations") or 50)
        max_seconds = float(loop.get("max_seconds") or 0)
        keep = int(loop.get("keep") or 0)
        trace_every = int(loop.get("trace_every") or 1)
        on_error = str(loop.get("on_error") or "stop")
        batch = int(loop.get("batch") or 1)

        tunables = opt.get("tunables") or []
        spaces: dict[str, Any] = {}
        for t in tunables:
            sp = cd.space_of(t)
            spaces[sp.target] = sp
        iter_targets = {str(t["target"]) for t in tunables
                        if t.get("iter")}
        domain_targets = set(spaces) - iter_targets

        policy = None
        policy_name = str(opt.get("policy") or "")
        if policy_name:
            policy = cd.make_policy(policy_name, tunables, opt, seed,
                                    num_steps=max_it)
            if policy is None:
                raise RuntimeError(
                    f"blueprint loop: unknown optimizer policy "
                    f"{policy_name!r}")
        elif proposer == "search":
            why = (" — decider 'agent' with ai disabled falls back "
                   "to deterministic search"
                   if decider == "agent" else "")
            raise RuntimeError(
                "blueprint loop: decider 'search' needs "
                f"optimizer.policy set{why}")
        # foreach payload — items param list, count, numeric range, or
        # (source=items, empty items) per-bind wired lists zipped in
        # lockstep
        values: list | None = None
        if source == "items":
            items = loop.get("items") or []
            values = list(items) if items else None
        elif source == "count":
            values = list(range(int(loop.get("count") or 0)))
        elif source == "range":
            r = loop.get("range") or {}
            start = float(r.get("start") or 0)
            stop = float(r.get("stop") or 0)
            step = float(r.get("step") or 1) or 1.0
            vals, v, guard = [], start, 0
            while (v <= stop if step > 0 else v >= stop) \
                    and guard < 1_000_000:
                vals.append(int(v) if float(v).is_integer() else v)
                v += step
                guard += 1
            values = vals

        # ---- ai participation ------------------------------------------
        max_llm_calls = int(loop.get("max_llm_calls") or 0)
        llm_calls = {"n": 0}
        ai_label = f"ai:{ai['agent'] or 'routine'}"

        def ai_domains() -> list[dict]:
            """The declared space per tunable, described for the
            routine — this IS the contract its proposals are held to."""
            out = []
            for t in tunables:
                d = {"target": str(t.get("target") or "")}
                if t.get("seq"):
                    pat = t["seq"]
                    d["seq"] = {
                        "alphabet": pat.get("alphabet"),
                        "custom_chars": pat.get("custom_chars"),
                        "length": sum(
                            len(str(s.get("seq") or ""))
                            if str(s.get("kind") or "fixed") == "fixed"
                            else int(s.get("len") or 0)
                            for s in pat.get("spans") or []),
                        "fixed": [str(s.get("seq") or "")
                                  for s in pat.get("spans") or []
                                  if str(s.get("kind") or "fixed")
                                  == "fixed"],
                    }
                elif t.get("iter"):
                    d["iter"] = True
                elif t.get("min") is not None or t.get("max") is not None:
                    d["min"], d["max"], d["step"] = (
                        t.get("min"), t.get("max"), t.get("step"))
                else:
                    d["values"] = list(t.get("values") or [])
                out.append(d)
            return out

        ai_exchange: dict[int, dict] = {}

        async def ai_call(req_body: dict, i: int) -> dict:
            """One bounded decide_fn call → parsed JSON dict. Counts
            toward max_llm_calls; a None decide_fn was refused at the
            gate so reaching here means a service exists."""
            if max_llm_calls and llm_calls["n"] >= max_llm_calls:
                raise _LlmBudgetHit()
            llm_calls["n"] += 1
            run = self.rt.get_run(run_id) or {}
            req = {"model": "", "prompt": json.dumps(req_body,
                                                     default=str),
                   "expects": "json",
                   # stable node key → one session per blueprint node,
                   # so the proposer's chat IS its campaign memory
                   "node": f"{n.id}:propose",
                   "routine": ai["agent"],
                   "run_id": run_id,
                   "runbook": str(run.get("runbook_path") or "")}
            raw = await asyncio.wait_for(
                asyncio.to_thread(self.decide_fn, req),
                timeout=self.flags.router_decide_timeout_s)
            # journal the exchange by iteration — the request contract
            # AND the reply land on the proposal span/minitrace
            ai_exchange[i] = {"req": req_body,
                              "reply": raw if isinstance(raw, dict)
                              else str(raw)[:4000]}
            if isinstance(raw, dict):
                return raw
            try:
                return json.loads(str(raw))
            except (TypeError, ValueError) as e:
                raise RuntimeError(
                    f"blueprint loop: ai reply was not JSON — {e}")

        def ai_history() -> list[dict]:
            """Bounded proposal memory for the routine — the best 3 by
            energy plus the last 10 rows, compacted to what a decision
            needs and deduped."""
            def compact(r: dict) -> dict:
                e = r.get("energy")
                return {"iter": r.get("iter"),
                        "bindings": r.get("bindings"),
                        "energy": e if isinstance(e, (int, float)) and
                        math.isfinite(e) else None,
                        "outcome": r.get("outcome")}
            best = sorted(
                history,
                key=lambda r: (r.get("energy")
                               if isinstance(r.get("energy"),
                                             (int, float))
                               and math.isfinite(r["energy"])
                               else math.inf))[:3]
            rows, seen = [], set()
            for r in best + list(history[-10:]):
                if id(r) in seen:
                    continue
                seen.add(id(r))
                rows.append(compact(r))
            return rows

        # ---- generator participation ---------------------------------
        # params.generator — a runbook invoked inside the loop that
        # materializes candidates (proto's Generator). materialize:
        # the proposer's picks feed gen `in` slots and `out` maps gen
        # outs onto bind slots; propose: the runbook itself proposes
        # (`feed` is its conditioning); once: one run up front whose
        # list output becomes the foreach payload.
        gen_label = f"gen:{Path(gen['path']).stem}"
        gen_runs: dict[int, dict] = {}

        def gen_feed(i: int, prop: dict) -> Any:
            """The payload a `from:'feed'` in-row injects — proposer:
            the ai/policy's emission verbatim; best/last: a campaign
            row ({bindings,scores,energy,iter,outcome}); history: the
            same compacted rows the ai sees; none: empty."""
            f = gen["feed"]
            if f == "proposer":
                return dict(prop)
            if f == "none":
                return {}
            if f == "history":
                return {"history": ai_history()}
            pick = None
            if f == "last" and history:
                pick = history[-1]
            elif f == "best":
                acc = [r for r in history
                       if r.get("outcome") == "accepted"
                       and isinstance(r.get("energy"), (int, float))
                       and math.isfinite(r["energy"])]
                if acc:
                    pick = min(acc, key=lambda r: r["energy"])
            if pick is None:
                return {}
            return {"bindings": dict(pick.get("bindings") or {}),
                    "scores": dict(pick.get("scores") or {}),
                    "energy": pick.get("energy"),
                    "iter": pick.get("iter"),
                    "outcome": pick.get("outcome")}

        def gen_inject(i: int, prop: dict) -> dict:
            """generator `in` rows → injected inputs for the gen
            scope. `slot` is 'node.port' inside the gen body; `from`
            picks the source: 'feed' (F[slot] keyed, else the whole
            payload), 'feed:<dotted>' digs inside F, 'iteration',
            'literal', 'bindings:<key>' reads the proposer's emission."""
            F = gen_feed(i, prop)
            inj: dict[str, dict] = {}
            for m in gen["in"]:
                src = str(m.get("from") or "feed")
                if src == "iteration":
                    v = i
                elif src == "literal":
                    try:
                        v = json.loads(str(m.get("value") or "null"))
                    except (TypeError, ValueError):
                        v = m.get("value")
                elif src.startswith("bindings:"):
                    v = prop.get(src[9:])
                elif src.startswith("feed:"):
                    # first dot only — feed keys like bind slots
                    # ('bindings.sq.x' → ['bindings','sq.x'])
                    v = _dig(F, src[5:].split(".", 1))[0] \
                        if isinstance(F, dict) else None
                elif isinstance(F, dict):
                    v = F.get(m["slot"], F)
                else:
                    v = F
                tn, _, tp = m["slot"].partition(".")
                if tp:
                    inj.setdefault(tn, {})[tp] = {
                        "kind": "inline", "value": v}
            return inj

        async def gen_run(i: int, prop: dict) -> dict:
            """One scoped generator run — inject `in`, run the gen
            body, collect `out`. Node failures come back as
            failed=True (the iteration, not the campaign, absorbs
            them); config errors still surface."""
            g_scope = self._child_scope(
                scope_path, f"{n.id}.gen[{i}]")
            ginj = gen_inject(i, prop)
            try:
                state = await self._run_scope(
                    run_id, gplan, g_scope, entry, injected=ginj)
            except Exception as e:
                return {"scope": g_scope, "inputs": ginj, "outs": {},
                        "failed": True, "error": str(e)[:500]}
            failed = any(s in ("failed", "cancelled")
                         for s in state.values())
            outs = ({} if failed
                    else self._gen_collect(run_id, gen, g_scope))
            return {"scope": g_scope, "inputs": ginj, "outs": outs,
                    "failed": failed}

        # source 'plan' — the routine expands the item list ONCE, then
        # the run is an ordinary items foreach over what it returned
        if source == "plan":
            reply = await ai_call({
                "task": ai["prompt"] or
                "Plan this optimization campaign — return the full "
                "list of candidate items to evaluate.",
                "agent": ai["agent"],
                "binds": [b["slot"] for b in binds],
                "domains": ai_domains(),
                "max_items": int(loop.get("max_iterations") or 50),
                "response_schema": {
                    "items": ["scalar value, or an object whose keys "
                              "match bind names"]}}, -1)
            items = reply.get("items")
            if not isinstance(items, list) or not items:
                raise RuntimeError(
                    "blueprint loop: the plan reply has no 'items' "
                    "list to iterate")
            values = items
            source = "items"
            proposer = None   # planned items are a plain foreach now

        # wire-fed binds — a list artifact zips per-iteration, a scalar
        # is a constant feed. The in-socket is usually named after the
        # slot itself, but an extra_inputs row may carry the slot under
        # a custom socket name ({node}.{port} target, own `name`) —
        # resolve slot → socket name so a wired list still proposes.
        socket_for: dict[str, str] = {}
        for e in (p.get("extra_inputs") or []):
            if isinstance(e, dict) \
                    and (e.get("kind") or "socket") == "socket":
                tgt = f"{e.get('node')}.{e.get('port')}"
                socket_for.setdefault(tgt, str(e.get("name") or tgt))
        wired_lists: dict[str, list] = {}
        scalar_feeds: dict[str, Any] = {}
        for b in binds:
            slot = str(b.get("slot") or "")
            if not slot or slot in spaces:
                continue
            art = (self._edge_artifact(run_id, plan, n.id, slot,
                                       scope_path)
                   or self._edge_artifact(
                       run_id, plan, n.id,
                       socket_for.get(slot, ""), scope_path))
            if art is None:
                continue
            v = _json_body(art)
            if isinstance(v, list):
                wired_lists[slot] = v
            else:
                scalar_feeds[slot] = v
        zip_len = None
        if wired_lists:
            lens = {len(v) for v in wired_lists.values()}
            if len(lens) != 1:
                raise RuntimeError(
                    f"blueprint loop: zipped bind lists must share a "
                    f"length, got {sorted(lens)}")
            zip_len = lens.pop()

        base_injected = self._resolve_input_map(
            run_id, p, plan, n.id, scope_path)
        fed_by_map = {f"{tn}.{tp}"
                      for tn, ports in base_injected.items()
                      for tp in ports}

        # generator 'once' — one scoped run up front; its single list
        # output becomes the foreach payload (the declared form of
        # wiring a list node into the loop). The list lands on the
        # first mapped `to` slot — one list, one bind.
        once_slot = ""
        if gen_on and gen["mode"] == "once":
            once_slot = next(
                (str(m.get("to") or "") for m in gen["out"]
                 if str(m.get("to") or "")), "")
            gi_once = await gen_run(-1, {})
            gen_runs[-1] = gi_once
            first = next((v for v in gi_once["outs"].values()
                          if v is not None), None)
            if gi_once["failed"]:
                raise RuntimeError(
                    "blueprint loop: generator mode 'once' failed — "
                    f"{gi_once.get('error') or 'a generator node errored'}")
            if not isinstance(first, list) or not first:
                raise RuntimeError(
                    "blueprint loop: generator mode 'once' needs a "
                    "non-empty list output to zip — check "
                    "generator.out")
            values = first
            source = "items"
            proposer = None

        # legacy no-binds foreach — bind the item to the body's lone
        # unwired required in-port (or item_name's match).
        # input_map-fed slots don't count
        # — items must not stomp a declared static input.
        item_targets: list[tuple[str, str]] = []
        if not binds and source != "step" and not spaces:
            # 'item' is the frontend's default label, not a real name
            # filter — only a non-default value narrows the target
            item_name = str(loop.get("item_name") or "")
            item_targets = self._path_body_targets(
                "" if item_name == "item" else item_name, bplan, n.id,
                exclude=fed_by_map)
        gen_fed = {str(m.get("to") or "") for m in gen["out"]}
        fed_binds = [b for b in binds
                     if str(b.get("slot") or "") in spaces
                     or str(b.get("slot") or "") in wired_lists
                     or str(b.get("slot") or "") in scalar_feeds
                     or str(b.get("slot") or "") in gen_fed]
        naked = [str(b["slot"]) for b in binds if b not in fed_binds]
        if naked and proposer in ("search", "gen"):
            raise RuntimeError(
                f"blueprint loop: binds {naked} declare no domain, "
                "wire, or generator out — the "
                f"{proposer!r} decider won't feed them")
        if not binds and not item_targets and not spaces:
            raise RuntimeError(
                "blueprint loop: nothing to bind — add a bind row, an "
                "optimizer domain, or leave binds empty for the body's "
                "lone input")

        # iteration count + budget
        chunks: list | None = None
        if values is not None:
            chunks = [values[k:k + batch]
                      for k in range(0, len(values), batch)]
        n_iters = max_it
        if chunks is not None:
            n_iters = min(len(chunks), max_it)
        elif zip_len is not None:
            n_iters = min(zip_len, max_it)
        gen_node_ct = len(gplan.nodes) if gplan is not None else 0
        if n_iters * (len(bplan.nodes) + gen_node_ct) > \
                self.flags.max_scoped_node_runs_per_run:
            raise RuntimeError(
                f"blueprint loop: {n_iters} iterations × "
                f"{len(bplan.nodes) + gen_node_ct} body+generator "
                "nodes exceeds max_scoped_node_runs_per_run")

        history = self._bp_seed_history(
            run_id, str(loop.get("seeds") or ""), scope_path)
        rule_targets = self._bp_rule_targets(omap, bplan, rules)
        bnode_ids = {bn.id for bn in bplan.nodes}

        tb = self._tbk_open(
            entry, loop.get("trace"), run_id, n.id,
            auto_stem=self._tbk_rel(
                entry, str(Path(abs_path).with_suffix(""))))
        journal = LoopJournal(tb[0], run_id, n.id) if tb else None
        if journal is not None and -1 in ai_exchange:
            # source=plan made its one call before the journal opened
            journal.plan(ai_exchange[-1])
        loop_t0 = time.monotonic()
        loop_started = _utcnow().isoformat()
        if tb is not None:
            tb[0].section(
                run_id, node_id=n.id,
                runbook=self._tbk_rel(entry, abs_path), body_sha=sha,
                meta={"iters": n_iters, "source": source,
                      "policy": policy_name or None, "seed": seed,
                      "generator": gen["path"] or None,
                      "loop": {k: v for k, v in loop.items()
                               if k != "trace"}})
            # a 'once' generator run happened before the journal
            # opened — record it under the loop span
            gi_once = gen_runs.pop(-1, None)
            if gi_once is not None and gplan is not None:
                gspan = f"{journal.loop_span()}/generate"
                tb[0].span(gspan, "generate", "gen once",
                           parent=journal.loop_span(), run_id=run_id,
                           status=("failed" if gi_once["failed"]
                                   else "ok"),
                           attrs={"inputs": gi_once["inputs"],
                                  "outs": gi_once["outs"],
                                  "scope": gi_once["scope"]})
                self._tbk_scope_spans(
                    tb[0], run_id, gi_once["scope"], gspan,
                    self._plan_titles(gplan),
                    self._plan_refs(gplan))

        async def propose(i: int) -> tuple | None:
            """(bindings, proposal_id, proposed_by, pre_reject) or
            None — sealed. `pre_reject` skips the body entirely: a
            declared domain is a hard contract, and a proposer (ai or
            items) that emits outside it never earns a body run."""
            prop: dict[str, Any] = {}
            pid = cd.proposal_id(seed, i, 0)
            by = []
            if proposer == "ai":
                try:
                    reply = await ai_call({
                        "task": ai["prompt"] or
                        "Propose the next candidate bindings for this "
                        "optimization loop.",
                        "agent": ai["agent"],
                        "iteration": i,
                        # materialize: the ai names gen input slots,
                        # not body binds — it picks intent; the
                        # runbook constructs
                        "binds": ([m["slot"] for m in gen["in"]]
                                  if gen_materialize
                                  else [b["slot"] for b in binds]),
                        "domains": ai_domains(),
                        "history": ai_history(),
                        "response_schema": {
                            "done": "true to end the loop",
                            "bindings": {"<slot>": "value"},
                            "note": "short reason (optional)"}}, i)
                except _LlmBudgetHit:
                    return None
                if reply.get("done"):
                    return None
                prop = {str(k): v for k, v in
                        (reply.get("bindings") or {}).items()}
                pid = cd.proposal_id(seed, i, 0)
                by.append(ai_label)
            elif proposer != "gen" and policy is not None \
                    and domain_targets:
                prop = policy.propose(history, i)
                if prop is None:
                    return None
                pid = getattr(policy, "last_pid", None) or pid
                by.append(f"policy:{policy_name}")
            bindings = {t: i for t in iter_targets}
            if iter_targets:
                by.append("iter")
            # materialize: prop feeds generator inputs, never body
            # slots — the gen's out map owns those instead
            if not gen_materialize:
                bindings.update(prop)
            item = None
            if chunks is not None:
                item = chunks[i] if batch > 1 else chunks[i][0]
                by.append(source)
            # the generator stage — one scoped gen-body run emits the
            # candidate for its `out`-mapped bind slots; wire/items
            # fill whatever it doesn't claim. Its failure or empty
            # output rejects the iteration rather than the campaign.
            if gen_iterates:
                gi = await gen_run(i, prop)
                gen_runs[i] = gi
                by.append(gen_label)
                if gen_materialize:
                    # the proposer's picks are part of the record —
                    # policies dedupe on them and declared domains
                    # constrain them, even though only gen outs bind
                    bindings.update(prop)
                if gi["failed"]:
                    return (bindings, pid,
                            "+".join(by) or source, "gen_failed")
                if not gi["outs"] or all(
                        v is None for v in gi["outs"].values()):
                    if gen["on_empty"] == "stop":
                        return None
                    return (bindings, pid,
                            "+".join(by) or source, "gen_empty")
                listed = [str(m.get("to") or "") for m in gen["out"]
                          if isinstance(
                              gi["outs"].get(str(m.get("to") or "")),
                              list)]
                if listed:
                    raise RuntimeError(
                        f"blueprint loop: generator emitted a list "
                        f"for {listed} — materialize/propose binds "
                        "one candidate per iteration; mode 'once' "
                        "zips a list output")
                for m in gen["out"]:
                    to = str(m.get("to") or "")
                    if to:
                        bindings[to] = gi["outs"].get(to)
            for b in binds:
                slot = str(b.get("slot") or "")
                if not slot or slot in bindings:
                    continue
                if slot in wired_lists:
                    bindings[slot] = wired_lists[slot][i]
                    if "wire" not in by:
                        by.append("wire")
                elif slot in scalar_feeds:
                    bindings[slot] = scalar_feeds[slot]
                elif values is not None:
                    if isinstance(item, dict):
                        bindings[slot] = item.get(
                            b.get("name") or slot)
                    elif slot == once_slot or len(naked) == 1:
                        bindings[slot] = item
                    else:
                        raise RuntimeError(
                            f"blueprint loop: a scalar {source} value "
                            f"can't feed multiple binds — bind "
                            f"{slot!r} needs a name-keyed dict item "
                            "or a domain")
                elif slot not in spaces:
                    raise RuntimeError(
                        f"blueprint loop: bind {slot!r} has no "
                        "proposer — declare a domain or wire a list")
            for tn, tp in item_targets:
                bindings[f"{tn}.{tp}"] = item
                by.append(source)
            # declared domains are a hard contract on EVERY proposer —
            # an ai/item value outside its space rejects pre-body,
            # never clamps
            pre_reject = next(
                (f"out_of_domain:{t}" for t, sp in spaces.items()
                 if t in bindings and not sp.contains(bindings[t])),
                "")
            return bindings, pid, "+".join(by) or source, pre_reject

        async def evaluate(i: int, bindings: dict, pid: str,
                           proposed_by: str, pre_reject: str) -> tuple:
            """One candidate end-to-end → (row, stop_now, body_failed)."""
            scope = self._child_scope(scope_path, f"{n.id}[{i}]")
            iter_t0 = time.monotonic()
            iter_started = _utcnow().isoformat()
            self.rt.loop_item_set(run_id, n.id, i, scope_path=scope,
                                  status="running")
            if journal is not None and i % trace_every == 0:
                journal.proposal(i, cd.Candidate(
                    iter=i, proposal_id=pid, bindings=bindings,
                    proposed_by=proposed_by), ai=ai_exchange.get(i))
            inj = {nid: dict(ports)
                   for nid, ports in base_injected.items()}
            # materialize keeps proposer keys (gen input slots) in the
            # bindings record — they aren't body nodes; inject only
            # slots that resolve inside the body plan
            for slot, v in bindings.items():
                tn, _, tp = slot.partition(".")
                if tp and tn in bnode_ids:
                    inj.setdefault(tn, {})[tp] = {
                        "kind": "inline", "value": v}
            aborted = {"by": ""}

            def early() -> str | None:
                if not reject_rules or not rule_targets:
                    return None
                partial = self._bp_partial_outs(run_id, rule_targets,
                                                scope)
                hits = cd.fired(reject_rules, partial, "reject")
                if hits:
                    aborted["by"] = f"rules[{hits[0][0]}]"
                    return aborted["by"]
                return None

            body_failed = False
            if pre_reject:
                # an out-of-domain proposal never earns a body run —
                # but it DOES earn a ledger row (auditability: the
                # record of what the proposer tried is the point)
                state = {}
                aborted["by"] = pre_reject
            else:
                try:
                    state = await self._run_scope(
                        run_id, bplan, scope, entry, injected=inj,
                        early_abort=early)
                    body_failed = any(
                        s in ("failed", "cancelled") for s in
                        state.values())
                except Exception:
                    body_failed = True
            outs = (self._bp_collect_outs(run_id, omap, scope)
                    if not pre_reject else {})
            ev = cd.Evaluation(proposal_id=pid, iter=i,
                               bindings=dict(bindings), outs=outs,
                               proposed_by=proposed_by)
            if aborted["by"]:
                ev.outcome = cd.Outcome.REJECTED
                ev.rejected_by = aborted["by"]
            elif body_failed:
                ev.outcome = cd.Outcome.FAILED
                ev.rejected_by = "body"
            else:
                hits = cd.fired(reject_rules, outs, "reject")
                if hits:
                    ev.outcome = cd.Outcome.REJECTED
                    ev.rejected_by = f"rules[{hits[0][0]}]"
            sc, e = cd.combine(scores_cfg, outs, direction)
            ev.scores = sc
            ev.energy = cd.apply_outcome(e, ev.outcome.value)
            stop_now = False
            if stop_rules and not body_failed \
                    and ev.outcome is cd.Outcome.ACCEPTED:
                votes = [cd.rules.evaluate(r, outs)
                         for r in stop_rules]
                stop_now = (any(v is True for v in votes)
                            if combine_mode == "any"
                            else bool(stop_rules) and all(
                                v is True for v in votes))
            item_status = ("failed" if ev.outcome is cd.Outcome.FAILED
                           else "ok")
            self.rt.loop_item_set(
                run_id, n.id, i, scope_path=scope,
                status=item_status,
                refs={"outcome": ev.outcome.value,
                      "energy": (ev.energy if math.isfinite(ev.energy)
                                 else None),
                      "rejected_by": ev.rejected_by or None})
            traced = tb is not None and (
                i % trace_every == 0
                or ev.outcome is not cd.Outcome.ACCEPTED)
            if traced and tb is not None and journal is not None:
                idx, det_dir = tb
                det = self._tbk_det(det_dir, run_id, n.id, i)
                det.section(run_id, node_id=n.id, iter=i, scope=scope)
                if i % trace_every != 0:
                    # failures/rejects off-cadence had no early
                    # proposal span — emit it now so a rejected or
                    # crashed candidate still shows what was tried
                    journal.proposal(i, cd.Candidate(
                        iter=i, proposal_id=pid, bindings=bindings,
                        proposed_by=proposed_by),
                        ai=ai_exchange.get(i))
                # the proposal's own record in the detail file — for
                # ai candidates that means the decide_fn contract +
                # reply, for deterministic ones just the bindings
                ex = ai_exchange.get(i)
                det.span(f"{journal.iter_span(i)}/propose", "proposal",
                         f"propose {i}", parent=journal.iter_span(i),
                         run_id=run_id,
                         attrs={"bindings": bindings,
                                "proposed_by": proposed_by,
                                **({"prompt": ex.get("req"),
                                    "reply": ex.get("reply")}
                                   if ex else {})})
                journal.iteration(
                    i, ev, scope=scope, started=iter_started,
                    latency_ms=self._ms(iter_t0),
                    input=_tbk.preview(bindings))
                det_status = ("ok" if ev.outcome is cd.Outcome.ACCEPTED
                              else "failed" if ev.outcome is
                              cd.Outcome.FAILED else "skipped")
                det.span(journal.iter_span(i), "iteration",
                         f"iter {i}", parent=journal.loop_span(),
                         run_id=run_id, seq=i, scope=scope,
                         started=iter_started, status=det_status,
                         latency_ms=self._ms(iter_t0),
                         input=_tbk.preview(bindings))
                self._tbk_scope_spans(det, run_id, scope,
                                      journal.iter_span(i),
                                      self._plan_titles(bplan),
                                      self._plan_refs(bplan))
                # the same node calls land in the index too — one
                # .tracebook subtree per iteration carries proposal,
                # verdict, and every body call (detail file keeps its
                # own copy either way)
                self._tbk_scope_spans(tb[0], run_id, scope,
                                      journal.iter_span(i),
                                      self._plan_titles(bplan),
                                      self._plan_refs(bplan))
                # generator run — its calls hang under a `generate`
                # span so each candidate's construction is inspectable
                gi = gen_runs.pop(i, None)
                if gi is not None and gplan is not None:
                    gspan = f"{journal.iter_span(i)}/generate"
                    gattrs = {"inputs": gi["inputs"],
                              "outs": gi["outs"],
                              "error": gi.get("error"),
                              "scope": gi["scope"]}
                    gstatus = "failed" if gi["failed"] else "ok"
                    det.span(gspan, "generate", f"gen {i}",
                             parent=journal.iter_span(i),
                             run_id=run_id, status=gstatus,
                             attrs=gattrs)
                    tb[0].span(gspan, "generate", f"gen {i}",
                               parent=journal.iter_span(i),
                               run_id=run_id, status=gstatus,
                               attrs=gattrs)
                    self._tbk_scope_spans(
                        det, run_id, gi["scope"], gspan,
                        self._plan_titles(gplan),
                        self._plan_refs(gplan))
                    self._tbk_scope_spans(
                        tb[0], run_id, gi["scope"], gspan,
                        self._plan_titles(gplan),
                        self._plan_refs(gplan))
                det.close(run_id, det_status, iter=i)
            if tb is not None and journal is not None:
                if ev.outcome is cd.Outcome.REJECTED:
                    journal.decision(i, ev.rejected_by, "reject")
                if stop_now:
                    journal.decision(i, "stop conditions", "stop",
                                     {"combine": combine_mode})
            # the abort's own cancellations aren't a body failure —
            # 'failed' means a node errored on its own
            return ev.row(), stop_now, \
                (body_failed and not aborted["by"]), scope

        # ---- drivers -------------------------------------------------
        results: list[dict] = []
        scopes: dict[int, str] = {}
        failed_any = False
        stopped = False
        sequential = (plan.execution_mode == "sequential"
                      or policy is not None or proposer == "ai"
                      or gen_iterates
                      or not (loop.get("parallel")
                              and int(loop.get("xargs") or 1) > 1))
        i = 0
        if sequential:
            while i < n_iters:
                if entry["cancel"].is_set():
                    break
                if max_seconds and \
                        time.monotonic() - loop_t0 > max_seconds:
                    break
                prop = await propose(i)
                if prop is None:
                    break
                row, stop_now, failed, scope = await evaluate(
                    i, *prop)
                scopes[i] = scope
                results.append(row)
                history.append(row)
                i += 1
                if failed:
                    failed_any = True
                    if on_error == "stop":
                        break
                if stop_now:
                    stopped = True
                    break
        else:
            xargs = min(int(loop.get("xargs") or 4),
                        self.flags.max_inflight_scopes)
            next_i, tasks = 0, {}

            async def run_one(k: int) -> tuple:
                prop = await propose(k)
                if prop is None:
                    return k, None, False, False, ""
                row, stop_now, failed, scope = await evaluate(k, *prop)
                return k, row, stop_now, failed, scope

            try:
                while next_i < n_iters or tasks:
                    if entry["cancel"].is_set():
                        break
                    while next_i < n_iters and len(tasks) < xargs:
                        k = next_i
                        next_i += 1
                        tasks[k] = asyncio.create_task(run_one(k))
                    if not tasks:
                        break
                    done, _ = await asyncio.wait(
                        list(tasks.values()),
                        return_when=asyncio.FIRST_COMPLETED)
                    for t in done:
                        k = next(kk for kk, v in tasks.items() if v is t)
                        del tasks[k]
                        try:
                            k, row, stop_now, failed, scope = \
                                t.result()
                        except asyncio.CancelledError:
                            continue
                        except Exception as e:
                            failed_any = True
                            self.rt.loop_item_set(
                                run_id, n.id, k, status="failed",
                                error=str(e)[:2000])
                            continue
                        if row is None:
                            continue
                        scopes[k] = scope
                        results.append(row)
                        history.append(row)
                        if failed:
                            failed_any = True
                        if stop_now:
                            stopped = True
                    if stopped or (failed_any and on_error == "stop"):
                        break
            finally:
                for t in tasks.values():
                    t.cancel()
                if tasks:
                    with suppress(Exception):
                        await asyncio.wait_for(
                            asyncio.gather(*tasks.values(),
                                           return_exceptions=True),
                            timeout=self.flags.stop_grace_s + 10)
        # never-launched iterations record 'skipped' — the manifest is
        # the full picture, never just the attempted subset
        unlaunched = range(i, n_iters) if sequential \
            else range(next_i, n_iters)
        for k in unlaunched:
            with suppress(Exception):
                self.rt.loop_item_set(
                    run_id, n.id, k, status="skipped",
                    error="aborted before start")

        results.sort(key=lambda r: r["iter"])
        kept: list[dict] = []
        if keep:
            acc = [r for r in results
                   if r.get("outcome") == "accepted"
                   and math.isfinite(r.get("energy", math.inf))]
            acc.sort(key=lambda r: r["energy"])
            kept = acc[:keep]

        final = ("cancelled" if entry["cancel"].is_set()
                 else "failed" if failed_any and on_error == "stop"
                 else "completed")
        with suppress(Exception):
            self._loop_commit_results(run_id, n, results, scope_path)
            if keep:
                self._bp_commit(run_id, n, "best", kept, "list",
                                scope_path)
            items = self.rt.loop_items(run_id, n.id)
            manifest = {
                "loop_node": n.id, "body_path": abs_path,
                "body_hash": sha, "source": source,
                "policy": policy_name or None, "seed": seed,
                "iterations": len(results),
                "outcomes": {o: sum(1 for r in results
                                    if r.get("outcome") == o)
                             for o in ("accepted", "rejected",
                                       "failed")},
                "kept": len(kept), "items": items,
                "llm_calls": llm_calls["n"],
            }
            self._bp_commit(run_id, n, "manifest", manifest, "dict",
                            scope_path)
        if tb is not None and journal is not None:
            with suppress(Exception):
                idx, _ = tb
                for it in self.rt.loop_items(run_id, n.id):
                    idx.item(
                        int(it["idx"]), run_id=run_id,
                        status=it["status"],
                        scope=it.get("scope_path") or "",
                        outs=_tbk.preview(it.get("artifact_refs")),
                        error=(str(it.get("error"))[:500]
                               if it.get("error") else None))
                if kept:
                    journal.select(kept)
                counts = {"ok": 0, "failed": 0, "skipped": 0}
                for it in items:
                    counts[it["status"]] = \
                        counts.get(it["status"], 0) + 1
                idx.span(journal.loop_span(), "loop", n.id,
                         run_id=run_id, started=loop_started,
                         status=final, latency_ms=self._ms(loop_t0))
                idx.close(run_id, final, iters=len(results),
                          stopped=stopped, llm_calls=llm_calls["n"],
                          **counts)

        # downstream sees the campaign winner's outs — best-ranked
        # when a keep pool exists, else the last accepted evaluation
        winner = kept[0] if kept else next(
            (r for r in reversed(results)
             if r.get("outcome") == "accepted"), None)
        if winner is not None:
            src_scope = scopes.get(winner["iter"])
            if src_scope:
                self._bp_emit(run_id, n, omap, demanded, src_scope,
                              scope_path)
        if entry["cancel"].is_set():
            return "cancelled"
        return final

    # ------------------------------------------------------------------
    # sys:blueprint:runbook
    # ------------------------------------------------------------------

    async def _exec_blueprint(self, run_id: str, n: PlanNode,
                              plan: ExecutionPlan, entry: dict,
                              scope_path: str) -> str:
        p = n.params
        # executes iff a mapped output is demanded — a `blueprint →
        # Loop.body` edge alone is parameterization (§9 decided)
        omap = [o for o in (p.get("output_map") or [])
                if isinstance(o, dict)]
        demanded = {
            frm.split(".", 1)[1]
            for frm, to in plan.edges
            if frm.split(".", 1)[0] == n.id
            and any(o.get("name") == frm.split(".", 1)[1]
                    for o in omap)}
        # repetition — params.loop/params.optimizer drive the campaign
        # (propose→bind→run→rules→score→history); a configured loop
        # runs even with no wired consumers — results/best/manifest
        # and the trace ARE its products
        loop_cfg = self._loop_cfg(p.get("loop"))
        opt_cfg = self._opt_cfg(p.get("optimizer"))
        # an enabled generator is itself a repetition payload — the
        # loop must take the campaign path for it to ever run
        opt_cfg["_gen"] = self._gen_cfg(p.get("generator"))
        if self._loop_active(loop_cfg, opt_cfg):
            return await self._exec_bp_campaign(
                run_id, n, plan, entry, scope_path, loop_cfg, opt_cfg,
                omap, demanded)
        raw = str(p.get("path") or "")
        bplan = None
        if not demanded:
            # definition carrier — record what was referenced for
            # lineage, complete instantly. Exception: a body containing
            # a side-effect sink (sys:blueprint:notebook) still runs —
            # unless this node only parameterizes a loop body.
            sha = ""
            try:
                bplan, _, sha = self._compile_body(entry, raw, caller=n.id)
            except Exception:
                sha = ""
            side_fx = (bplan is not None and any(
                bn.ref == "sys:blueprint:notebook"
                for bn in getattr(bplan, "nodes", [])))
            if not side_fx:
                self.artifacts.commit_inline(
                    run_id, n.id, "blueprint",
                    {"path": raw, "hash": sha,
                     "iface": p.get("iface") or {},
                     "input_map": p.get("input_map") or {},
                     "output_map": omap},
                    dtype="blueprint", scope_path=scope_path)
                return "completed"
            # fall through — run the body for its side effects

        if self._scope_depth(scope_path) >= self.flags.max_blueprint_depth:
            raise RuntimeError(
                f"blueprint depth exceeds "
                f"max_blueprint_depth={self.flags.max_blueprint_depth}")
        if bplan is None:
            bplan, abs_path, sha = self._compile_body(entry, raw,
                                                    caller=n.id)
        bp_scope = self._child_scope(scope_path, n.id)
        injected = self._resolve_input_map(
            run_id, p, plan, n.id, scope_path)

        # the CONFIG surface carries `loop` — only `trace` is consumed
        # today: one body run journals as a single-iteration campaign;
        # when the executor gains real repetition the same sink emits N
        loop_cfg = p.get("loop") if isinstance(p.get("loop"), dict) \
            else {}
        tb = self._tbk_open(entry, loop_cfg.get("trace"), run_id, n.id)
        iter_span = f"sp_{n.id}[0]"
        iter_t0 = time.monotonic()
        iter_started = _utcnow().isoformat()
        if tb is not None:
            idx, _ = tb
            idx.section(
                run_id, node_id=n.id, runbook=raw, body_sha=sha,
                meta={"iters": 1,
                      "loop": {k: v for k, v in loop_cfg.items()
                               if k != "trace"}})
        try:
            state = await self._run_scope(
                run_id, bplan, bp_scope, entry, injected=injected)
            bad = {k: s for k, s in state.items()
                   if s in ("failed", "cancelled")}
            if bad:
                raise RuntimeError(f"blueprint body failed: {bad}")
        except Exception:
            if tb is not None:
                idx, det_dir = tb
                det = self._tbk_det(det_dir, run_id, n.id, 0)
                for w in (det, idx):
                    w.span(iter_span, "iteration", "iter 0",
                           parent=f"sp_{n.id}", run_id=run_id, seq=0,
                           scope=bp_scope, started=iter_started,
                           status="failed",
                           latency_ms=self._ms(iter_t0), level="error")
                with suppress(Exception):
                    self._tbk_scope_spans(det, run_id, bp_scope,
                                          iter_span,
                                          self._plan_titles(bplan),
                                          self._plan_refs(bplan))
                    det.close(run_id, "failed", iter=0)
                    idx.span(f"sp_{n.id}", "loop", n.id,
                             run_id=run_id, started=iter_started,
                             status="failed",
                             latency_ms=self._ms(iter_t0))
                    idx.close(run_id, "failed", iters=1, failed=1)
            raise
        if tb is not None:
            idx, det_dir = tb
            det = self._tbk_det(det_dir, run_id, n.id, 0)
            det.section(run_id, node_id=n.id, iter=0, scope=bp_scope)
            for w in (det, idx):
                w.span(iter_span, "iteration", "iter 0",
                       parent=f"sp_{n.id}", run_id=run_id, seq=0,
                       scope=bp_scope, started=iter_started,
                       status="ok", latency_ms=self._ms(iter_t0),
                       input=_tbk.preview(
                           {f"{nid}.{port}": _bind_value(b)
                            for nid, ports in injected.items()
                            for port, b in ports.items()}))
            with suppress(Exception):
                self._tbk_scope_spans(det, run_id, bp_scope, iter_span,
                                      self._plan_titles(bplan),
                                      self._plan_refs(bplan))
                det.close(run_id, "ok", iter=0)
                idx.item(0, run_id=run_id, status="ok", scope=bp_scope)
                idx.span(f"sp_{n.id}", "loop", n.id, run_id=run_id,
                         started=iter_started, status="completed",
                         latency_ms=self._ms(iter_t0))
                idx.close(run_id, "completed", iters=1, ok=1)
        # re-commit demanded outputs at the caller's scope under their
        # socket names — copy the artifact, don't move the inner one
        self._bp_emit(run_id, n, omap, demanded, bp_scope, scope_path)
        return "completed"

    # ------------------------------------------------------------------
    # sys:blueprint:gate — durable human checkpoint
    # ------------------------------------------------------------------

    async def _exec_gate(self, run_id: str, n: PlanNode,
                         plan: ExecutionPlan, entry: dict,
                         scope_path: str) -> str:
        p = n.params
        timeout_min = float(p.get("timeout") or 0)
        on_timeout = str(p.get("on_timeout") or "abort")
        message = str(p.get("message") or "")
        approvers = p.get("approvers") or []
        expires = (_sql_dt(_utcnow() + timedelta(minutes=timeout_min))
                   if timeout_min > 0 else None)

        gate = self.rt.gate_create(
            run_id, n.id, scope_path=scope_path, message=message,
            approvers=[str(a) for a in approvers if a],
            expires_at=expires)
        gid = gate["id"]
        self.rt.set_state(run_id, f"gate:{n.id}:{scope_path}", gid)

        # auto-rules — conditions over upstream outputs evaluated
        # BEFORE the human wait; a decisive verdict resolves the row
        # instantly (same durable ledger — audit sees by='auto' plus
        # the rule trace), an undecidable one falls through to human
        auto, report = self._eval_gate_rules(run_id, n, plan,
                                             scope_path, entry)
        if report:
            self._gate_log(run_id, n, scope_path,
                           "".join(f"[gate] {ln}\n" for ln in report))
        if auto is not None:
            verdict, trace = auto
            with suppress(Exception):
                self.rt.gate_resolve(
                    gid, decision=(
                        "approved" if verdict == "approve"
                        else "rejected"),
                    by="auto", comment=trace)
            row = self.rt.gate_get(gid) or gate
        else:
            row = gate
            row = await self._gate_wait(run_id, n, entry, scope_path,
                                        gid, row, report)

        status = row["status"]
        comment = str(row.get("comment") or "")
        decided = status if status != "expired" else (
            "approved" if on_timeout == "continue" else "rejected")
        if status == "expired" and on_timeout != "continue":
            # timeout abort — activation still records 'rejected' so
            # nothing downstream can read a phantom approval
            entry.setdefault("activations", {})[f"{n.id}:{scope_path}"] = "rejected"
            self._gate_notify(run_id, n, gid,
                              "timed out (abort)", "expired")
            self.rt.transition_node(run_id, n.id, "running",
                                    scope_path=scope_path)
            return "failed"
        self._gate_notify(run_id, n, gid, comment or message,
                          status, by=row.get("decision_by"))
        # the card's Output panel reads the node log — leave the
        # decision (who/why) there so an auto-resolved gate isn't silent
        by = row.get("decision_by") or "system"
        verb = {"approved": "approved", "rejected": "rejected"}.get(
            decided, decided)
        self._gate_log(
            run_id, n, scope_path,
            f"[gate] {verb} by {'rules' if by == 'auto' else by}"
            + (f" — {comment}" if comment else "") + "\n")
        # back to running to commit outputs — waiting→running is a
        # legal edge (auto-resolved gates never left 'running', so
        # the transition is a no-op for them — skip it)
        if auto is None:
            self.rt.transition_node(run_id, n.id, "running",
                                    scope_path=scope_path)

        # feedback socket always carries the comment
        self._gate_commit(run_id, n, "feedback", comment, scope_path)
        wired_reject = any(
            frm.split(".", 1)[0] == n.id
            and frm.split(".", 1)[1] == "rejected"
            for frm, _ in plan.edges)
        entry.setdefault("activations", {})[f"{n.id}:{scope_path}"] = (
            "approved" if decided == "approved" else "rejected")
        self.rt.set_state(
            run_id, f"activation:{n.id}:{scope_path}",
            entry["activations"][f"{n.id}:{scope_path}"])

        if decided == "approved":
            self._gate_passthrough(run_id, n, plan, entry,
                                   "approved", scope_path)
            return "completed"
        if wired_reject:
            self._gate_passthrough(run_id, n, plan, entry,
                                   "rejected", scope_path)
            return "completed"
        # an unwired reject still fails the run (§10)
        return "failed"

    def _gate_log(self, run_id: str, n: PlanNode, scope_path: str,
                  text: str) -> None:
        """One line into the node's stdout.log (same layout the
        subprocess nodes use) so the card's Output panel shows it."""
        from .runtime.logs import LogBuffer
        root = Path(self.artifacts.root) / run_id / "__work__"
        if scope_path:
            seg = scope_path.replace("[", "_").replace("]", "")
            seg = "_" if seg in ("", ".", "..") else \
                seg.replace("/", "_").replace("\\", "_")
            root = root / seg
        buf = LogBuffer(self.events, run_id, n.id,
                        root / n.id.replace("/", "__") / "stdout.log",
                        scope_path=scope_path, flush_ms=0,
                        on_counters=lambda lines, tail:
                            self.rt.set_log_counters(
                                run_id, n.id, lines=lines,
                                last_log=tail, scope_path=scope_path))
        try:
            buf.write(text)
        finally:
            buf.close()

    async def _gate_wait(self, run_id: str, n: PlanNode, entry: dict,
                         scope_path: str, gid: str,
                         row: dict,
                         report: list[str] | None = None) -> dict:
        """The human wait — durable row + wake event; the poll interval
        guarantees progress even when the wake is missed."""
        wake = asyncio.Event()
        entry.setdefault("gate_wakes", {})[gid] = wake
        entry.setdefault("waiting_nodes", set()).add(
            f"{scope_path}/{n.id}")
        # waiting lands BEFORE the pause check — the aggregate must
        # already see this node's row as 'waiting', not 'running'
        self.rt.transition_node(run_id, n.id, "waiting",
                                scope_path=scope_path)
        self._maybe_pause_run(run_id, entry)
        # the reviewer's notification carries why they were asked —
        # the rule results, not just the static message
        note = str(n.params.get("message") or "")
        if report:
            note = (note + "\n\n" if note else "") + "\n".join(report)
        self._gate_notify(run_id, n, gid, note, "waiting")
        try:
            while True:
                if entry["cancel"].is_set():
                    with suppress(Exception):
                        self.rt.gate_resolve(
                            gid, decision="cancelled", by="system")
                    raise asyncio.CancelledError()
                row = self.rt.gate_get(gid) or row
                if row["status"] != "pending":
                    break
                # wall-clock expiry — stored, so a restart can't
                # silently extend the wait
                if row.get("expires_at") and \
                        _sql_dt(_utcnow()) >= row["expires_at"]:
                    with suppress(Exception):
                        self.rt.gate_resolve(
                            gid, decision="expired", by="system")
                    row = self.rt.gate_get(gid) or row
                    break
                try:
                    await asyncio.wait_for(
                        wake.wait(), timeout=self.flags.gate_poll_s)
                except asyncio.TimeoutError:
                    pass
        finally:
            entry["gate_wakes"].pop(gid, None)
            entry["waiting_nodes"].discard(f"{scope_path}/{n.id}")
            self._maybe_pause_run(run_id, entry, resume=True)
        return row

    def _eval_gate_rules(self, run_id: str, n: PlanNode,
                         plan: ExecutionPlan, scope_path: str,
                         entry: dict | None = None
                         ) -> tuple[tuple[str, str] | None, list[str]]:
        """Auto-decide rules over upstream outputs. A rule is
        {node, path, op, value} — path is 'port.field.sub' (the port
        segment is optional when the source has one out-port). EVERY
        rule is evaluated and reported (✓ passed, ✗ failed, ? couldn't
        be read) so the reviewer sees exactly which condition held. An
        unreadable rule means no auto-verdict — a person decides, never
        a guess. Otherwise the combined result maps through
        when_true/when_false ('ask' → a person).
        Returns ((verdict, audit-trace) | None, report lines)."""
        rules = n.params.get("rules")
        if not isinstance(rules, list) or not rules:
            return None, []
        mode = str(n.params.get("rules_mode") or "all")
        report: list[str] = []
        results: list[bool] = []
        traces: list[str] = []
        unreadable = False
        for i, r in enumerate(rules, 1):
            if not isinstance(r, dict):
                report.append(f"rule {i} ? malformed rule")
                unreadable = True
                continue
            ok, text = self._eval_gate_rule(run_id, r, plan,
                                            scope_path, entry or {})
            if ok is None:
                unreadable = True
                report.append(f"rule {i} ? {text}")
                continue
            results.append(ok)
            traces.append(text)
            report.append(f"rule {i} {'✓' if ok else '✗'} {text}")
        if unreadable:
            report.append("some rules could not be read — "
                          "asking a human")
            return None, report
        combined = all(results) if mode == "all" else any(results)
        action = str(n.params.get(
            "when_true" if combined else "when_false")
            or ("approve" if combined else "ask"))
        label = {"approve": "auto-approve", "reject": "auto-reject",
                 "ask": "asking a human"}.get(action, action)
        passed = sum(results)
        report.append(
            f"{passed}/{len(results)} rules passed "
            f"({'all' if mode == 'all' else 'any'} required) → {label}")
        if action == "ask":
            return None, report
        trace = "auto: " + (" AND " if mode == "all" else " OR ").join(
            traces)
        return (("approve" if action == "approve" else "reject",
                 trace[:self.flags.max_gate_comment_chars]), report)

    def _eval_gate_rule(self, run_id: str, r: dict,
                        plan: ExecutionPlan, scope_path: str,
                        entry: dict) -> tuple[bool | None, str]:
        """One rule → (True|False, readable trace), or (None, reason)
        when the source's output can't be read."""
        src_id = str(r.get("node") or "")
        op = str(r.get("op") or "is")
        segs = [s for s in str(r.get("path") or "").split(".") if s]
        # a solo ▶ cast runs a sub-plan holding only the gate — the
        # source lives in the full plan and its artifact in the run
        # the cast resumed from, exactly like normal input resolution
        src = (entry.get("full_plan") or plan).node(src_id) \
            or plan.node(src_id)
        if src is None:
            return None, f"node '{src_id}' not found"
        if not src.out_ports:
            return None, f"'{src_id}' has no outputs"
        title = src.title or src_id

        def port_for(seg: str):
            # the card shows a port's NAME; the artifact is stored
            # under its id — accept whichever the user typed
            return next((p for p in src.out_ports
                         if seg in (p.id, p.name)), None)

        first = port_for(segs[0]) if segs else None
        if first is not None:
            port, keys = first.id, segs[1:]
        elif len(src.out_ports) == 1:
            port, keys = src.out_ports[0].id, segs
        else:
            names = ", ".join(p.name or p.id for p in src.out_ports)
            return None, (f"'{title}' has several outputs ({names})"
                          f" — start the path with one of them")
        port_decl = next((p for p in src.out_ports if p.id == port), None)
        art = self.artifacts.find_upstream(
            run_id, src_id, port, scope_path=scope_path)
        if art is None and entry.get("resume_from"):
            art = self.artifacts.find_in_chain(
                entry["resume_from"], src_id, port,
                scope_path=scope_path)
        if art is None:
            return None, f"'{title}' has no output yet — run it first"
        body = _json_body(art)
        ks = list(keys)
        # a path's first segment may redundantly name the port (by
        # display name or id) — strip it unless the body really has
        # that key, so `drug_likeness.MW` works whether the JSON is
        # wrapped under `drug_likeness` or `result`
        if (ks and port_decl is not None
                and ks[0] in (port_decl.id, port_decl.name)
                and not (isinstance(body, dict) and ks[0] in body)):
            ks = ks[1:]
        actual, missing_key = _dig(body, ks)
        if (missing_key and ks and missing_key == ks[0]
                and port_decl is not None and isinstance(body, dict)):
            # script outputs often arrive wrapped under the port's
            # name/id — {"drug_likeness": {...}} — so a first-segment
            # miss retries inside the wrapper rather than reporting
            # the field missing
            wrap = next((w for w in (port_decl.name, port_decl.id)
                         if w and w in body
                         and isinstance(body[w], (dict, list))), None)
            if wrap is not None:
                actual, missing_key = _dig(body[wrap], ks)
        label = title + (" › " + ".".join(ks) if ks else "")
        sym = _OP_SYMBOL.get(op, op)
        want = "" if op in _NO_VALUE_OPS else \
            f" {r.get('value')}"
        if missing_key and op not in ("exists", "missing"):
            # comparing against a field that isn't there is a mapping
            # mistake, not a failed condition — never let a typo count
            # as "rule failed" (it could auto-reject). A person decides.
            avail = list(actual)[:12] if isinstance(actual, dict) else []
            hint = (f" Available: {', '.join(map(str, avail))}"
                    f"{' …' if isinstance(actual, dict) and len(actual) > 12 else ''}"
                    if avail else "")
            return None, (f"{label} {sym}{want} — field "
                          f"'{missing_key}' not found.{hint}")
        res = _gate_rule_eval(op, actual, bool(missing_key),
                              r.get("value"))
        shown = "<missing>" if missing_key else json.dumps(actual)
        if len(shown) > 60:
            shown = shown[:57] + "..."
        return res, f"{label} {sym}{want} (got {shown})"

    def _gate_commit(self, run_id: str, n: PlanNode, port: str,
                     value: Any, scope_path: str) -> None:
        if not any(pt.id == port for pt in n.out_ports):
            return
        art = self.artifacts.commit_inline(
            run_id, n.id, port, value, dtype="string",
            scope_path=scope_path)
        self.events.append(run_id, "artifact", node_id=n.id,
                           scope_path=scope_path,
                           payload={"port": port,
                                    "path": art["path"],
                                    "bytes": art["bytes"],
                                    "dtype": "string"})

    def _gate_passthrough(self, run_id: str, n: PlanNode,
                          plan: ExecutionPlan, entry: dict,
                          port: str, scope_path: str) -> None:
        """The gate's `in` value flows out the chosen route socket."""
        if not any(pt.id == port for pt in n.out_ports):
            return
        art = self._edge_artifact(run_id, plan, n.id, "in", scope_path)
        if art is not None:
            src = Path(art["path"])
            dest = self.artifacts.path(run_id, n.id, port, scope_path)
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_suffix(".tmp")
            import shutil
            shutil.copy2(src, tmp)
            committed = self.artifacts.commit(
                run_id, n.id, port, tmp,
                dtype=str(art.get("dtype") or "any"),
                scope_path=scope_path)
        else:
            committed = self.artifacts.commit_inline(
                run_id, n.id, port, None, dtype="any",
                scope_path=scope_path)
        self.events.append(run_id, "artifact", node_id=n.id,
                           scope_path=scope_path,
                           payload={"port": port,
                                    "path": committed["path"],
                                    "bytes": committed["bytes"],
                                    "dtype": committed["dtype"]})

    def _gate_notify(self, run_id: str, n: PlanNode, gid: str,
                     body: str, status: str,
                     by: str | None = None) -> None:
        with suppress(Exception):
            _ntf.push(
                self.rt.store, self.bus, self.owner,
                nid=f"gate:{gid}", kind="gate",
                title=f"Gate — {n.title or n.id}",
                body=body,
                status=("warning" if status == "waiting"
                        else "success" if status == "approved"
                        else "error" if status == "rejected"
                        else "info"),
                data={"run_id": run_id, "node_id": n.id,
                      "gate_id": gid, "status": status,
                      "decision_by": by})

    def _maybe_pause_run(self, run_id: str, entry: dict,
                         resume: bool = False) -> None:
        """A run whose only live work is humans-thinking shows
        'paused', not 'running' — dashboards shouldn't count wall-clock
        approval time as execution."""
        try:
            run = self.rt.get_run(run_id)
            if not run:
                return
            if resume or not entry.get("waiting_nodes"):
                if run["status"] == "paused":
                    self.rt.transition_run(run_id, "running")
                return
            agg = self.rt.run_aggregate(run_id)
            c = agg["counts"]
            if not (c.get("running") or c.get("queued")) and \
                    c.get("waiting") and run["status"] == "running":
                self.rt.transition_run(run_id, "paused")
        except Exception:
            pass

    # -- public resolve (route thread → dispatch loop) -----------------

    def resolve_gate(self, run_id: str, node_id: str, gate_id: str,
                     *, decision: str, by: str,
                     comment: str = "") -> dict[str, Any]:
        """Route-facing gate resolution. Idempotent — the first
        decision wins, callers get the stored row either way."""
        if decision not in ("approved", "rejected"):
            raise OrchestratorError(
                f"decision must be approved|rejected, got "
                f"{decision!r}", 400)
        g = self.rt.gate_get(gate_id)
        if g is None or g["run_id"] != run_id or \
                g["node_id"] != node_id:
            raise OrchestratorError("gate not found for run/node", 404)
        row = self.rt.gate_resolve(
            gate_id, decision=decision, by=by,
            comment=comment[:self.flags.max_gate_comment_chars])
        if row is None:
            row = self.rt.gate_get(gate_id)
        with self._reg_lock:
            entry = self._live.get(run_id)
        ev = (entry or {}).get("gate_wakes", {}).get(gate_id)
        if ev is not None and self._loop is not None:
            self._loop.call_soon_threadsafe(ev.set)
        return row or g

    # ------------------------------------------------------------------
    # sys:agent:router — route / rerun / stop verdicts
    # ------------------------------------------------------------------

    _ROUTER_CONTEXT_CHARS = 4000
    _ROUTER_ACTIONS = ("route", "stop", "rerun")

    async def _exec_router(self, run_id: str, n: PlanNode,
                           plan: ExecutionPlan, entry: dict,
                           scope_path: str) -> str:
        """Decide, then record — the router never schedules work.

        The verdict lands in `activations` (the gate's dead-edge
        mechanism: _activation_skip kills branches whose out-port lost)
        plus a `decision` artifact and, for `rerun`, a durable
        rerun_request in run_state that a campaign controller picks up.
        Anything it cannot validate fails the node — a router that
        can't express its intent is a bug, never a silent guess."""
        p = n.params
        strategy = str(p.get("strategy") or "")
        if not strategy:
            # legacy param: model_type classifier ≈ deterministic rule
            strategy = ("rule" if str(p.get("model_type") or "")
                        == "classifier" else "llm")
        mode = str(p.get("mode") or "route")
        routes = [r for r in (p.get("routes") or [])
                  if isinstance(r, dict) and r.get("name")]
        if not routes:
            raise OrchestratorError(
                f"router {n.id!r}: no routes declared", 400)

        sent_prompt: str | None = None
        if strategy == "rule":
            verdict, report = self._router_decide_rule(
                run_id, n, plan, entry, scope_path, routes)
        elif strategy == "llm":
            ctx = self._router_context(run_id, n, plan, entry,
                                       scope_path)
            try:
                verdict, report, sent_prompt = (
                    await self._router_decide_llm(
                        run_id, n, plan, ctx, routes, mode, entry))
            except OrchestratorError as e:
                # a cancel interrupt isn't a node failure — the run is
                # going down, so the node reports cancelled
                if (e.status_code == 499
                        and entry["cancel"].is_set()):
                    return "cancelled"
                raise
        elif strategy == "search":
            verdict, report = self._router_decide_search(
                run_id, n, plan, entry, scope_path, routes)
        else:
            raise OrchestratorError(
                f"router {n.id!r}: unknown strategy {strategy!r} "
                "(rule | llm | search)", 400)
        if report:
            self._gate_log(run_id, n, scope_path,
                           "".join(f"[router] {ln}\n" for ln in report))

        v = self._router_verdict(n, plan, entry, verdict,
                                 routes, mode)
        # audit fields that only exist for llm — the exact contract
        # sent, so a replay needs no model call and an audit can show
        # what the model actually saw
        v["verdict"]["_model"] = (str(p.get("model") or "")
                                  if strategy == "llm" else None)
        v["verdict"]["_prompt"] = sent_prompt

        # record — activation (in-memory + durable) is what _activation_
        # skip reads; `decision` lands as an artifact AND run_state so
        # a later replay/controller sees the same verdict verbatim
        entry.setdefault("activations", {})[f"{n.id}:{scope_path}"] = v["chosen_port"]
        self.rt.set_state(run_id,
                          f"activation:{n.id}:{scope_path}",
                          v["chosen_port"])
        self.rt.set_state(run_id,
                          f"router_decision:{n.id}:{scope_path}",
                          v["verdict"])
        self._gate_log(
            run_id, n, scope_path,
            f"[router] verdict: {json.dumps(v['verdict'], default=str)}"
            f" → port '{v['chosen_port']}'\n")
        if v["verdict"]["action"] == "rerun":
            self.rt.set_state(
                run_id, f"rerun_request:{n.id}:{scope_path}",
                v["verdict"]["rerun"])
        self._router_commit(run_id, n, "decision",
                            {"verdict": v["verdict"],
                             "strategy": strategy,
                             "notes": v["verdict"].get("notes") or ""},
                            scope_path)
        if v["verdict"]["action"] == "route":
            self._router_passthrough(run_id, n, plan, entry,
                                     v["chosen_port"], scope_path)
        return "completed"

    def _router_context(self, run_id: str, n: PlanNode,
                        plan: ExecutionPlan, entry: dict,
                        scope_path: str) -> dict[str, Any]:
        """Bounded decision context — JSON artifact bodies inlined up
        to a char cap; file artifacts degrade to a path reference, raw
        bytes never enter the prompt."""
        cap = int(n.params.get("context_chars")
                  or self._ROUTER_CONTEXT_CHARS)

        def trunc(v: Any) -> Any:
            s = json.dumps(v, default=str)
            return v if len(s) <= cap else (
                s[:cap] + "…<truncated>")

        ctx: dict[str, Any] = {"input": None, "named_inputs": {}}
        art = self._edge_artifact(run_id, plan, n.id, "input",
                                  scope_path)
        if art is None and entry.get("resume_from"):
            srcs = self._edge_sources(n, plan, "input")
            if srcs:
                sp = next((frm.split(".", 1)[1]
                           for frm, to in plan.edges
                           if to.split(".", 1)[0] == n.id
                           and to.split(".", 1)[1] == "input"), "")
                art = self.artifacts.find_in_chain(
                    entry["resume_from"], srcs[0], sp,
                    scope_path=scope_path)
        if art is not None:
            ctx["input"] = trunc(_json_body(art))
        fp = entry.get("full_plan") or plan
        for spec in (n.params.get("inputs") or []):
            if not isinstance(spec, dict) or not spec.get("node"):
                continue
            name = str(spec.get("name") or spec["node"])
            src_id = str(spec["node"])
            src = fp.node(src_id) or plan.node(src_id)
            port = str(spec.get("port") or "")
            if not port and src is not None and src.out_ports:
                port = src.out_ports[0].id
            art = (self.artifacts.find_upstream(
                       run_id, src_id, port, scope_path=scope_path)
                   if port else None)
            if art is None and port and entry.get("resume_from"):
                art = self.artifacts.find_in_chain(
                    entry["resume_from"], src_id, port,
                    scope_path=scope_path)
            ctx["named_inputs"][name] = {
                "node": src_id,
                "prompt": str(spec.get("prompt") or ""),
                "value": trunc(_json_body(art)) if art else None}
        return ctx

    def _router_decide_rule(self, run_id: str, n: PlanNode,
                            plan: ExecutionPlan, entry: dict,
                            scope_path: str,
                            routes: list[dict]
                            ) -> tuple[dict, list[str]]:
        """First route whose rules pass wins; the route marked
        default:true is the last resort (a ruleless route only stands
        in when nothing is marked). No match + no fallback → the node
        fails. Reuses the gate's rule evaluator so {node,path,op,value}
        means the same thing everywhere."""
        report: list[str] = []
        wired_src = (self._edge_sources(n, plan, "input") or [""])[0]
        # the fallback is the route marked default; only when nothing
        # is marked does a ruleless route stand in (legacy shorthand).
        # A default route WITH rules still falls back when its own
        # rules fail — 'default' means 'last resort', not 'exempt'.
        marked = [r for r in routes if r.get("default")]
        ruleless = [r for r in routes
                    if not [x for x in (r.get("rules") or [])
                            if isinstance(x, dict)]]
        fallback = (marked[0] if marked
                    else ruleless[0] if ruleless else None)
        if len(marked) > 1:
            report.append(
                f"! {len(marked)} routes marked default — using "
                f"'{marked[0]['name']}'")
        for r in routes:
            name = str(r["name"])
            rules = [x for x in (r.get("rules") or [])
                     if isinstance(x, dict)]
            if not rules:
                report.append(f"route '{name}': no rules"
                              + (" — fallback"
                                 if r is fallback else ""))
                continue
            mode = str(r.get("rules_mode") or "all")
            results: list[bool] = []
            for i, rule in enumerate(rules, 1):
                rule = dict(rule)
                if not rule.get("node"):
                    rule["node"] = wired_src
                ok, text = self._eval_gate_rule(
                    run_id, rule, plan, scope_path, entry)
                if ok is None:
                    # an unreadable rule can't count as pass — skip
                    # this route entirely (the next one may still win)
                    report.append(
                        f"route '{name}' rule {i} ? {text} — route skipped")
                    results = []
                    break
                results.append(ok)
                report.append(
                    f"route '{name}' rule {i} "
                    f"{'✓' if ok else '✗'} {text}")
            if results and (all(results) if mode == "all"
                            else any(results)):
                report.append(f"→ route '{name}' selected")
                return {"action": "route", "route": name,
                        "decided_by": "rule"}, report
        if fallback is not None:
            name = str(fallback["name"])
            report.append(f"→ fallback route '{name}'")
            return {"action": "route", "route": name,
                    "decided_by": "rule:fallback"}, report
        raise OrchestratorError(
            f"router {n.id!r}: no route matched and no fallback "
            "route declared", 400)

    def _router_decide_search(self, run_id: str, n: PlanNode,
                              plan: ExecutionPlan, entry: dict,
                              scope_path: str, routes: list[dict]
                              ) -> tuple[dict, list[str]]:
        """The optimizer proper (ROUTER_AND_OPTIMIZER §5): a seeded,
        deterministic policy proposes the next overrides from the
        campaign's own history — no LLM, no cost, replayable. None
        back from the policy = the space is converged/exhausted →
        route out (default route, else the first)."""
        import random
        from .search import POLICIES

        p = n.params
        spec = p.get("search")
        policy_name = (str(spec.get("policy") or "grid")
                       if isinstance(spec, dict)
                       else str(spec or "grid"))
        propose = POLICIES.get(policy_name)
        if propose is None:
            raise OrchestratorError(
                f"router {n.id!r}: unknown search policy "
                f"{policy_name!r} (grid | random | evolutionary)", 400)
        tunables = [t for t in (p.get("tunables") or [])
                    if isinstance(t, dict) and t.get("target")]
        if not tunables:
            # router 'tunables' empty = every declared plan tunable —
            # the same fallback the llm strategy uses; a node's own
            # 'tunables' list is the port-form declaration
            tunables = [
                dict(t, target=f"{pn.id}.{t['port']}")
                for pn in plan.nodes
                for t in (pn.tunables or [])
                if isinstance(t, dict) and t.get("port")]
        if not tunables:
            raise OrchestratorError(
                f"router {n.id!r}: strategy 'search' needs a "
                "'tunables' list of {target, values|min|max|step} — "
                "on the router or declared on a node", 400)
        crow = self.rt.campaign_run_for(run_id)
        if crow is None:
            raise OrchestratorError(
                f"router {n.id!r}: strategy 'search' decides from the "
                "campaign tree — this run isn't in a campaign "
                "(set mode:'optimize')", 400)
        camp = self.rt.get_campaign(crow["campaign_id"]) or {}
        objective = dict(camp.get("objective")
                         or p.get("objective") or {})
        metric = objective.get("metric")
        history: list[dict] = []
        for r in self.rt.campaign_runs(camp["id"]):
            if str(r["run_id"]).startswith("pending_"):
                continue
            ov = {c["target"]: c.get("to")
                  for c in ((r.get("delta") or {}).get("changes") or [])
                  if isinstance(c, dict) and c.get("target")}
            ms = (self.rt.run_metrics(r["run_id"], name=str(metric))
                  if metric else [])
            history.append({"overrides": ov,
                            "score": ms[0]["value"] if ms else None,
                            "run_id": r["run_id"]})
        seed = p.get("seed", 0)
        rng = random.Random(f"{seed}:{len(history)}")
        cand = propose(tunables, history, objective, rng)
        best = None
        scored = [h for h in history if h["score"] is not None]
        if scored:
            goal = str(objective.get("goal") or "max")
            b = (max if goal != "min" else min)(
                scored, key=lambda h: h["score"])
            best = f"{b['score']} @ {b['overrides']}"
        report = [f"search: policy={policy_name} history="
                  f"{len(history)} tried"
                  + (f" best={best}" if best else "")]
        if cand is None:
            marked = [r for r in routes if r.get("default")]
            out = (marked or routes)[0]
            report.append(f"→ space exhausted — route "
                          f"'{out['name']}'")
            return {"action": "route", "route": str(out["name"]),
                    "decided_by": f"search:{policy_name}",
                    "notes": "search converged/exhausted"}, report
        frm = str(p.get("rerun_from") or
                  str(tunables[0]["target"]).split(".", 1)[0])
        report.append(f"→ propose {cand} from '{frm}'")
        return {"action": "rerun",
                "rerun": {"from": frm, "overrides": cand,
                          "reason": f"search:{policy_name} proposal"},
                "decided_by": f"search:{policy_name}"}, report

    async def _router_decide_llm(self, run_id: str, n: PlanNode,
                                 plan: ExecutionPlan, ctx: dict,
                                 routes: list[dict],
                                 mode: str, entry: dict
                                 ) -> tuple[dict, list[str], str]:
        """decide_fn is injected by the service layer — the orchestrator
        never imports the agent package. The client gets a fully
        assembled prompt and must return the verdict dict.

        The call is bounded: decide_timeout_s per attempt, decide_retries
        extra attempts on transient failure (anything that isn't an
        OrchestratorError), and a cancellation check between attempts —
        a hung or rate-limited model must not wedge the run."""
        if self.decide_fn is None:
            raise OrchestratorError(
                f"router {n.id!r}: strategy 'llm' needs a decision "
                "service (OrchestratorService.decide_fn)", 501)
        actions = list(self._ROUTER_ACTIONS) if mode == "optimize" \
            else ["route", "stop"]
        prompt = self._router_prompt(run_id, n, plan, ctx,
                                     routes, actions, mode, entry)
        timeout = float(n.params.get("decide_timeout")
                        or self.flags.router_decide_timeout_s)
        retries = max(0, int(n.params.get("decide_retries")
                             if n.params.get("decide_retries")
                             is not None
                             else self.flags.router_decide_retries))
        req = {
            "model": str(n.params.get("model") or ""),
            "prompt": prompt,
            "node": n.id,
            "expects": "json",
            # the production decider keys its conversation session on
            # these — one thread per router node per runbook
            "run_id": run_id,
            "runbook": (self.rt.get_run(run_id) or {})
                       .get("runbook_path") or "",
        }
        report: list[str] = []
        raw: Any = None
        repair = ""
        for attempt in range(1, retries + 2):
            if entry["cancel"].is_set():
                raise OrchestratorError(
                    f"router {n.id!r}: cancelled while waiting for "
                    "the decision service", 499)
            req["prompt"] = prompt + repair
            try:
                raw = await asyncio.wait_for(
                    asyncio.to_thread(self.decide_fn, req),
                    timeout=timeout)
            except asyncio.TimeoutError:
                report.append(
                    f"llm attempt {attempt}: timed out after "
                    f"{timeout}s")
                if attempt > retries:
                    raise OrchestratorError(
                        f"router {n.id!r}: decision service timed "
                        f"out ({retries + 1} attempts, "
                        f"{timeout}s each)", 504)
            except OrchestratorError:
                raise
            except Exception as e:
                report.append(
                    f"llm attempt {attempt}: {type(e).__name__}: {e}")
                if attempt > retries:
                    raise OrchestratorError(
                        f"router {n.id!r}: decision service failed "
                        f"({retries + 1} attempts): "
                        f"{type(e).__name__}: {e}", 502)
            else:
                # a reply arrived — normalize it NOW, inside the retry
                # loop: a malformed verdict is a transient model
                # failure like a 429 (small models drop quotes and
                # commas routinely). The next attempt's prompt carries
                # the parse error so the fix is informed, not blind.
                if isinstance(raw, str):
                    parsed, why = self._verdict_json(raw)
                    if parsed is None:
                        report.append(
                            f"llm attempt {attempt}: reply was not "
                            f"JSON ({why})")
                        if attempt > retries:
                            raise OrchestratorError(
                                f"router {n.id!r}: decision service "
                                f"returned unparseable JSON "
                                f"({retries + 1} attempts): {why}", 502)
                        repair = (
                            "\n\nYour previous reply was not valid "
                            f"JSON ({why}). Respond with ONLY the "
                            "JSON object.")
                        raw = None
                        await asyncio.sleep(min(2.0 * attempt, 10.0))
                        continue
                    raw = parsed
                elif not isinstance(raw, dict):
                    raise OrchestratorError(
                        f"router {n.id!r}: decision service returned "
                        f"{type(raw).__name__}, expected dict", 502)
                break
            # brief backoff between retries — a 429 needs a beat, not
            # an immediate hammer
            await asyncio.sleep(min(2.0 * attempt, 10.0))
        if not isinstance(raw, dict):
            raise OrchestratorError(
                f"router {n.id!r}: decision service returned "
                f"{type(raw).__name__}, expected dict", 502)
        report.append(
            f"llm verdict: {json.dumps(raw, default=str)[:400]}")
        return raw, report, str(req["prompt"])

    @staticmethod
    def _verdict_json(raw: str) -> tuple[Any | None, str]:
        """LLM reply → (parsed, why-not). Fences first, strict loads,
        then a leading {…}-block decode — models wrap verdicts in
        prose or fences often enough that the extra pass earns its
        keep; genuinely broken JSON returns the parser's reason."""
        s = raw.strip()
        if s.startswith("```"):
            s = s.strip("`").split("\n", 1)[-1].strip()
            if s.endswith("```"):
                s = s[:-3].strip()
        try:
            return json.loads(s), ""
        except ValueError as e:
            err = str(e)
        start = s.find("{")
        if start >= 0:
            try:
                return json.JSONDecoder().raw_decode(s, start)[0], ""
            except ValueError:
                pass
        return None, err

    def _router_prompt(self, run_id: str, n: PlanNode,
                       plan: ExecutionPlan, ctx: dict,
                       routes: list[dict], actions: list[str],
                       mode: str, entry: dict | None = None) -> str:
        """The whole contract the model sees. Deliberately plain JSON —
        the model's raw reply is stored as the decision record.

        Optimize mode adds the full search context: the objective (so
        'higher' is stated, not guessed), the tunable space the verdict
        may legally override (router-param space if declared, else the
        plan's declared tunables qualified 'node.port'), and the
        campaign budget spent/limits — an LLM that can't see the space
        proposes overrides the validator must reject."""
        spec: dict[str, Any] = {
            "task": "You are a workflow router node. Judge the input "
                    "and decide the next step.",
            "instruction": str(n.params.get("prompt") or
                             "Choose the best route."),
            "input": ctx.get("input"),
            "named_inputs": ctx.get("named_inputs") or {},
            "routes": [{"name": r["name"],
                        "description": str(r.get("desc") or "")}
                       for r in routes],
            "allowed_actions": actions,
            "response_schema": {
                "action": "one of allowed_actions",
                "route": "route name — required when action=route",
                "rerun": "required when action=rerun: "
                         "{from: <ancestor node id>, "
                         "overrides: {<tunable>: <value>}, "
                         "reason: <why>}",
                "confidence": "0..1",
                "notes": "short rationale",
            },
        }
        if mode != "optimize":
            return json.dumps(spec, default=str)
        p = n.params
        spec["objective"] = (dict(p["objective"])
                             if hasattr(p.get("objective"), "get")
                             else None)
        # tunable space — the router's own list wins (the user-chosen
        # search space); the plan's declared tunables are the legal
        # fallback the validator enforces anyway. Both arrive frozen
        # (MappingProxyType) — dict() before they hit json.dumps
        space = [dict(t) for t in (p.get("tunables") or [])
                 if hasattr(t, "get") and t.get("target")]
        if not space:
            space = [dict(t, target=f"{pn.id}.{t['port']}")
                     for pn in plan.nodes
                     for t in (pn.tunables or [])
                     if hasattr(t, "get") and t.get("port")]
        # the model can only mutate what it can see — ship each tunable
        # its CURRENT value: this run's pin when a rerun applied one
        # (iteration 2 judges the molecule it actually tried), else the
        # runbook param. Without it the model invents values — the
        # observed failure was a placeholder string ("SMILES with
        # MW<100") pinned where a real SMILES belonged.
        fp = (entry or {}).get("full_plan") or plan
        pins = (entry or {}).get("pins") or {}
        for t in space:
            if "current" in t:
                continue
            nn, _, pp = str(t.get("target") or "").partition(".")
            tn = fp.node(nn) if nn else None
            if tn is None:
                continue
            pin = (pins.get(nn) or {}).get(pp)
            t["current"] = pin if pin is not None else tn.params.get(pp)
        spec["tunables"] = space
        if p.get("rerun_from"):
            spec["rerun_from"] = p.get("rerun_from")
        # models pattern-match "change X" onto a route pointing at the
        # node — say plainly that only rerun can write back upstream
        spec["rerun_semantics"] = (
            "action=rerun re-executes the 'from' node and everything "
            "downstream with overrides pinned — use it to CHANGE an "
            "upstream value and iterate. action=route only selects a "
            "downstream branch; it cannot modify anything upstream. "
            "Each override value must be a CONCRETE value of the "
            "tunable's kind — mutate the tunable's 'current' value; a "
            "SMILES override must be an actual parseable SMILES, "
            "never a description or placeholder.")
        crow = self.rt.campaign_run_for(run_id)
        if crow is not None:
            camp = self.rt.get_campaign(crow["campaign_id"]) or {}
            spec["campaign"] = {
                "id": crow["campaign_id"],
                "spent": camp.get("spent") or {},
                "limits": camp.get("budget") or {},
                "history": self._campaign_history(
                    crow["campaign_id"], camp, p, run_id),
                "history_note":
                    "every prior trial in this campaign — "
                    "{overrides tried, score, verdict}. Propose "
                    "something NEW: a duplicate configuration is "
                    "rejected as already_tried and ENDS the campaign.",
            }
        return json.dumps(spec, default=str)

    _CAMPAIGN_HISTORY_MAX = 24

    def _campaign_history(self, campaign_id: str, camp: dict,
                          p: dict, exclude_run: str) -> list[dict]:
        """The same {overrides → score} ledger _router_decide_search
        feeds its policy — here for the LLM prompt, newest last.
        Rows are capped so a long campaign can't bloat the prompt;
        the current run's own row is excluded (its verdict isn't
        recorded yet)."""
        objective = dict(camp.get("objective")
                         or p.get("objective") or {})
        metric = objective.get("metric")
        rows: list[dict] = []
        for r in self.rt.campaign_runs(campaign_id):
            rid = str(r["run_id"])
            if rid.startswith("pending_") or rid == exclude_run:
                continue
            ov = {c["target"]: c.get("to")
                  for c in ((r.get("delta") or {}).get("changes") or [])
                  if isinstance(c, dict) and c.get("target")}
            ms = (self.rt.run_metrics(rid, name=str(metric))
                  if metric else [])
            rows.append({"overrides": ov,
                         "score": ms[0]["value"] if ms else None,
                         "verdict": r.get("verdict"),
                         "run_id": rid})
        if len(rows) > self._CAMPAIGN_HISTORY_MAX:
            rows = rows[-self._CAMPAIGN_HISTORY_MAX:]
        return rows

    def _router_verdict(self, n: PlanNode, plan: ExecutionPlan,
                        entry: dict, verdict: Any,
                        routes: list[dict], mode: str) -> dict:
        """Normalize + validate the raw verdict →
        {verdict: {...}, chosen_port: <out-port id>}. Fails closed:
        anything the router can't be proven to mean is a node error."""
        if not isinstance(verdict, dict) or "_unparsed" in verdict:
            raise OrchestratorError(
                f"router {n.id!r}: decision is not a verdict dict: "
                f"{str(verdict)[:200]!r}", 400)
        v = dict(verdict)
        # free-form fields still get a shape — confidence is a
        # 0..1 number or absent; notes is a bounded string. Both land
        # verbatim in the durable decision record.
        conf = v.get("confidence")
        if conf is not None:
            if isinstance(conf, bool) or not isinstance(
                    conf, (int, float)) or not 0 <= conf <= 1:
                raise OrchestratorError(
                    f"router {n.id!r}: confidence must be a number "
                    f"0..1, got {conf!r}", 400)
            v["confidence"] = float(conf)
        if "notes" in v:
            v["notes"] = str(v.get("notes") or "")[:2000]
        action = str(v.get("action") or "route")
        if action not in self._ROUTER_ACTIONS:
            raise OrchestratorError(
                f"router {n.id!r}: unknown action {action!r} "
                f"(allowed: {list(self._ROUTER_ACTIONS)})", 400)
        if action == "route":
            port = self._router_route_port(
                n, str(v.get("route") or ""), routes)
            v["action"] = "route"
            v["route"] = port
            return {"verdict": v, "chosen_port": port}
        if action == "stop":
            return {"verdict": v, "chosen_port": "stop"}
        # rerun
        if mode != "optimize":
            raise OrchestratorError(
                f"router {n.id!r}: rerun requires mode='optimize' "
                "(a campaign must own the loop)", 400)
        rr = v.get("rerun")
        if not isinstance(rr, dict):
            raise OrchestratorError(
                f"router {n.id!r}: action 'rerun' needs a rerun "
                "{from, overrides, reason} object", 400)
        frm = str(rr.get("from") or "")
        fp = entry.get("full_plan") or plan
        if frm not in upstream_cone(fp, n.id) and frm != n.id:
            raise OrchestratorError(
                f"router {n.id!r}: rerun.from {frm!r} is not an "
                "ancestor of this router — a child run could never "
                "re-evaluate it", 400)
        overrides = rr.get("overrides") or {}
        if not isinstance(overrides, dict):
            raise OrchestratorError(
                f"router {n.id!r}: rerun.overrides must be a "
                "{name: value} object", 400)
        err = check_tunable_overrides(fp, frm, overrides)
        if err:
            raise OrchestratorError(
                f"router {n.id!r}: {err}", 400)
        v["rerun"] = {"from": frm,
                      "overrides": {str(k): vv
                                    for k, vv in overrides.items()},
                      "reason": str(rr.get("reason") or "")}
        return {"verdict": v, "chosen_port": "rerun"}

    def _router_route_port(self, n: PlanNode, route: str,
                           routes: list[dict]) -> str:
        """Route name or its port id → the declared out-port id.
        Fails closed when it doesn't resolve to a real port."""
        if not route:
            raise OrchestratorError(
                f"router {n.id!r}: action 'route' needs a route name",
                400)
        for r in routes:
            name = str(r["name"])
            if route == name or route == _route_port_id(name):
                pid = _route_port_id(name)
                if any(pt.id == pid for pt in n.out_ports):
                    return pid
                raise OrchestratorError(
                    f"router {n.id!r}: route {name!r} has no declared "
                    f"out-port {pid!r} on this node", 400)
        raise OrchestratorError(
            f"router {n.id!r}: {route!r} is not a declared route "
            f"({[str(r['name']) for r in routes]})", 400)

    def _router_commit(self, run_id: str, n: PlanNode, port: str,
                       value: Any, scope_path: str) -> None:
        if not any(pt.id == port for pt in n.out_ports):
            return
        art = self.artifacts.commit_inline(
            run_id, n.id, port, value, dtype="dict",
            scope_path=scope_path)
        self.events.append(run_id, "artifact", node_id=n.id,
                           scope_path=scope_path,
                           payload={"port": port, "path": art["path"],
                                    "bytes": art["bytes"],
                                    "dtype": "dict"})

    def _router_passthrough(self, run_id: str, n: PlanNode,
                            plan: ExecutionPlan, entry: dict,
                            port: str, scope_path: str) -> None:
        """The wired `input` value flows out the chosen route socket —
        same copy-not-move rule as the gate's passthrough."""
        if not any(pt.id == port for pt in n.out_ports):
            return
        art = self._edge_artifact(run_id, plan, n.id, "input",
                                  scope_path)
        if art is not None:
            src = Path(art["path"])
            dest = self.artifacts.path(run_id, n.id, port, scope_path)
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_suffix(".tmp")
            import shutil
            shutil.copy2(src, tmp)
            committed = self.artifacts.commit(
                run_id, n.id, port, tmp,
                dtype=str(art.get("dtype") or "any"),
                scope_path=scope_path)
        else:
            committed = self.artifacts.commit_inline(
                run_id, n.id, port, None, dtype="any",
                scope_path=scope_path)
        self.events.append(run_id, "artifact", node_id=n.id,
                           scope_path=scope_path,
                           payload={"port": port,
                                    "path": committed["path"],
                                    "bytes": committed["bytes"],
                                    "dtype": committed["dtype"]})

    # ------------------------------------------------------------------
    # sys:blueprint:notebook — the recorder
    # ------------------------------------------------------------------

    async def _exec_notebook(self, run_id: str, n: PlanNode,
                             plan: ExecutionPlan, entry: dict,
                             scope_path: str,
                             injected: dict | None = None) -> str:
        p = n.params
        raw = str(p.get("path") or "").strip()
        if not raw:
            raise RuntimeError("notebook: path is required")
        fp = self._confined(entry, raw)
        if fp.suffix.lower() not in (".nbk", ".nbook"):
            raise RuntimeError(
                f"notebook: path must end in .nbk or .nbook, "
                f"got {raw!r}")

        stamp = str(p.get("stamp") or "none")
        resolved = fp
        if stamp != "none":
            ts = self._run_stamp(run_id)
            resolved = (fp.parent / f"{ts}_{fp.name}"
                        if stamp == "prefix"
                        else fp.parent / f"{fp.stem}_{ts}{fp.suffix}")
        mode = str(p.get("mode") or "append")

        # gather captures — the wired `in` edge's source plus tagged
        # nodes, all read at THIS node's scope
        captures: list[tuple[str, str]] = []   # (label, node_id)
        wired = self._edge_sources(n, plan, "in")
        for c in (p.get("captures") or []):
            if isinstance(c, dict) and c.get("node"):
                captures.append(
                    (str(c.get("label") or ""), str(c["node"])))
            elif c:
                captures.append(("", str(c)))
        for src in wired:
            if not any(node == src for _, node in captures):
                captures.append(("in", src))

        title = str(p.get("title") or n.title or "Run log")
        ws_root = entry.get("ws_root")
        ws_root_p = Path(ws_root).resolve() if ws_root else None
        assets_dir = resolved.parent / f"{resolved.stem}_assets"

        ai_on = bool(p.get("ai_parse"))
        ai_mode = str(p.get("ai_mode") or "append").lower()
        if ai_mode not in ("append", "overwrite"):
            ai_mode = "append"
        # overwrite: the agent authors the section — the recorder
        # lands only the heading, fires the routine with the captured
        # data, and writes the raw capture itself only if the
        # dispatch can't happen (no agent, disabled, no backend)
        ai_overwrite = ai_on and ai_mode == "overwrite"

        node_status = self._node_status_map(run_id, scope_path)

        def capture_blocks() -> list[dict]:
            out: list[dict] = []
            for label, node_id in captures:
                arts = self.artifacts.for_node(
                    run_id, node_id, scope_path)
                st = node_status.get(node_id, "")
                if not arts and st in ("failed", "cancelled",
                                       "skipped"):
                    out.append(_nbk.heading(label or node_id, 3))
                    out.append(_nbk.para(
                        f"_source node {node_id} {st}_"))
                    continue
                out.extend(_nbk.blocks_for_capture(
                    label, node_id, scope_path, arts,
                    max_block_bytes=self.flags
                    .max_notebook_block_bytes,
                    assets_dir=assets_dir, ws_root=ws_root_p))
            return out

        blocks: list[dict] = [
            _nbk.heading(f"{title} — {self._run_stamp(run_id)}", 2)]
        if not ai_overwrite:
            blocks.extend(capture_blocks())

        key = str(resolved)
        first_write = key not in entry.setdefault("nbk_init", set())
        fresh = first_write and (mode == "replace" or stamp != "none")
        written = await asyncio.to_thread(
            _nbk.write_blocks, resolved, blocks,
            title=title, fresh=fresh)
        entry["nbk_init"].add(str(resolved))

        # optional AI pass. append: the raw capture already stands,
        # the routine adds analysis — every failure is a log line,
        # never a node error. overwrite: the routine authors the
        # (empty) section; a dispatch failure falls back to the raw
        # capture so the run still logs everything.
        fired = False
        if ai_on:
            fired = await self._fire_notebook_agent(
                run_id, n, title, captures, node_status, ws_root_p,
                written, scope_path, assets_dir)
        if ai_overwrite and not fired:
            raw = capture_blocks()
            if raw:
                self._gate_log(
                    run_id, n, scope_path,
                    "[orchestrator] notebook: ai parse unavailable — "
                    "wrote the raw capture instead")
                written = await asyncio.to_thread(
                    _nbk.write_blocks, written, raw,
                    title=title, fresh=False)

        if written != resolved:
            self.events.append(
                run_id, "log", node_id=n.id, scope_path=scope_path,
                payload={"stream": "stderr",
                         "text": f"[orchestrator] notebook target "
                                 f"changed externally — wrote "
                                 f"{written.name} instead"})

        # the resolved path out — workspace-relative when confined
        try:
            rel = str(written.relative_to(ws_root_p)) if ws_root_p \
                else str(written)
        except ValueError:
            rel = written.name
        art = self.artifacts.commit_inline(
            run_id, n.id, "path", rel, dtype="string",
            scope_path=scope_path)
        self.events.append(run_id, "artifact", node_id=n.id,
                           scope_path=scope_path,
                           payload={"port": "path",
                                    "path": art["path"],
                                    "bytes": art["bytes"],
                                    "dtype": "string"})
        return "completed"

    async def _fire_notebook_agent(
            self, run_id: str, n: PlanNode, title: str,
            captures: list[tuple[str, str]],
            node_status: dict[str, str], ws_root_p: Path | None,
            written: Path, scope_path: str,
            assets_dir: Path | None = None) -> bool:
        """ai_parse — fire the picked routine (fire_agent, injected
        like decide_fn) with a pointer to the section plus the
        captured data. Returns True when the routine was actually
        claimed — overwrite callers use it to decide whether the
        raw-capture fallback is needed. Every failure is a log
        line, never a node error."""
        def log(text: str) -> None:
            # stdout.log — the line lands in the node card's Output
            # panel AND the run's event stream (same as gate lines)
            self._gate_log(run_id, n, scope_path,
                           f"[orchestrator] {text}")

        agent_ref = str(n.params.get("ai_agent") or "").strip()
        fire = getattr(self, "fire_agent", None)
        if not agent_ref:
            log("notebook: ai_parse is on but no agent is selected")
            return False
        if not callable(fire):
            log("notebook: ai_parse needs the agent backend — "
                "none wired in this context")
            return False
        ai_mode = str(n.params.get("ai_mode") or "append").lower()
        if ai_mode not in ("append", "overwrite"):
            ai_mode = "append"
        # capture material rides the trigger — the JSON itself,
        # inline, so the agent writes from the payload instead of
        # burning tool calls re-reading the journal. Anything bigger
        # (and every image, which never inlines) is exported into
        # the notebook's assets dir inside the workspace for a
        # file_op read — the artifact store lives outside it
        budget = 49152

        def export(src: Path, ext_hint: str = "") -> str | None:
            # content-addressed name — dedupes repeat captures and
            # can't collide across nodes. ext_hint matters: commit()
            # strips the original extension (dest is .../<port>), so
            # meta.format/mime is the only record that a blob was a
            # .pkl or a .png
            if assets_dir is None or not src.is_file():
                return None
            try:
                blob = src.read_bytes()
                if len(blob) > 8 * 1024 * 1024:
                    return None
                assets_dir.mkdir(parents=True, exist_ok=True)
                dest = assets_dir / (
                    f"{hashlib.sha256(blob).hexdigest()[:16]}"
                    f"{src.suffix.lower() or ext_hint}")
                if not dest.exists():
                    dest.write_bytes(blob)
                rel = dest.relative_to(ws_root_p) \
                    if ws_root_p else dest
                return str(rel)
            except (OSError, ValueError):
                return None

        def ext_for(fmt: str, mime: str) -> str:
            if fmt == "pickle":
                return ".pkl"
            if fmt == "json":
                return ".json"
            if mime:
                return mimetypes.guess_extension(mime) or ""
            return ""

        cap_entries: list[dict[str, Any]] = []
        for label, node_id in captures:
            arts: list[dict[str, Any]] = []
            for a in self.artifacts.for_node(
                    run_id, node_id, scope_path)[:8]:
                src = Path(str(a.get("path") or ""))
                size = int(a.get("bytes") or 0)
                try:
                    meta = json.loads(a.get("meta") or "{}")
                except (TypeError, ValueError):
                    meta = {}
                fmt = str(meta.get("format") or "")
                mime = str(meta.get("mime") or "")
                is_img = mime.startswith("image/") or \
                    src.suffix.lower() in _nbk._IMG_EXTS
                prev = None
                if not is_img and 0 < size <= 16384 and size <= budget:
                    try:
                        # strict — a binary artifact mustn't inline
                        # as mojibake; it exports to a file instead
                        prev = src.read_text(
                            encoding="utf-8")[:16384]
                        budget -= len(prev or "")
                    except Exception:
                        prev = None
                # a shape+head digest for whatever didn't inline —
                # the model learns what the value IS (pickle-aware,
                # decoded here, not via a terminal probe) while the
                # full value only travels as a file it can ingest
                digest = None
                if prev is None and not is_img \
                        and 0 < size <= 8 * 1024 * 1024:
                    body = None
                    if fmt != "pickle":
                        try:
                            body = json.loads(
                                src.read_text(encoding="utf-8"))
                        except Exception:
                            body = _nbk._decode_pickle(src)
                    else:
                        body = _nbk._decode_pickle(src)
                    if body is not None and body is not _nbk._UNDEF:
                        digest = _artifact_digest(body)
                    elif isinstance(meta.get("preview"), dict):
                        # the executor's own head sample (frames) —
                        # free when the blob itself won't decode
                        digest = json.dumps(
                            meta["preview"], default=str)[:2000]
                arts.append({"port": a.get("port_id"),
                             "dtype": a.get("dtype"),
                             "bytes": size, "preview": prev,
                             "digest": digest,
                             "file": export(src, ext_for(fmt, mime))
                             if (is_img or prev is None) else None})
            cap_entries.append(
                {"label": label or node_id, "node": node_id,
                 "status": node_status.get(node_id) or "completed",
                 "artifacts": arts})
        hint = (
            "a runbook Notebook node captured node outputs into "
            "'section' of the notebook at 'path' in workspace 'ws'. "
            "The captured data IS this trigger: captures[].artifacts "
            "preview fields carry each output's JSON inline (a null "
            "preview has 'digest' — the value's shape+head — and "
            "'file' — its full export). Do NOT read the notebook or "
            "the exports to understand the data. Analyze it and "
            "append a '## AI analysis' report (notebook_op "
            "action=append payload.markdown): what the outputs mean, "
            "headline values, anomalies, a next step. Leave the raw "
            "captured blocks untouched."
            if ai_mode == "append" else
            "a runbook Notebook node created 'section' in the "
            "notebook at 'path' in workspace 'ws' — OVERWRITE mode: "
            "the section holds ONLY its heading; author the whole "
            "section yourself from the data. The captured data IS "
            "this trigger — captures[].artifacts preview fields "
            "carry each output's JSON inline; where preview is "
            "null, 'digest' is the value's shape+head and 'file' is "
            "its workspace-relative export. NEVER file_op-read or "
            "terminal-probe an export to understand it — inject the "
            "full value with notebook_op {action: 'ingest', ws, "
            "path, payload: {file, label}} — it converts the export "
            "into notebook blocks server-side (a null digest+file "
            "means unreadable — say so). Then write the prose that "
            "frames it — headings, what the values mean, headline "
            "numbers — via notebook_op action=append "
            "payload.markdown (append lands at the end of the "
            "file, right after the heading; if other content "
            "follows, read with section='section' for just your "
            "slice and insert_after it). Keep EVERY data point — "
            "ingest the big ones whole, and the finished section "
            "should read like a hand-written report, not pasted "
            "JSON. Note sources whose status isn't 'completed'.")
        payload = {
            "kind": "notebook_ai_parse",
            "ai_mode": ai_mode,
            "title": title,
            # matches the heading the recorder just wrote — the agent
            # locates this run's section by it
            "section": f"{title} — {self._run_stamp(run_id)}",
            "run_id": run_id,
            "node_id": n.id,
            # loop iterations share run_id+node_id — scope_path is the
            # only thing making this execution unique, so the dedup key
            # must see it or iterations 2+ silently never fire
            "scope": scope_path,
            "ws_root": str(ws_root_p) if ws_root_p else "",
            # absolute here — fire_agent rewrites it ws-relative and
            # fills 'ws' with the canonical folder id
            "path": str(written),
            "captures": cap_entries,
            "hint": hint,
        }
        try:
            res = await asyncio.to_thread(fire, agent_ref, payload)
        except Exception as e:
            log(f"notebook: ai parse agent {agent_ref!r} failed to "
                f"fire — {type(e).__name__}: {e}")
            return False
        if not isinstance(res, dict) or not res.get("ok"):
            log(f"notebook: ai parse skipped — "
                f"{(res or {}).get('reason') or 'agent unavailable'}")
            return False
        log(f"notebook: ai parse fired agent "
            f"{res.get('agent') or agent_ref!r} "
            f"(run {res.get('run')})")
        feed = getattr(self, "agent_feed", None)
        if not callable(feed):
            # no progress reader wired (tests, bare contexts) —
            # fire-and-forget, same as before
            return True
        # the node stays running until the agent settles — its
        # replies stream into this log as they land, and overwrite's
        # caller treats a failed run as a dispatch failure (raw
        # capture fallback)
        seen = 0
        deadline = time.monotonic() + _AI_PARSE_WAIT_S
        while True:
            st = await asyncio.to_thread(feed, str(res.get("run")),
                                         seen)
            if st:
                for text in st.get("replies") or []:
                    text = str(text).strip()
                    if text:
                        log(f"ai: {text[:900]}")
                seen = max(seen, int(st.get("reply_count") or 0))
                status = str(st.get("status") or "")
                if status and status not in (
                        "queued", "running", "awaiting_approval"):
                    if status == "completed":
                        log("notebook: ai parse done — "
                            f"{res.get('agent') or agent_ref!r}")
                        return True
                    log(f"notebook: ai parse run {status}"
                        + (f" — {st['error']}"
                           if st.get("error") else ""))
                    return False
            if time.monotonic() > deadline:
                log("notebook: ai parse still running — completing "
                    "without it; the result lands in the agent's "
                    "chat when it finishes")
                return False
            await asyncio.sleep(1.5)

    def _run_stamp(self, run_id: str) -> str:
        """Run-start timestamp — stable for the whole run, so every
        writer agrees on stamped filenames (determinism rule)."""
        try:
            run = self.rt.get_run(run_id) or {}
            raw = run.get("started_at") or run.get("created_at") or ""
            dt = datetime.strptime(raw[:19], "%Y-%m-%d %H:%M:%S")
            return dt.strftime("%Y%m%d_%H%M%S")
        except Exception:
            return time.strftime("%Y%m%d_%H%M%S", time.gmtime())

    def _node_status_map(self, run_id: str,
                         scope_path: str) -> dict[str, str]:
        try:
            rows = self.rt.store.read(
                "SELECT node_id, status FROM node_runs WHERE run_id=?",
                (run_id,))
        except Exception:
            return {}
        return {r["node_id"]: r["status"] for r in rows}
