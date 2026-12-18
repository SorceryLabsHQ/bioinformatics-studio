# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Campaign controller — the ONLY component allowed to create child
runs (EXPERIMENT_TREE §1 / ROUTER_AND_OPTIMIZER §7).

Lifecycle: a cast whose plan holds an optimize-mode Router spawns a
campaign → terminal run_status events land on a serial worker → the
worker reads the run's recorded `rerun_request` → validates it →
checks budget + dedup inside ONE transaction → cast_from spawns the
child run → campaign_runs records who decided what.

The Router decides; the controller guards. A bad prompt can ask for
anything — it gets validated, budgeted and deduplicated here.
"""

from __future__ import annotations

import hashlib
import json
import queue
import threading
import uuid
from typing import Any

from ..core.security import new_id
from .models import RUN_TERMINAL
from .plan import (ExecutionPlan, check_tunable_overrides,
                   node_sig, upstream_cone)

DEFAULT_BUDGET: dict[str, int] = {
    "max_iterations": 40,
    "max_depth": 8,
    "max_children_per_run": 6,
    "max_runs": 60,
    "max_total_seconds": 14400,
    "max_llm_calls": 80,
    "max_consecutive_crashes": 3,
    "replicates": 1,
}


class CampaignController:
    """Serial worker — one spawn at a time is what makes the budget
    transaction honest (§4: 'only the controller spawns child runs')."""

    def __init__(self, rt, orch, data_dir=None) -> None:
        self.rt = rt
        self.orch = orch
        self.data_dir = data_dir
        self._plans: dict[str, tuple[ExecutionPlan, str]] = {}
        self._q: queue.Queue[str] = queue.Queue()
        self._stop = threading.Event()
        self._worker = threading.Thread(
            target=self._drain, name="campaign-controller", daemon=True)
        self._worker.start()

    # -- creation ---------------------------------------------------------

    def on_cast(self, plan: ExecutionPlan, run: dict,
                runbook_path: str, trigger_detail: str) -> None:
        """Hooked from Orchestrator.cast after open_run. A campaign is
        born when a plan holds an optimize-mode Router; children cast
        with trigger 'from:' belong to the tree, they don't spawn one."""
        if trigger_detail.startswith("from:"):
            return
        router = next(
            (n for n in plan.nodes
             if n.ref == "sys:agent:router"
             and str(n.params.get("mode") or "") == "optimize"),
            None)
        if router is None:
            return
        raw_budget = router.params.get("budget") or {}
        budget = dict(DEFAULT_BUDGET)
        for k, v in (raw_budget.items()
                     if isinstance(raw_budget, dict) else []):
            if k in budget:
                try:
                    budget[k] = int(v)
                except (TypeError, ValueError):
                    pass
        cid = f"camp_{new_id()[:12]}"
        self.rt.campaign_create(
            cid, runbook_path, run["id"],
            objective=router.params.get("objective"),
            budget=budget,
            created_by=run.get("trigger_kind"))
        self.rt.campaign_run_add(cid, run["id"], depth=0,
                                 decided_by="controller",
                                 verdict="pending")
        self._plans[cid] = (plan, runbook_path)

    # -- trigger ----------------------------------------------------------

    def enqueue(self, run_id: str) -> None:
        self._q.put(run_id)

    def maybe_terminal(self, run_id: str, kind: str,
                       payload: Any) -> None:
        """Called on every event append — cheap filter before enqueue."""
        if kind == "run_status" and isinstance(payload, dict) \
                and payload.get("status") in RUN_TERMINAL:
            self.enqueue(run_id)

    def recover(self) -> None:
        """Startup sweep — a crash mid-campaign leaves terminal runs
        unprocessed; re-queue them (processing is idempotent: the dedup
        index and child-row checks block double-spawns)."""
        for camp in self.rt.active_campaigns():
            for cr in self.rt.campaign_runs(camp["id"]):
                if not str(cr["run_id"]).startswith("pending_"):
                    self.enqueue(cr["run_id"])

    def stop(self) -> None:
        self._stop.set()
        self._worker.join(timeout=2)

    # -- the worker ---------------------------------------------------------

    def _drain(self) -> None:
        while not self._stop.is_set():
            try:
                run_id = self._q.get(timeout=0.2)
            except queue.Empty:
                continue
            try:
                self._process(run_id)
            except Exception:
                # a controller error must not kill the worker or the
                # run that triggered it — the campaign stays 'active'
                # and the sweep re-tries on restart
                import traceback
                traceback.print_exc()

    def _process(self, run_id: str) -> None:
        crow = self.rt.campaign_run_for(run_id)
        if crow is None:
            return                                  # not a campaign run
        camp = self.rt.get_campaign(crow["campaign_id"])
        if not camp:
            return
        run = self.rt.get_run(run_id)
        if not run or run["status"] not in ("completed", "failed",
                                           "cancelled"):
            return                                  # not actually terminal
        if crow["verdict"] == "crashed":
            return                                  # already judged

        if camp["status"] != "active":
            # a row lands 'pending' on a closed campaign only via a
            # manual branch — still score its verdict so it doesn't
            # sit pending-coloured forever; spawning stays off because
            # the campaign is done either way.
            if run["status"] == "completed" \
                    and crow["verdict"] == "pending":
                met = (camp.get("objective") or {}).get("metric")
                scored = (bool(self.rt.run_metrics(run_id,
                                                   name=str(met)))
                          if met else True)
                self.rt.campaign_run_update(
                    crow["campaign_id"], run_id,
                    verdict="kept" if scored else "discarded")
            elif run["status"] in ("failed", "cancelled"):
                self.rt.campaign_run_update(
                    crow["campaign_id"], run_id, verdict="crashed")
            return

        if run["status"] != "completed":
            # v1 is a linear tree (one optimize router) — a crashed
            # leaf means the line can't continue. Sibling-branch
            # survival is a post-v1 concern.
            self.rt.campaign_run_update(crow["campaign_id"], run_id,
                                        verdict="crashed")
            if run["status"] == "cancelled":
                # a human stopped the line — that's 'stopped', not a
                # crash
                self.rt.campaign_set_status(camp["id"], "stopped")
                return
            crashes = int((camp.get("spent") or {})
                          .get("consecutive_crashes", 0)) + 1
            self.rt.campaign_spend(camp["id"],
                                   consecutive_crashes=crashes)
            self.rt.campaign_set_status(camp["id"], "failed")
            return
        self.rt.campaign_spend(camp["id"], consecutive_crashes=0)
        obj = camp.get("objective") or {}
        met = obj.get("metric")
        if crow["verdict"] == "pending":
            # kept/discarded comes FROM the objective: a run that
            # produced no score for the declared metric is a dead
            # leaf — recorded, but it doesn't count as progress
            scored = (bool(self.rt.run_metrics(run_id, name=str(met)))
                      if met else True)
            self.rt.campaign_run_update(
                crow["campaign_id"], run_id,
                verdict="kept" if scored else "discarded")
            # objective.target reached → converged outright, whatever
            # the router asked for next
            tgt = obj.get("target")
            if met and scored and tgt is not None:
                v = self.rt.run_metrics(run_id, name=str(met))[0]["value"]
                goal = str(obj.get("goal") or "max")
                if (v <= tgt) if goal == "min" else (v >= tgt):
                    self._note(run_id,
                               f"[campaign] objective reached: "
                               f"{met}={v} (target {tgt})")
                    self.rt.campaign_set_status(camp["id"], "converged")
                    return

        reqs = [kv for kv in self.rt.state_keys(run_id, "rerun_request:")
                if isinstance(kv[1], dict)]
        if not reqs:
            # route/stop verdict → the line converged cleanly
            self.rt.campaign_set_status(camp["id"], "converged")
            return

        key, req = reqs[0]                          # v1: one optimize router
        router_id = key.split(":", 2)[1]
        scope_path = key.split(":", 2)[2] if key.count(":") >= 2 else ""
        plan, rb_path = self._plan_for(camp)
        if plan is None:
            self.rt.campaign_set_status(camp["id"], "failed")
            return

        err = self._validate(plan, router_id, req)
        if err:
            self._note(run_id, f"[campaign] rerun_request rejected: {err}")
            # the router node itself completed green — without this row
            # the rejection is invisible outside run-level logs. The
            # leaf's verdict stays kept/discarded (that's the RUN's
            # fate); decision.rejected carries why its PROPOSAL died —
            # the Experiments detail shows both.
            dec = crow.get("decision")
            if isinstance(dec, str):
                try:
                    dec = json.loads(dec)
                except Exception:
                    dec = None
            self.rt.campaign_run_update(
                crow["campaign_id"], run_id,
                decision={**(dec or {}),
                          "rejected": err, "rerun": req})
            self.rt.campaign_set_status(camp["id"], "failed")
            return

        budget = camp.get("budget") or {}
        children = self.rt.campaign_children_of(camp["id"], run_id)
        depth = int(crow["depth"]) + 1
        if len(children) >= int(budget.get("max_children_per_run", 6)):
            self._seal_budget(camp, "max_children_per_run")
            return
        if depth > int(budget.get("max_depth", 8)):
            self._seal_budget(camp, "max_depth")
            return

        dedup_key, deterministic = self._dedup_key(
            plan, run, run_id, req)
        prior = self.rt.campaign_dedup_count(camp["id"], dedup_key)
        if deterministic and prior:
            self._note(run_id, "[campaign] already_tried — the exact "
                               "configuration ran before; converging")
            self.rt.campaign_set_status(camp["id"], "converged")
            return
        if prior >= int(budget.get("replicates", 1)):
            self._note(run_id, "[campaign] replicate budget spent for "
                               "this configuration; converging")
            self.rt.campaign_set_status(camp["id"], "converged")
            return

        router = plan.node(router_id)
        llm_inc = (1 if router is not None
                   and str(router.params.get("strategy") or "")
                   == "llm" else 0)
        pending_id = f"pending_{uuid.uuid4().hex[:12]}"
        decision = {
            "rerun": req,
            "verdict": self.rt.get_state(
                run_id, f"router_decision:{router_id}:{scope_path}"),
        }
        delta = {"kind": "params",
                 "changes": [{"target": k, "to": v}
                             for k, v in
                             (req.get("overrides") or {}).items()],
                 "reason": req.get("reason") or ""}
        breach = self.rt.campaign_reserve(
            camp["id"],
            {"iterations": 1, "runs": 1, "llm_calls": llm_inc},
            dedup_key, prior, pending_id,
            {"parent_run_id": run_id, "depth": depth,
             "iteration": int(crow["iteration"]) + 1,
             "from_node": req["from"], "delta": delta,
             "decided_by": f"router:{router_id}", "decision": decision})
        if breach is not None:
            self._seal_budget(camp, breach)
            return

        pins: dict[str, dict[str, Any]] = {}
        for k, v in (req.get("overrides") or {}).items():
            nn, _, pp = k.partition(".")
            pins.setdefault(nn, {})[pp] = v
        chain = [run_id] + list(
            self.rt.get_state(run_id, "resume_chain") or [])
        try:
            child = self.orch.cast_from(
                plan, req["from"], rb_path,
                pins=pins or None, resume_from=chain,
                link_to_campaign=False)
        except Exception as exc:
            self.rt.campaign_run_update(
                camp["id"], pending_id, verdict="crashed")
            self._note(run_id, f"[campaign] cast_from failed: {exc}")
            self.rt.campaign_set_status(camp["id"], "failed")
            return
        self.rt.campaign_run_update(camp["id"], pending_id,
                                    run_id=child["id"])
        self._note(run_id, f"[campaign] spawned {child['id']} "
                           f"(from={req['from']}, depth={depth})")

    # -- internals ----------------------------------------------------------

    def _plan_for(self, camp: dict) -> tuple[ExecutionPlan | None, str]:
        got = self._plans.get(camp["id"])
        if got:
            return got
        # recovery path — recompile the runbook. A file edited since
        # the campaign started yields a NEW plan; rerun.from may then
        # not resolve (validation fails closed, campaign 'failed')
        try:
            from pathlib import Path
            p = Path(camp["runbook_path"])
            candidates = ([p] if p.is_absolute()
                          else ([self.data_dir / p] if self.data_dir
                                else []) + [p])
            text = next((c.read_text() for c in candidates
                         if c.is_file()), None)
            if text is None:
                return None, camp["runbook_path"]
            plan = self.orch.compiler.compile(
                text, source_path=camp["runbook_path"],
                caller_path=camp["runbook_path"])
            if plan.ok:
                self._plans[camp["id"]] = (plan, camp["runbook_path"])
                return plan, camp["runbook_path"]
        except Exception:
            pass
        return None, camp["runbook_path"]

    def _validate(self, plan: ExecutionPlan, router_id: str,
                  req: dict) -> str | None:
        frm = str(req.get("from") or "")
        if not frm or plan.node(frm) is None:
            return f"from {frm!r} is not a node in the plan"
        if frm != router_id and frm not in upstream_cone(plan, router_id):
            return (f"from {frm!r} is not an ancestor of router "
                    f"{router_id!r} — the child could never re-evaluate it")
        return check_tunable_overrides(plan, frm,
                                       req.get("overrides") or {})

    def _dedup_key(self, plan: ExecutionPlan, run: dict,
                   run_id: str, req: dict) -> tuple[str, bool]:
        """sha256 over (from, overrides, upstream sigs, boundary
        checksums, env tuples) — EXPERIMENT_TREE §5. Returns (key,
        deterministic_cone)."""
        frm = str(req["from"])
        cone = upstream_cone(plan, frm) | {frm}
        sigs = sorted(
            str(s) for nid, s in
            (run.get("node_sigs") or {}).items() if nid in cone)
        # cone nodes above `from` executed in ANCESTOR runs, not this
        # one — walk the resume chain and take each fact from the
        # nearest run that produced it (the key must be identical for
        # the same configuration no matter how deep the tree is)
        chain = [run_id] + list(
            self.rt.get_state(run_id, "resume_chain") or [])
        env_by_node: dict[str, dict] = {}
        boundary: set[str] = set()
        frm_seen = False
        for rid in chain:
            for r in self.rt.node_env(rid):
                env_by_node.setdefault(r["node_id"], r)
            if not frm_seen:
                cs = self.rt.store.read(
                    """SELECT DISTINCT a.checksum FROM node_inputs ni
                       JOIN artifacts a ON a.id = ni.artifact_id
                       WHERE ni.run_id=? AND ni.node_id=?""",
                    (rid, frm))
                if cs:
                    boundary = {str(a["checksum"]) for a in cs
                                if a["checksum"]}
                    frm_seen = True
        env_rows = [env_by_node[n] for n in sorted(cone)
                    if n in env_by_node]
        env_tuples = sorted(
            f"{r.get('runtime')}|{r.get('pack_digest')}|"
            f"{r.get('model_version')}" for r in env_rows)
        deterministic = bool(env_rows) and all(
            r["deterministic"] in ("yes", "seeded") for r in env_rows)
        key = hashlib.sha256(json.dumps(
            {"from": frm, "overrides": req.get("overrides") or {},
             "sigs": sigs, "boundary": sorted(boundary),
             "env": env_tuples},
            sort_keys=True, default=str).encode()).hexdigest()
        return key, deterministic

    def _seal_budget(self, camp: dict, which: str) -> None:
        self.rt.campaign_set_status(camp["id"], "budget_exhausted")
        self._note(camp.get("root_run_id") or "",
                   f"[campaign] budget exhausted: {which}")

    def _note(self, run_id: str, text: str) -> None:
        if not run_id:
            return
        try:
            self.rt.events.append(
                run_id, "log",
                payload={"stream": "stderr", "text": text})
        except Exception:
            pass
