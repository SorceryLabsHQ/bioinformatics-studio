# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""run_evals.py — the eval runner.

    cd backend
    SORCERY_ZAI_API_KEY=… uv run python tests/agent/evals/run_evals.py \
        --task E1,E2 --n 3 --label baseline
    SORCERY_ZAI_API_KEY=… uv run python tests/agent/evals/run_evals.py --slow

Per run: class ∈ {pass, fail, unevaluable:<reason>} (R35). Per task:
pass distribution over n repeats (not a mean — a 2/3 task differs
from a 3/3 task), Build and Report scored separately (R33), median
wall/steps/tokens, per-run cost estimate when the model is priced
(R38). Compares against baseline.json; updating it is explicit
(--update-baseline), never automatic.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
import time
from pathlib import Path

_BACKEND = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(_BACKEND))
sys.path.insert(0, str(_BACKEND / "tests"))

from agent.evals.harness import MODEL, EvalEnv, cost_usd, real_nodes  # noqa: E402
from agent.evals.tasks import TASKS, TASKS_BY_ID  # noqa: E402

BASELINE = Path(__file__).with_name("baseline.json")


def _grade(t, task) -> None:
    """Run the deterministic checks over one transcript."""
    for chk in task.checks:
        try:
            t.checks.append(chk(t, []))
        except Exception as e:
            from agent.evals.checks import CheckResult
            t.checks.append(CheckResult(
                "build", getattr(chk, "__name__", "?"), False,
                f"check crashed: {e}"))
    if t.outcome == "pending":
        t.outcome = ("pass" if all(c.ok or not c.gate for c in t.checks)
                     else "fail")


def _median(vals):
    vals = [v for v in vals if v is not None]
    return round(statistics.median(vals), 1) if vals else None


def run_task(task, n: int) -> dict:
    env = EvalEnv()
    runs = []
    try:
        if task.catalog == "real":
            nodes = real_nodes()
            env.install_nodes(list(nodes.values()))
            catalog_n = len(nodes)
        elif task.catalog == "fixture" and task.fixture:
            env.install_nodes(task.fixture())
            catalog_n = len(task.fixture())
        else:
            catalog_n = 0
        for spec in task.specs:
            for i in range(n):
                _clean_docs(env, spec.doc_glob)
                task_env = task.setup(env) if task.setup else {}
                t0 = time.monotonic()
                tr = env.run(spec, task_env=task_env)
                _grade(tr, task)
                tr.env["_run_secs_setup+agent"] = round(
                    time.monotonic() - t0, 1)
                runs.append((spec, tr))
                _print_run(task, spec, tr, i)
        for chk in task.task_checks:
            try:
                cr = chk(None, [tr for _, tr in runs])
                print(f"    task-check {cr.name}: "
                      f"{'PASS' if cr.ok else 'FAIL'} {cr.detail}")
                # a task-level failure fails every run for the headline
                if not cr.ok:
                    for _, tr in runs:
                        tr.checks.append(cr)
                        if tr.outcome == "pass":
                            tr.outcome = "fail"
            except Exception as e:
                print(f"    task-check crashed: {e}")
    finally:
        env.close()
    return _summarise(task, runs, catalog_n)


def _clean_docs(env, doc_glob: str) -> None:
    """Each rep starts from a clean doc state — the EvalEnv is shared
    per task, so without this rep N inherits rep N-1's runbooks and the
    'already exists, left intact' path contaminates the build grade.
    Runs before setup(), which rewrites any fixture the task needs."""
    seen = set()
    for pat in ("*.runbook", doc_glob):
        for p in env.ws_root.rglob(pat):
            if p not in seen:
                seen.add(p)
                p.unlink(missing_ok=True)


def _print_run(task, spec, t, i):
    line = (f"  {task.id}/{spec.name}[{i}] {t.outcome}"
            + (f":{t.reason}" if t.reason else "")
            + f" {t.wall_s}s steps={t.steps} "
            + f"tools={sum(t.tool_calls.values())} "
            + f"errors={len(t.tool_errors)}")
    bad = [f"{c.name}({c.detail[:60]})" for c in t.checks
           if not c.ok]
    print(line)
    for b in bad[:4]:
        print(f"      ✗ {b}")


def _summarise(task, runs, catalog_n) -> dict:
    trs = [t for _, t in runs]
    n = len(trs)
    passes = sum(1 for t in trs if t.outcome == "pass")
    unev = [t.reason for t in trs if t.outcome == "unevaluable"]
    build_all = [c for t in trs for c in t.checks
                 if c.group == "build"]
    rep_all = [c for t in trs for c in t.checks if c.group == "report"]
    b_ok = sum(1 for c in build_all if c.ok or not c.gate)
    r_ok = sum(1 for c in rep_all if c.ok or not c.gate)
    toks = [p for t in trs for p in t.prompt_tokens]
    out_toks = None
    cost = cost_usd(MODEL, sum(toks), 0) if toks else None
    return {
        "task": task.id, "title": task.title,
        "installed_nodes": catalog_n,
        "runs": n, "pass": passes,
        "dist": f"{passes}/{n}",
        "unevaluable": unev,
        "build_checks": f"{b_ok}/{len(build_all)}",
        "report_checks": f"{r_ok}/{len(rep_all)}",
        "median_wall_s": _median([t.wall_s for t in trs]),
        "median_steps": _median([t.steps for t in trs]),
        "median_prompt_tokens": _median(
            [sum(t.prompt_tokens) for t in trs]),
        "tool_errors_med": _median([len(t.tool_errors) for t in trs]),
        "cost_usd": round(cost, 4) if cost is not None else None,
        "runs_detail": [{
            "spec": s.name, "outcome": t.outcome, "reason": t.reason,
            "wall_s": t.wall_s, "steps": t.steps,
            "tool_calls": dict(t.tool_calls),
            "tool_errors": t.tool_errors,
            "op_trace": t.op_trace,
            "prompt_tokens": sum(t.prompt_tokens),
            "final_reply": t.final_reply[:500],
            "checks": [{"group": c.group, "name": c.name, "ok": c.ok,
                        "gate": c.gate, "detail": c.detail[:200]}
                       for c in t.checks],
        } for s, t in runs],
    }


def _compare(cur: dict, base: dict | None) -> str:
    if not base or task_key(base, cur["task"]) is None:
        return ""
    b = task_key(base, cur["task"])
    d = []
    if b["dist"] != cur["dist"]:
        d.append(f"pass {b['dist']}→{cur['dist']}")
    for k in ("median_steps", "median_wall_s"):
        if b.get(k) and cur.get(k):
            d.append(f"{k.split('_', 1)[1]} {b[k]}→{cur[k]}")
    if b.get("tool_errors_med") != cur.get("tool_errors_med"):
        d.append(f"errors {b.get('tool_errors_med')}→"
                 f"{cur.get('tool_errors_med')}")
    return "  Δ " + "; ".join(d) if d else "  Δ none"


def task_key(base: dict, tid: str):
    for t in base.get("tasks", []):
        if t["task"] == tid:
            return t
    return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--task", help="comma list, e.g. E1,E3")
    ap.add_argument("--n", type=int, default=3)
    ap.add_argument("--label", default="run")
    ap.add_argument("--slow", action="store_true")
    ap.add_argument("--update-baseline", action="store_true")
    args = ap.parse_args()

    wanted = (args.task.split(",") if args.task else
              [t.id for t in TASKS])
    tasks = [TASKS_BY_ID[i] for i in wanted]
    tasks = [t for t in tasks if not t.slow or args.slow]

    baseline = json.loads(BASELINE.read_text()) \
        if BASELINE.exists() else None

    print(f"== evals model={MODEL} n={args.n} "
          f"tasks={[t.id for t in tasks]} ==")
    summaries = []
    for task in tasks:
        print(f"\n-- {task.id} {task.title}")
        s = run_task(task, args.n)
        summaries.append(s)
        print(f"   dist={s['dist']} build={s['build_checks']} "
              f"report={s['report_checks']} "
              f"med_steps={s['median_steps']} "
              f"med_wall={s['median_wall_s']}s "
              f"med_tokens={s['median_prompt_tokens']}"
              + (f" cost≈${s['cost_usd']}" if s["cost_usd"] else "")
              + (f" unevaluable={s['unevaluable']}"
                 if s["unevaluable"] else "")
              + _compare(s, baseline))

    out = Path(f"/tmp/sorcery-eval-{args.label}.json")
    out.write_text(json.dumps(
        {"model": MODEL, "tasks": summaries}, indent=2))
    print(f"\nfull detail: {out}")
    if args.update_baseline:
        BASELINE.write_text(json.dumps(
            {"model": MODEL, "recorded": time.strftime("%Y-%m-%d"),
             "tasks": [{k: s[k] for k in (
                 "task", "dist", "median_wall_s", "median_steps",
                 "median_prompt_tokens", "tool_errors_med")}
                for s in summaries]}, indent=2))
        print(f"baseline.json updated ({len(summaries)} tasks)")
    return 0


if __name__ == "__main__":
    # allow both `python -m tests.agent.evals.run_evals` and direct run
    sys.exit(main())
