# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""OrchestratorService — the routes-facing facade. One instance per
user worker; wires RuntimeStore + ArtifactStore + EventLog + bus +
Orchestrator into the object the API layer calls.

Route sketch (lands next phase):
    POST   /api/orch/cast            → cast_file(path)
    POST   /api/orch/cast_node       → cast_node(path, node_id)
    POST   /api/orch/runs/{id}/stop  → stop(id)
    GET    /api/orch/runs/{id}       → status(id) — aggregate
    GET    /api/orch/runs/{id}/events?after_seq → events tail
    GET    /api/orch/runs/{id}/nodes/{n}/logs?offset&limit → lazy logs
    POST   /api/orch/runs/{id}/nodes/{n}/log_mode {live: bool}
"""

from __future__ import annotations

import json
import os
import re
import threading
from pathlib import Path
from typing import Any

from .flags import OrchestratorFlags
from .compiler import Compiler
from .plan import ExecutionPlan
from .runbook import parse_runbook
from .runtime.artifacts import ArtifactStore, _safe_seg
from .runtime.events import EventLog
from .runtime.logs import tail_file
from .runtime.store import RuntimeStore
from .supervisor import Orchestrator, _under
from .models import OrchestratorError
from ..core.desktop import desktop_mode


_RUN_ID_RE = re.compile(r"[A-Za-z0-9_-]+")

# view:* outputs are rendered from `value` — they carry annotations
# (ProLIF contact maps, viewconf overlays) sized well past the scalar
# cap; they're still bounded JSON, so they get their own ceiling.
VIEW_SPEC_INLINE_BYTES = 4 * 1024 * 1024


def _compile_err(plan: ExecutionPlan) -> OrchestratorError:
    """HTTP-facing compile failure — code + message so the canvas can
    distinguish e.g. type_mismatch from a generic 400."""
    return OrchestratorError("compile failed: " + "; ".join(
        f"{e['code']}: {e['message']}" if e.get("code") else e["message"]
        for e in plan.errors))


class OrchestratorService:
    def __init__(
        self,
        store,
        data_dir: Path,
        *,
        bus=None,
        owner: str | None = None,
        flags: OrchestratorFlags | None = None,
        resolve_blueprint=None,
        decide_fn=None,
        fire_agent=None,
        agent_feed=None,
        runas: str | None = None,
        runas_required: bool = False,
    ) -> None:
        self.flags = flags or OrchestratorFlags()
        self.store = store
        # owner tags every event this service emits — the /ws pump drops
        # owner-tagged events for other users, so runs/logs can't leak
        # across sessions (services are per-user but share one bus)
        self.owner = owner
        self.rt = RuntimeStore(store)
        self.artifacts = ArtifactStore(
            store, Path(self.flags.artifact_dir or data_dir / "artifacts"),
            dedup=self.flags.dedup)
        self.rt.events.on_append = self._fanout
        self.bus = bus
        from .nodepacks import CustomNodeStore
        self._custom_nodes = CustomNodeStore(store)
        self._resolve_blueprint = resolve_blueprint
        self.compiler = Compiler(
            self.flags,
            resolve_blueprint=resolve_blueprint,
            resolve_custom=self._custom_nodes.get,
        )
        self.orch = Orchestrator(
            self.rt, self.artifacts, self.flags, bus=bus, owner=owner,
            runas=runas, runas_required=runas_required)
        # optional model-decision client for sys:agent:router
        # (strategy 'llm') — inject decide_fn(request)->dict post-init
        self.orch.decide_fn = decide_fn
        # optional agent dispatcher for the notebook's ai_parse —
        # the routine scheduler lives in app/agent, wired like above
        self.orch.fire_agent = fire_agent
        # companion progress reader — the node waits on the routine
        # run and mirrors the agent's replies into its output log
        self.orch.agent_feed = agent_feed
        # blueprint execution compiles body runbooks at dispatch —
        # same compiler instance, ws-confined resolver per call
        self.orch.compiler = self.compiler
        self.orch.body_compiler = self._body_text
        # the campaign controller — consumes router `rerun` verdicts;
        # the only component allowed to spawn child runs
        from .campaign import CampaignController
        self.campaigns = CampaignController(self.rt, self.orch,
                                            data_dir)
        self.orch.on_cast = self.campaigns.on_cast
        # sqlite durability dial — 'normal' keeps WAL consistent
        # without an fsync per commit (the scheduler's hot path);
        # 'full' is the paranoid default deployments can restore
        if self.flags.sqlite_synchronous != "full":
            self.store.set_synchronous(self.flags.sqlite_synchronous)
        # restart recovery — anything the dead process left 'live'
        # settles as interrupted; its pending gates cancel with it
        self.rt.recover_interrupted()
        self.orch.start()
        # unprocessed terminal campaign runs from before a crash get a
        # second chance — processing is idempotent (dedup + child rows)
        self.campaigns.recover()
        if self.flags.prune_on_boot:
            try:
                self.prune()
            except Exception:
                # retention is hygiene, never a boot blocker
                pass

    def prune(self, *, retention_days: int | None = None,
              limit: int | None = None) -> int:
        """Enforce retention_days + run_history_limit. Oldest-first,
        terminal runs only, and never a run something else still leans
        on: campaign members and ancestors whose artifacts a later run
        resumed from (node_inputs.src_run_id) stay. Returns the number
        of runs dropped."""
        days = self.flags.retention_days if retention_days is None \
            else retention_days
        cap = self.flags.run_history_limit if limit is None else limit
        rows = self.store.read(
            """SELECT id, created_at FROM runs
               WHERE status IN ('completed','failed','cancelled',
                                'interrupted')
                 AND id NOT IN (SELECT run_id FROM campaign_runs)
                 AND id NOT IN (SELECT src_run_id FROM node_inputs
                                WHERE src_run_id IS NOT NULL
                                  AND src_run_id != run_id)
               ORDER BY created_at DESC, rowid DESC""")
        doomed: set[str] = set()
        if cap > 0:
            doomed.update(r["id"] for r in rows[cap:])
        if days > 0:
            from datetime import datetime, timedelta, timezone
            cutoff = (datetime.now(timezone.utc)
                      - timedelta(days=days)).strftime("%Y-%m-%d %H:%M:%S")
            doomed.update(r["id"] for r in rows
                          if str(r["created_at"] or "") < cutoff)
        n = 0
        for rid in doomed:
            try:
                self.delete_run(rid)
                n += 1
            except Exception:
                continue                    # one bad row ≠ stop pruning
        return n

    def _body_text(self, ws_root: str | None,
                   rel_path: str) -> tuple[str, str]:
        """ws-confined runbook load for loop/blueprint bodies — the
        same containment rule file builtins use. Returns (text, abs)."""
        if len(rel_path) > 4096 or "\x00" in rel_path:
            raise OrchestratorError("invalid runbook path", 400)
        p = Path(rel_path).expanduser()
        if ws_root:
            root = Path(ws_root).resolve()
            p = p if p.is_absolute() else root / p
            p = p.resolve()
            if p != root and root not in p.parents:
                raise OrchestratorError(
                    f"runbook path escapes the workspace: "
                    f"{rel_path!r}", 403)
        if not p.exists():
            raise OrchestratorError(
                f"runbook not found: {rel_path!r}", 404)
        if p.stat().st_size > self.flags.max_runbook_bytes:
            raise OrchestratorError(
                f"runbook exceeds max_runbook_bytes="
                f"{self.flags.max_runbook_bytes}", 400)
        return p.read_text(encoding="utf-8"), str(p)

    # -- blueprint family -----------------------------------------------------

    def inspect_runbook(self, ws_root: str | None,
                        rel_path: str) -> dict[str, Any]:
        """The Blueprint node's Inspect button — parse + compile the
        runbook, return its interface (unwired required inputs + all
        declared out-ports) and a content hash for staleness."""
        text, abs_path = self._body_text(ws_root, rel_path)
        import hashlib
        sha = hashlib.sha256(text.encode()).hexdigest()[:16]
        plan = self.compiler.compile(text, source_path=abs_path,
                                     caller_path=abs_path,
                                     body_mode=True)
        # a body that fails to resolve still declares its ports —
        # the interface is inspectable even when nodes don't
        # compile (uninstalled custom defs, stale refs): the
        # serialized node in/out lists carry the contract. Report
        # the errors alongside the interface rather than refusing,
        # so the caller can warn without hiding every slot
        errors = ([str(e.get("message", "?")) for e in plan.errors]
                  if not plan.ok else [])
        fed = {to for _, to in plan.edges}
        titles = {n.id: n.title for n in plan.nodes}
        # plug marks from the body's inner nodes (ui.plugs_in/out) —
        # the blueprint card filters its interface to plugged handles
        # plus anything already wired/mapped
        plugs_in: set[str] = set()
        plugs_out: set[str] = set()
        try:
            from .runbook import parse_runbook
            _pd = parse_runbook(text, path=abs_path)
            for _bn in (_pd.nodes or []):
                _ui = (_bn.raw or {}).get("ui") or {}
                for _pid in (_ui.get("plugs_in") or []):
                    plugs_in.add(f"{_bn.id}.{_pid}")
                for _pid in (_ui.get("plugs_out") or []):
                    plugs_out.add(f"{_bn.id}.{_pid}")
        except (ValueError, AttributeError):
            pass
        dtypes_in = {f"{n.id}.{p.id}": p.dtype
                     for n in plan.nodes for p in n.in_ports}

        # a .blueprint's declared interface IS the contract — in/out
        # entries carry maps_to → inner 'node.port'
        from .runbook import parse_runbook
        try:
            iface_doc = parse_runbook(text, path=abs_path).interface
        except ValueError:
            iface_doc = None
        inputs: list[dict[str, Any]] = []
        if iface_doc and iface_doc.inputs:
            for spec in iface_doc.inputs:
                tgt = str(spec.get("maps_to") or "")
                tn, _, tp = tgt.partition(".")
                if not tp:
                    continue
                inputs.append({
                    "slot": tgt, "node": tn,
                    "title": titles.get(tn, tn), "port": tp,
                    "dtype": str(spec.get("dtype")
                                 or dtypes_in.get(tgt) or "any"),
                    "required": True,
                    "name": str(spec.get("id") or tgt),
                    "plugged": tgt in plugs_in,
                })
        else:
            # derived: EVERY unwired in-port is a feedable socket —
            # optional ports count too (Structure's file_path is
            # optional because the param field is the fallback)
            for node in plan.nodes:
                for port in node.in_ports:
                    slot = f"{node.id}.{port.id}"
                    # plugged overrides wiring — a marked inner input is
                    # override-capable even when the body already feeds it
                    if slot not in fed or slot in plugs_in:
                        inputs.append({
                            "slot": slot,
                            "node": node.id, "title": node.title,
                            "port": port.id, "dtype": port.dtype,
                            "required": port.required,
                            "plugged": slot in plugs_in,
                            "wired": slot in fed,
                        })
                # a literal carrier's `value` lives in params, not an
                # in-port — but it IS a feedable slot: list it like the
                # unwired ports so an outer wire / input_map / campaign
                # bind can override the constant. `literal` marks it so
                # the UI can tell it apart from real sockets.
                if node.ref.startswith(("sys:data:", "sys:chem:")):
                    slot = f"{node.id}.value"
                    inputs.append({
                        "slot": slot,
                        "node": node.id, "title": node.title,
                        "port": "value",
                        "dtype": node.ref.rsplit(":", 1)[-1],
                        "required": False,
                        "plugged": slot in plugs_in,
                        "literal": True,
                    })
        outs = [
            {"node": node.id, "title": node.title, "port": port.id,
             "dtype": port.dtype,
             "plugged": f"{node.id}.{port.id}" in plugs_out}
            for node in plan.nodes for port in node.out_ports
        ]
        return {"inputs": inputs, "outs": outs, "hash": sha,
                "path": abs_path, "errors": errors}

    def resolve_gate(self, run_id: str, node_id: str, gate_id: str,
                     *, decision: str, by: str,
                     comment: str = "") -> dict[str, Any]:
        return self.orch.resolve_gate(
            run_id, node_id, gate_id, decision=decision, by=by,
            comment=comment)

    def gate_get(self, gate_id: str) -> dict[str, Any] | None:
        return self.rt.gate_get(gate_id)

    def pending_gates(self) -> list[dict[str, Any]]:
        return self.rt.pending_gates()

    def scoped_runs(self, run_id: str, **kw) -> dict[str, Any]:
        return self.rt.node_runs_scoped(run_id, **kw)

    # -- compile --------------------------------------------------------------

    def compile_file(self, runbook_path: str) -> ExecutionPlan:
        text = Path(runbook_path).read_text()
        return self.compiler.compile(
            text, source_path=runbook_path, caller_path=runbook_path)

    def compile_doc(self, doc: dict[str, Any], path: str = "",
                    resolve_runbook=None) -> ExecutionPlan:
        return self.compiler.compile(
            doc, source_path=path, caller_path=path,
            resolve_runbook=resolve_runbook)

    def _rr(self, ws_root: str | None):
        """Per-cast runbook resolver for the body-hash fold — ws_root
        is the confinement boundary for THIS cast."""
        if not ws_root:
            return None
        return lambda rel: self._body_text(ws_root, rel)

    # -- cast -------------------------------------------------------------------

    def _compiler_for(self, node_timeout_s: float | None) -> Compiler:
        """A compiler with the service flags when no per-cast timeout was
        asked for; otherwise a one-off with the flag swapped in so the
        compiled policy (and its flags_snapshot) carries the bound."""
        if node_timeout_s is None:
            return self.compiler
        import dataclasses
        return Compiler(
            dataclasses.replace(self.flags,
                                node_timeout_s=float(node_timeout_s)),
            resolve_blueprint=self._resolve_blueprint,
            resolve_custom=self._custom_nodes.get,
        )

    def cast_file(self, runbook_path: str, *, trigger_kind: str = "manual",
                  pins: dict[str, Any] | None = None,
                  ws_root: str | None = None,
                  node_timeout_s: float | None = None,
                  origin: dict[str, Any] | None = None) -> dict[str, Any]:
        """The canvas Run button."""
        plan = self._compiler_for(node_timeout_s).compile(
            Path(runbook_path).read_text(), source_path=runbook_path,
            caller_path=runbook_path,
            resolve_runbook=self._rr(ws_root))
        if not plan.ok:
            raise _compile_err(plan)
        return self.orch.cast(plan, runbook_path, trigger_kind=trigger_kind,
                              pins=pins, ws_root=ws_root, origin=origin)

    def cast_doc(self, doc: dict[str, Any], path: str,
                 **kw) -> dict[str, Any]:
        plan = self.compile_doc(
            doc, path, resolve_runbook=self._rr(kw.get("ws_root")))
        if not plan.ok:
            raise _compile_err(plan)
        return self.orch.cast(plan, path, **kw)

    def cast_node(self, runbook_path: str, node_id: str,
                  pins: dict[str, Any] | None = None,
                  resume_from: str | list[str] | None = None,
                  ws_root: str | None = None,
                  trigger_kind: str = "manual",
                  node_timeout_s: float | None = None) -> dict[str, Any]:
        """The per-node ▶ button — one-node plan, inputs resolved from
        pins or a same-plan prior run's artifacts."""
        plan = self._compiler_for(node_timeout_s).compile(
            Path(runbook_path).read_text(), source_path=runbook_path,
            caller_path=runbook_path,
            resolve_runbook=self._rr(ws_root))
        if not plan.ok:
            raise _compile_err(plan)
        return self.orch.cast_node(plan, node_id, runbook_path, pins=pins,
                                   resume_from=resume_from,
                                   ws_root=ws_root, trigger_kind=trigger_kind)

    def cast_node_doc(self, doc: dict[str, Any], node_id: str, path: str,
                      pins: dict[str, Any] | None = None,
                      resume_from: str | list[str] | None = None,
                      ws_root: str | None = None,
                      trigger_kind: str = "manual") -> dict[str, Any]:
        """Same as cast_node but the runbook arrives as an already-parsed
        document — the canvas runs its live buffer, unsaved edits included."""
        plan = self.compile_doc(doc, path,
                                resolve_runbook=self._rr(ws_root))
        if not plan.ok:
            raise _compile_err(plan)
        return self.orch.cast_node(plan, node_id, path, pins=pins,
                                   resume_from=resume_from,
                                   ws_root=ws_root, trigger_kind=trigger_kind)

    def cast_from(self, runbook_path: str, node_id: str,
                  pins: dict[str, Any] | None = None,
                  resume_from: str | list[str] | None = None,
                  ws_root: str | None = None,
                  trigger_kind: str = "manual") -> dict[str, Any]:
        """Re-run `node_id` and everything downstream — the child-run
        mechanism the campaign controller drives `rerun` verdicts
        with. `pins` carries the overrides; `resume_from` the ancestor
        chain that feeds the cone boundary."""
        plan = self.compiler.compile(
            Path(runbook_path).read_text(), source_path=runbook_path,
            caller_path=runbook_path,
            resolve_runbook=self._rr(ws_root))
        if not plan.ok:
            raise _compile_err(plan)
        return self.orch.cast_from(plan, node_id, runbook_path, pins=pins,
                                   resume_from=resume_from, ws_root=ws_root,
                                   trigger_kind=trigger_kind)

    def cast_from_doc(self, doc: dict[str, Any], node_id: str, path: str,
                      pins: dict[str, Any] | None = None,
                      resume_from: str | list[str] | None = None,
                      ws_root: str | None = None,
                      trigger_kind: str = "manual") -> dict[str, Any]:
        plan = self.compile_doc(doc, path,
                                resolve_runbook=self._rr(ws_root))
        if not plan.ok:
            raise _compile_err(plan)
        return self.orch.cast_from(plan, node_id, path, pins=pins,
                                   resume_from=resume_from, ws_root=ws_root,
                                   trigger_kind=trigger_kind)

    # -- control / reads ---------------------------------------------------------

    def stop(self, run_id: str) -> dict[str, Any]:
        return self.orch.stop(run_id)

    def delete_run(self, run_id: str) -> dict[str, Any]:
        """Hard reset at the source: every DB row (run, node_runs,
        events, artifacts) plus the whole on-disk run dir — __work__
        logs, stage dirs, committed outputs — under
        <artifact_root>/<run_id>. Refuses a live run: its dispatchers
        would keep writing into deleted rows (stop it first). A
        non-live zombie (status 'running' but nothing in flight) may
        still be deleted — nothing will ever write it again."""
        if not _RUN_ID_RE.fullmatch(run_id):
            raise OrchestratorError(f"bad run id {run_id!r}", 400)
        run = self.rt.get_run(run_id)
        if not run:
            raise OrchestratorError(f"no run {run_id}", 404)
        if self.orch.is_live(run_id):
            raise OrchestratorError(
                "run is still in flight — stop it before deleting", 409)
        self.rt.delete_run(run_id)
        run_dir = self.artifacts.root / run_id
        if run_dir.is_dir():
            import shutil
            shutil.rmtree(run_dir, ignore_errors=True)
        if self.bus:
            # open canvases bury the id + clear statuses — an agent-side
            # runbook_op reset reaches tabs the UI Reset button would
            # have cleared locally
            self.bus.publish("run.deleted", {
                "run_id": run_id,
                "runbook_path": run.get("runbook_path"),
            }, owner=self.owner)
        return {"ok": True, "id": run_id}

    def rename_campaign(self, campaign_id: str,
                        name: str | None) -> dict[str, Any]:
        """User-facing label — empty clears back to the id."""
        if not self.rt.get_campaign(campaign_id):
            raise OrchestratorError("campaign not found", 404)
        name = (name or "").strip()[:120] or None
        self.rt.campaign_set_name(campaign_id, name)
        return {"ok": True, "id": campaign_id, "name": name}

    def delete_campaign(self, campaign_id: str) -> dict[str, Any]:
        """A campaign IS its runs — delete the tree: every run it owns
        (rows + on-disk dirs), its metrics, then the campaign. Refuses
        while any run is live."""
        if not self.rt.get_campaign(campaign_id):
            raise OrchestratorError("campaign not found", 404)
        ids = [str(r["run_id"]) for r in self.rt.campaign_runs(campaign_id)
               if not str(r["run_id"]).startswith("pending_")]
        live = [i for i in ids if self.orch.is_live(i)]
        if live:
            raise OrchestratorError(
                f"{len(live)} run(s) still in flight — stop them "
                "before deleting the campaign", 409)
        removed = 0
        for rid in ids:
            try:
                self.delete_run(rid)
                removed += 1
            except OrchestratorError as e:
                if e.status_code != 404:      # already pruned is fine
                    raise
        self.rt.delete_campaign(campaign_id)
        return {"ok": True, "id": campaign_id, "runs_deleted": removed}

    def delete_runs_for_path(self, runbook_path: str) -> dict[str, Any]:
        """The canvas Reset button's backend half: EVERY run this
        runbook has produced — not just the one the tab happens to
        show. Anything less leaves older runs in list_runs, which the
        canvas would happily re-adopt the next time a console opens.
        Refuses wholesale while any of them is live."""
        runs = self.rt.list_runs(runbook_path, limit=10_000)
        live = [r["id"] for r in runs if self.orch.is_live(r["id"])]
        if live:
            raise OrchestratorError(
                f"{len(live)} run(s) still in flight — stop them "
                "before resetting", 409)
        for r in runs:
            self.delete_run(r["id"])
        return {"ok": True, "deleted": len(runs)}

    def status(self, run_id: str) -> dict[str, Any]:
        try:
            return self.rt.run_aggregate(run_id)
        except KeyError:
            raise OrchestratorError("run not found", 404)

    def events(self, run_id: str, after_seq: int = 0, limit: int = 5000):
        return list(self.rt.events.replay(run_id, after_seq=after_seq, limit=limit))

    def snapshot(self, run_id: str) -> dict[str, Any]:
        return self.rt.events.snapshot(run_id)

    def runs_for(self, runbook_path: str) -> list[dict[str, Any]]:
        return self.rt.list_runs(runbook_path)

    def runs_all(self, limit: int = 100) -> list[dict[str, Any]]:
        """Every run across runbooks, newest first — the Experiments
        panel's provenance feed."""
        return self.rt.list_runs(None, limit=limit)

    # -- campaigns (the experiment tree, EXPERIMENT_TREE §6/§8) -------------

    def list_campaigns(self) -> list[dict[str, Any]]:
        """Every campaign newest-first, with run count + best metric —
        the Experiments panel's list."""
        out = []
        for r in self.rt.store.read(
                "SELECT id FROM campaigns ORDER BY created_at DESC"):
            c = self.rt.get_campaign(r["id"])
            if not c:
                continue
            rows = [x for x in self.rt.campaign_runs(c["id"])
                    if not str(x["run_id"]).startswith("pending_")]
            c["run_count"] = len(rows)
            obj = c.get("objective") or {}
            met, goal = obj.get("metric"), str(obj.get("goal") or "max")
            best = None
            if met:
                for x in rows:
                    ms = self.rt.run_metrics(x["run_id"], name=str(met))
                    if not ms:
                        continue
                    v = ms[0]["value"]
                    if best is None or (v < best if goal == "min"
                                        else v > best):
                        best = v
            c["best"] = best
            c["best_metric"] = met
            out.append(c)
        return out

    def campaign_tree(self, campaign_id: str) -> dict[str, Any]:
        """The graph payload — campaign_runs joined with each run's
        status + metrics. The frontend draws nodes/edges from it."""
        camp = self.rt.get_campaign(campaign_id)
        if not camp:
            raise OrchestratorError("campaign not found", 404)
        rows = []
        for r in self.rt.campaign_runs(campaign_id):
            rid = str(r["run_id"])
            d = dict(r)
            d["metrics"] = {m["name"]: m["value"]
                            for m in self.rt.run_metrics(rid)} \
                if not rid.startswith("pending_") else {}
            run = (None if rid.startswith("pending_")
                   else self.rt.get_run(rid))
            d["status"] = run["status"] if run else "pending"
            d["trigger_detail"] = (run or {}).get("trigger_detail")
            rows.append(d)
        met = (camp.get("objective") or {}).get("metric")
        return {"campaign": camp, "runs": rows,
                "trace": (self.rt.metric_trace(campaign_id, str(met))
                          if met else [])}

    # -- campaign plot specs (AI-designed dashboards) -----------------

    _PLOT_KINDS = {"trajectory", "sweep"}

    def campaign_plot_spec(self, campaign_id: str) -> dict | None:
        camp = self.rt.get_campaign(campaign_id)
        if not camp:
            raise OrchestratorError("campaign not found", 404)
        spec = camp.get("plot_spec")
        return spec if isinstance(spec, dict) else None

    def _campaign_plot_brief(self, campaign_id: str) -> dict[str, Any]:
        """The compact facts the designer call needs: the objective,
        every tunable target seen in deltas (with value kind + a few
        samples), and which metrics runs actually scored."""
        tree = self.campaign_tree(campaign_id)
        camp = tree["campaign"]
        targets: dict[str, dict[str, Any]] = {}
        metrics: set[str] = set()
        for r in tree["runs"]:
            if str(r["run_id"]).startswith("pending_"):
                continue
            for m in (r.get("metrics") or {}):
                metrics.add(m)
            for c in ((r.get("delta") or {}).get("changes") or []):
                if not isinstance(c, dict) or not c.get("target"):
                    continue
                t = str(c["target"])
                v = c.get("to")
                rec = targets.setdefault(t, {
                    "target": t, "kind": type(v).__name__,
                    "distinct": set(), "samples": []})
                s = json.dumps(v, default=str)
                rec["distinct"].add(s)
                if len(rec["samples"]) < 4 and s not in [
                        json.dumps(x, default=str)
                        for x in rec["samples"]]:
                    rec["samples"].append(v)
                # dict params: surface the sub-keys so the model can
                # emit key-keyed sweeps (value={"lr":..,"epochs":..}
                # → sweeps on key 'lr' and 'epochs', not the blob)
                if isinstance(v, dict):
                    rec.setdefault("keys", set()).update(v.keys())
        for rec in targets.values():
            rec["distinct"] = len(rec["distinct"])
            if "keys" in rec:
                rec["keys"] = sorted(rec["keys"])
        return {
            "campaign_id": campaign_id,
            "name": camp.get("name"),
            "objective": camp.get("objective"),
            "runbook": camp.get("runbook_path"),
            "n_runs": len([r for r in tree["runs"]
                           if not str(r["run_id"]).startswith("pending_")]),
            "tunables": list(targets.values()),
            "metrics": sorted(metrics),
        }

    def _validate_plot_spec(self, raw: Any,
                            brief: dict[str, Any]) -> dict:
        """Fail-closed validation — the model's output must be a spec
        of DATA BINDINGS only. Sweep targets are pinned to targets
        actually observed in the campaign's deltas; unknown kinds,
        injected fields and impossible bindings are dropped, not
        executed."""
        if not isinstance(raw, dict) or not isinstance(
                raw.get("plots"), list):
            raise OrchestratorError(
                "plot spec: expected {plots: [...]}", 502)
        known = {t["target"] for t in brief["tunables"]}
        out: list[dict] = []
        for p in raw["plots"]:
            if not isinstance(p, dict):
                continue
            kind = str(p.get("kind") or "")
            if kind not in self._PLOT_KINDS:
                continue
            spec: dict[str, Any] = {"kind": kind}
            if kind == "sweep":
                target = str(p.get("target") or "")
                if target not in known:
                    continue          # binding must exist in data
                spec["target"] = target
                if p.get("key") is not None:
                    spec["key"] = str(p["key"])
            if p.get("metric") is not None:
                spec["metric"] = str(p["metric"])
            if p.get("title") is not None:
                spec["title"] = str(p["title"])[:80]
            out.append(spec)
            if len(out) >= 8:
                break
        if not out:
            raise OrchestratorError(
                "plot spec: model returned no usable plots", 502)
        return {"plots": out}

    def suggest_campaign_plots(self, campaign_id: str) -> dict:
        """ONE bounded model call → a persisted dashboard spec. The
        call sees only the brief (targets/kinds/metrics); the frontend
        binds the spec to live campaign data forever after — the AI is
        consulted once per campaign, not per render."""
        if self.orch.decide_fn is None:
            raise OrchestratorError(
                "plot designer needs a decision service", 501)
        brief = self._campaign_plot_brief(campaign_id)
        # borrow the model the user picked for the agent — "" would
        # fall to the ollama default and break hosted-provider users
        # who don't run a local daemon
        model = str(
            (self.store.get_setting("agent.model") or "")
            or os.environ.get("SORCERY_AGENT_MODEL") or "")
        prompt = json.dumps({
            "task": "Design a plot dashboard for this optimization "
                    "campaign. Reply with ONLY the spec JSON — no "
                    "prose, no fence.",
            "campaign": brief,
            "rules": [
                "plot kinds: 'trajectory' (metric vs iteration with "
                "best-so-far curve), 'sweep' (one tunable vs metric "
                "scatter)",
                "a sweep binds {target} — choose ONLY from "
                "campaign.tunables[].target",
                "when a target's kind is dict, prefer one sweep per "
                "interesting sub-key: {target, key} — NOT a sweep on "
                "the whole dict",
                "title optional; metric optional (defaults to the "
                "objective metric); max 8 plots, most informative first",
            ],
            "response_schema": {
                "plots": [{"kind": "trajectory|sweep",
                           "target": "tunable target (sweep only)",
                           "key": "dict sub-key (optional)",
                           "metric": "metric name (optional)",
                           "title": "short label (optional)"}],
            },
        }, default=str)
        reply = self.orch.decide_fn({
            "model": model, "prompt": prompt, "expects": "json",
            "node": f"plots:{campaign_id}",
            "runbook": brief.get("runbook") or ""})
        try:
            raw = json.loads(reply)
        except (TypeError, ValueError) as e:
            raise OrchestratorError(
                f"plot spec: model reply was not JSON — {e}", 502)
        spec = self._validate_plot_spec(raw, brief)
        self.rt.campaign_set_plot_spec(campaign_id, spec)
        return spec

    def node_logs(self, run_id: str, node_id: str,
                  *, offset: int = 0, limit: int = 500,
                  tail: bool = False) -> dict[str, Any]:
        """Lazy paging — the node output panel's scrollback. `tail` is
        the viewer default: the last lines, not the first. Both ids are
        user input — reject anything that could resolve outside the
        run's __work__ dir."""
        if not _RUN_ID_RE.fullmatch(run_id):
            raise OrchestratorError(f"bad run id {run_id!r}", 400)
        if any(seg in ("", ".", "..") or "\\" in seg or "\x00" in seg
               for seg in node_id.split("/")):
            raise OrchestratorError(f"bad node id {node_id!r}", 400)
        path = (self.artifacts.root / run_id / "__work__"
                / node_id.replace("/", "__") / "stdout.log")
        if path.exists():
            return tail_file(path, offset=offset, limit=limit, tail=tail)
        # orchestration nodes keep no stdout of their own — the scoped
        # descendants' logs are what the user means by "the blueprint's
        # logs". Roll their tails up under this card, labeled by the
        # scope-relative inner id ("sq", "l1_0/inner").
        work = self.artifacts.root / run_id / "__work__"
        # a scope_path segment OWNS its node id ('l1[0]', 'bp', or a
        # nested 'l1[0]/bp') — match any segment, not just a root
        # prefix, or a blueprint inside a loop loses its logs
        desc = [r for r in self.rt.node_runs(run_id)
                if any(seg == node_id or seg.startswith(node_id + "[")
                       for seg in str(r["scope_path"]).split("/"))]
        lines: list[str] = []
        for r in desc:
            seg = _safe_seg(
                r["scope_path"].replace("[", "_").replace("]", ""))
            p = work / seg / r["node_id"].replace("/", "__") / "stdout.log"
            rel = r["scope_path"].removeprefix(node_id + "/")
            label = f"{rel}/" if rel != r["scope_path"] else ""
            for ln in tail_file(p, limit=limit, tail=True)["lines"]:
                lines.append(f"[{label}{r['node_id']}] {ln}")
        page = lines[-limit:] if tail else lines[offset:offset + limit]
        return {"lines": page,
                "next_offset": offset + len(page), "eof": True}

    def node_outputs(self, run_id: str, node_id: str,
                     *, inline_cap: int | None = None) -> dict[str, Any]:
        """A node's committed outputs for the card: small JSON artifacts
        come back parsed (value), big ones as their path — bytes stay
        behind the API (the path-not-bytes rule; viewers stream later)."""
        cap = inline_cap if inline_cap is not None else self.flags.max_inline_bytes
        root = self.artifacts.root
        outs = []
        for a in self.artifacts.for_node(run_id, node_id):
            entry = {
                "port": a["port_id"], "dtype": a["dtype"],
                "bytes": a["bytes"], "artifact_id": a["id"],
            }
            # the path column is trusted input today, but keep the
            # invariant explicit: only files under the store root may be
            # read here — a corrupt row must not become an arbitrary read
            under_root = _under(Path(root), Path(a["path"]))
            try:
                meta = json.loads(a.get("meta") or "{}") or {}
            except (TypeError, ValueError):
                meta = {}
            mime = meta.get("mime")
            if mime:
                entry["mime"] = mime
                entry["path"] = Path(a["path"]).name
                if isinstance(meta.get("preview"), dict):
                    entry["preview"] = meta["preview"]
            # view:* specs must always inline — the card renders them
            # from `value`; annotations (ProLIF, viewconf overlays) push
            # them past the scalar cap but they're still small JSON
            elif a["bytes"] <= (VIEW_SPEC_INLINE_BYTES
                                if (a["dtype"] or "").startswith("view:")
                                else cap) and under_root:
                try:
                    entry["value"] = json.loads(
                        Path(a["path"]).read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    entry["value"] = None
            else:
                # server-absolute paths never cross the API — viewers
                # stream by artifact_id; the root-relative name is for
                # debugging only
                try:
                    entry["path"] = str(
                        Path(a["path"]).relative_to(root))
                except ValueError:
                    entry["path"] = Path(a["path"]).name
            outs.append(entry)
        return {"run_id": run_id, "node_id": node_id, "outputs": outs}

    def set_node_log_live(self, run_id: str, node_id: str, live: bool) -> None:
        """Canvas collapse → stream vs tick."""
        self.orch.set_log_live(run_id, node_id, live)

    def shutdown(self) -> None:
        self.campaigns.stop()
        self.orch.shutdown()

    # -- fanout -------------------------------------------------------------------

    def _fanout(self, run_id: str, kind: str, node_id: str | None,
                scope_path: str, payload: Any, seq: int) -> None:
        """DB append committed → publish. The WS layer replays from the
        table, so this is fanout-only, never the truth."""
        if self.campaigns is not None:
            self.campaigns.maybe_terminal(run_id, kind, payload)
        if not self.bus:
            return
        self.bus.publish("run.event", {
            "run_id": run_id, "seq": seq, "kind": kind,
            "node_id": node_id, "scope_path": scope_path, "payload": payload,
        }, owner=self.owner)


def _notebook_agent_fire(state: Any, uctx: Any, uid: str):
    """The Notebook node's ai_parse dispatcher — resolves the routine
    ref (id or unique name) for this user, derives the canonical
    workspace id + ws-relative path the agent's notebook_op needs,
    then claims + spawns the routine run. Runs on a worker thread
    (the executor wraps it in to_thread). Returns a small result
    dict for the node log — it never raises."""
    def fire(agent_ref: str, payload: dict[str, Any]) -> dict[str, Any]:
        try:
            sched = getattr(state, "routine_scheduler", None)
            if sched is None:
                return {"ok": False,
                        "reason": "agent scheduler not running"}
            from ..agent import routines as _r
            store = uctx.store_for(uid)
            routine = _r.get_routine(store, agent_ref)
            if routine is None:
                ref = agent_ref.strip().lower()
                hits = [r for r in _r.list_routines(store)
                        if str(r.get("name") or "").strip().lower()
                        == ref]
                if len(hits) > 1:
                    return {"ok": False,
                            "reason": f"agent name {agent_ref!r} "
                                      "is ambiguous"}
                routine = hits[0] if hits else None
            if routine is None:
                return {"ok": False,
                        "reason": f"agent {agent_ref!r} not found"}
            # notebook_op writes need {ws, ws-relative path} — map the
            # node's resolved file under a registered workspace folder
            abs_p = Path(str(payload.get("path") or ""))
            for f in uctx.workspaces_for(uid).list():
                if f.missing:
                    continue
                try:
                    rel = abs_p.relative_to(Path(str(f.path)))
                except ValueError:
                    continue
                payload["ws"], payload["path"] = f.id, str(rel)
                break
            else:
                return {"ok": False,
                        "reason": "notebook file is outside every "
                                  "registered workspace"}
            run, reason = sched.fire_ex(
                uid, routine, "notebook",
                f"nbk:{payload.get('run_id')}:{payload.get('node_id')}"
                f":{payload.get('scope') or ''}",
                payload)
            if run is None:
                return {"ok": False, "agent": routine.get("name"),
                        "reason": reason or "already fired"}
            return {"ok": True, "agent": routine.get("name"),
                    "run": run["id"]}
        except Exception as e:   # the hook must never kill the node
            return {"ok": False,
                    "reason": f"{type(e).__name__}: {e}"}
    return fire


def _notebook_agent_feed(state: Any, uctx: Any, uid: str):
    """The ai_parse progress reader — one routine-run row plus any
    new assistant replies from the run's chat, so the Notebook node
    can wait on the agent and mirror its output into the node log.
    `after` is a reply-count cursor; replies newer than it come back
    so the caller streams them once. Never raises."""
    def feed(run_id: str, after: int) -> dict[str, Any] | None:
        try:
            from ..agent import routines as _r
            store = uctx.store_for(uid)
            row = _r.get_run(store, run_id)
            if row is None:
                return None
            out: dict[str, Any] = {
                "status": row.get("status"),
                "error": row.get("error"),
            }
            sid = row.get("session_id")
            if sid:
                msgs = [m for m in store.list_agent_messages(sid)
                        if m.get("role") == "assistant"]
                out["replies"] = [str(m.get("content") or "")
                                  for m in msgs[after:]]
                out["reply_count"] = len(msgs)
            return out
        except Exception:
            return None
    return feed


def get_orchestrator(state: Any, user_id: str, *,
                     decider: Any = None,
                     fire_agent: Any = None,
                     agent_feed: Any = None) -> OrchestratorService:
    """One OrchestratorService per user — the single construction site
    for routes/orch_router and routes/agent/service (they used to
    duplicate the wiring and raced check-then-set on state.orchs).
    Flags load from config.json's "orchestrator" section here and only
    here — nowhere else in the process creates flags."""
    lock = getattr(state, "_orchs_lock", None)
    if lock is None:
        lock = threading.Lock()
        state._orchs_lock = lock
    with lock:
        svc = state.orchs.get(user_id)
        if svc is None:
            cfg = getattr(state, "config", None)
            orch_cfg = (cfg or {}).get("orchestrator") or {}
            flags = OrchestratorFlags.from_config(orch_cfg or None)
            # tier-1 demotion: node subprocesses run as the owner's OS
            # account (see Orchestrator.runas). Unbound owner on a
            # multi-user host → casts refuse unless the admin opts in
            # via config.json {"orchestrator": {"allow_unbound": true}}.
            runas = None
            runas_required = False
            if not desktop_mode():
                users = getattr(state, "users", None)
                if users is not None:
                    runas = (users.get(user_id) or {}).get(
                        "os_username")
                runas_required = not runas and not orch_cfg.get(
                    "allow_unbound")
            uctx = state.user_ctx
            svc = OrchestratorService(
                uctx.store_for(user_id),
                uctx.user_dir(user_id) / "orch",
                bus=state.bus,
                owner=user_id,
                flags=flags,
                runas=runas,
                runas_required=runas_required,
                decide_fn=decider,
                fire_agent=fire_agent
                or _notebook_agent_fire(state, uctx, user_id),
                agent_feed=agent_feed
                or _notebook_agent_feed(state, uctx, user_id),
            )
            state.orchs[user_id] = svc
        return svc
