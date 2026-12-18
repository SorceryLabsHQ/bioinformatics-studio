# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Live stepwise-build check — does the agent add+run one node at a
time instead of assembling the whole graph then running it?

A tiny dataset (30x15 counts) keeps each cast_node to seconds; the
scoring is about the TOOL-CALL SEQUENCE, not wall-clock science:

    interleave: ≥1 canvas_apply *after* the first runbook_op cast_node
                (the agent ran mid-build, then kept building)
    front_load: ≤3 add_node ops in applies before the first run
                (didn't lay out the whole pipeline unproven)
    ran:        ≥2 node runs completed

    SORCERY_ZAI_API_KEY=... python tests/agent/live_stepwise.py --label s1

The key is read from the environment only — never printed or stored.
"""

import argparse
import csv
import glob
import json
import os
import random
import sqlite3
import sys
import tempfile
import threading
import time
from collections import Counter
from pathlib import Path
from _auth_util import login_as as _login  # noqa: E402

MODEL = os.environ.get("BENCH_MODEL", "zai:glm-5.3-flash")
DEADLINE = float(os.environ.get("BENCH_DEADLINE", "420"))

_BACKEND = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_BACKEND))
sys.path.insert(0, str(_BACKEND / "tests"))


def _resolve_key() -> None:
    if os.environ.get("SORCERY_ZAI_API_KEY"):
        return
    try:
        from app.hub.secrets import SecretService
        from app.hub.store import HubStore
        home = Path.home() / ".sorcery"
        svc = SecretService(HubStore(home), home)
        key = svc.resolve("zai:api_key")
        if key:
            os.environ["SORCERY_ZAI_API_KEY"] = key
            print("zai key resolved from ~/.sorcery secrets")
    except Exception as e:
        print(f"zai key resolve failed: {e}")


def _write_mini_csv(path: Path) -> None:
    random.seed(7)
    genes = [f"GENE{i}" for i in range(15)]
    with open(path, "w", newline="") as f:
        w = csv.writer(f, delimiter="\t")
        w.writerow(["cell"] + genes)
        for c in range(30):
            row = [f"cell_{c}"] + [
                random.randint(0, 40) if random.random() > 0.3 else 0
                for _ in genes]
            w.writerow(row)


def _tool_seq(rows):
    """Flatten the transcript into [(name, args)] in call order."""
    seq = []
    for r in rows:
        for t in (r.get("tool_calls") or []):
            a = t["function"].get("arguments") or {}
            if isinstance(a, str):
                try:
                    a = json.loads(a)
                except Exception:
                    a = {}
            seq.append((t["function"]["name"], a))
    return seq


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", default="step")
    args = ap.parse_args()

    _resolve_key()
    if not (os.environ.get("SORCERY_ZAI_API_KEY")
            or os.environ.get("ZAI_API_KEY")):
        print("set SORCERY_ZAI_API_KEY (env only — never a file)")
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="sorcery-step-"))
    os.environ["SORCERY_DATA_DIR"] = str(tmp / "data")
    proj = tmp / "project"
    proj.mkdir()
    _write_mini_csv(proj / "mini_cells.tsv")

    from fastapi.testclient import TestClient
    from app.main import app

    with TestClient(app) as c:
        user = c.app.state.users.create("root", "root-password-1",
                                        is_admin=True)
        login = _login(c, "root").json()
        c.headers["Authorization"] = f"Bearer {login['token']}"
        uid = login["user"]["id"]

        from tests.agent.live_rnaseq_e2e import _seed_nodes
        nodes = _seed_nodes()
        c.app.state.user_ctx.store_for(uid).set_setting(
            "custom_nodes", nodes)
        home = getattr(c.app.state.users.get(uid), "home_dir", None)
        ws = c.app.state.user_ctx.workspaces_for(uid, home).add(
            proj, name="project")
        print(f"workspace {ws.id} -> {ws.path}  "
              f"nodes={len(nodes)}")

        c.patch("/api/agent/flags", json={"permission_mode": "archmage"})
        s = c.post("/api/agent/sessions",
                   json={"title": "stepwise", "model": MODEL}).json()
        sid = s["id"]

        seen: dict = {}
        stop = threading.Event()
        threading.Thread(target=_watch, args=(c, sid, seen, stop),
                         daemon=True).start()

        prompt = (
            f"In workspace {ws.id} there is a file mini_cells.tsv "
            "(30 cells x 15 genes, tab-separated counts). "
            "Build and run a small scanpy pipeline: read the matrix, "
            "filter low-quality cells/genes, then normalize and log it. "
            "Build it step by step: add one node, run just that node, "
            "check it actually produced output, then add the next "
            "node. Do not add the whole pipeline before running "
            "anything. Write outputs under results/."
        )
        t0 = time.monotonic()
        c.post(f"/api/agent/sessions/{sid}/messages",
               json={"content": prompt})
        runner = c.app.state.agent_runner
        time.sleep(1.0)
        while time.monotonic() - t0 < DEADLINE:
            if sid not in runner.running_sessions():
                break
            time.sleep(0.5)
        timed_out = sid in runner.running_sessions()
        wall = time.monotonic() - t0
        time.sleep(0.5)
        stop.set()

        rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        seq = _tool_seq(rows)

        # --- sequence analysis -------------------------------------
        first_run = next(
            (i for i, (n, a) in enumerate(seq)
             if n == "runbook_op" and str(a.get("action", ""))
             .startswith("cast")), None)
        applies_before = [a for n, a in seq[:first_run or len(seq)]
                          if n == "canvas_apply"]
        applies_after = [a for n, a in seq[first_run:]
                         if n == "canvas_apply"] if first_run else []
        adds_before = sum(
            1 for a in applies_before for op in (a.get("ops") or [])
            if op.get("op") == "add_node")
        adds_after = sum(
            1 for a in applies_after for op in (a.get("ops") or [])
            if op.get("op") == "add_node")
        runs = [a for n, a in seq if n == "runbook_op"
                and str(a.get("action", "")).startswith("cast")]
        tool_calls = Counter(n for n, _ in seq)

        # node run outcomes
        store = c.app.state.user_ctx.store_for(uid)
        try:
            node_runs = [
                (r["node_id"], r["status"]) for r in store.read(
                    "select node_id, status from node_runs")]
        except Exception:
            node_runs = []
        completed = sum(1 for _, st in node_runs if st == "completed")
        latest = {}
        for nid, st in node_runs:           # rows are in run order
            latest[nid] = st
        all_done = bool(latest) and all(
            st == "completed" for st in latest.values())

        checks = {
            "finished": not timed_out,
            "ran_a_node": len(runs) >= 1,
            "interleave (built more after first run)": adds_after >= 1,
            "no front-load (<=3 add_node before first run)":
                adds_before <= 3,
            ">=2 node runs completed": completed >= 2,
            "every node ends completed (failures were recovered)":
                all_done,
        }
        ok = all(checks.values())

        last = next((r for r in reversed(rows)
                     if r["role"] == "assistant"
                     and (r.get("content") or "").strip()), None)
        summary = {
            "label": args.label, "model": MODEL,
            "wall_s": round(wall, 1), "timed_out": timed_out,
            "tool_calls": dict(tool_calls),
            "adds_before_first_run": adds_before,
            "adds_after_first_run": adds_after,
            "runs": [a.get("node") or a.get("path") or "?" for a in runs],
            "node_runs": node_runs,
            "checks": checks, "ok": ok,
            "final_reply": (last or {}).get("content", "")[:400],
        }
        Path(f"/tmp/sorcery-step-{args.label}.json").write_text(
            json.dumps(summary, indent=2, default=str))

    print(f"\n== stepwise[{args.label}] {'PASS' if ok else 'FAIL'} "
          f"wall={wall:.0f}s ==")
    print(f"  tool_calls={dict(tool_calls)}")
    print(f"  adds before first run={adds_before}  "
          f"adds after={adds_after}")
    print(f"  node_runs: {node_runs}")
    for k, v in checks.items():
        print(f"  [{'x' if v else ' '}] {k}")
    print(f"  final: {summary['final_reply'][:220]!r}")
    return 0 if ok else 1


def _watch(c, sid: str, seen: dict, stop: threading.Event) -> None:
    while not stop.is_set():
        try:
            rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        except Exception:
            rows = []
        now = time.monotonic()
        for r in rows:
            seen.setdefault(r["id"], (now, r))
        time.sleep(0.1)


if __name__ == "__main__":
    sys.exit(main())
