# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Live agent benchmark — one fixed 'build a pipeline' prompt against a
real Z.ai model, measuring what makes the agent slow.

    SORCERY_ZAI_API_KEY=... python tests/agent/live_build.py --label before
    SORCERY_ZAI_API_KEY=... python tests/agent/live_build.py --label after

The key is read from the environment only — never printed or stored.
Everything runs in a tmp data dir; installed nodes are COPIED read-only
from a real user db (BENCH_NODES_DB, default: the user db with the most
custom_nodes) so search results are realistically large.

Output: a summary table + /tmp/sorcery-bench-<label>.json (per-step
timings, tool counts, prompt tokens, final canvas shape) for diffing.
"""

import argparse
import glob
import json
import os
import sqlite3
import sys
import tempfile
import threading
import time
from collections import Counter
from pathlib import Path
from _auth_util import login_as as _login  # noqa: E402

MODEL = os.environ.get("BENCH_MODEL", "zai:glm-5.3-flash")
PROMPT = os.environ.get("BENCH_PROMPT") or (
    "Build a new runbook called admet_screen.runbook in workspace {ws}. "
    "It should take a SMILES string as input, compute molecular "
    "descriptors and ADMET predictions with the installed nodes, and "
    "flag the molecule against the ADMET results. Use existing nodes "
    "from the catalog; write a script node only if nothing fits."
    "{tail}"
)
# the run-free variant isolates BUILD speed (no env provisioning or
# debugging in a throwaway data dir); BENCH_RUN=1 keeps the open-ended one
TAIL = "" if os.environ.get("BENCH_RUN") else (
    " Only build the canvas — do not run it.")
DEADLINE = float(os.environ.get("BENCH_DEADLINE", "300"))

_BACKEND = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_BACKEND))
sys.path.insert(0, str(_BACKEND / "tests"))


def _real_nodes() -> dict:
    """custom_nodes setting from the richest real user db (read-only)."""
    explicit = os.environ.get("BENCH_NODES_DB")
    dbs = [explicit] if explicit else glob.glob(
        os.path.expanduser("~/.sorcery/users/*/db.sqlite"))
    best: dict = {}
    for d in dbs:
        try:
            c = sqlite3.connect(f"file:{d}?mode=ro", uri=True)
            row = c.execute(
                "select value from settings where key='custom_nodes'"
            ).fetchone()
            obj = json.loads(row[0]) if row else {}
            if isinstance(obj, dict) and len(obj) > len(best):
                best = obj
        except Exception:
            continue
    return best


def _watch(c, sid: str, seen: dict, stop: threading.Event) -> None:
    """Record the wall-clock moment each transcript row first appears."""
    while not stop.is_set():
        try:
            rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        except Exception:
            rows = []
        now = time.monotonic()
        for r in rows:
            seen.setdefault(r["id"], (now, r))
        time.sleep(0.1)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", default="run")
    args = ap.parse_args()

    if not (os.environ.get("SORCERY_ZAI_API_KEY")
            or os.environ.get("ZAI_API_KEY")):
        print("set SORCERY_ZAI_API_KEY (env only — never a file)")
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="sorcery-bench-"))
    os.environ["SORCERY_DATA_DIR"] = str(tmp / "data")

    from fastapi.testclient import TestClient
    from app.main import app

    with TestClient(app) as c:
        user = c.app.state.users.create("root", "root-password-1",
                                        is_admin=True)
        login = _login(c, "root").json()
        c.headers["Authorization"] = f"Bearer {login['token']}"
        uid = login["user"]["id"]

        nodes = _real_nodes()
        c.app.state.user_ctx.store_for(uid).set_setting(
            "custom_nodes", nodes)
        home = getattr(c.app.state.users.get(uid), "home_dir", None)
        ws = c.app.state.user_ctx.workspaces_for(uid, home).list()
        ws_id = ws[0].id
        c.patch("/api/agent/flags", json={"permission_mode": "archmage"})
        s = c.post("/api/agent/sessions",
                   json={"title": "bench", "model": MODEL}).json()
        sid = s["id"]

        seen: dict = {}
        stop = threading.Event()
        threading.Thread(target=_watch, args=(c, sid, seen, stop),
                         daemon=True).start()

        t0 = time.monotonic()
        text = (PROMPT.format(ws=ws_id, tail=TAIL)
                if not os.environ.get("BENCH_PROMPT")
                else PROMPT.replace("{ws}", ws_id))
        c.post(f"/api/agent/sessions/{sid}/messages", json={"content": text})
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
        by_id = {r["id"]: r for r in rows}
        ordered = sorted(seen.items(), key=lambda kv: kv[1][0])

        tool_calls = Counter()
        steps, prev = [], t0
        for rid, (ts, r) in ordered:
            if r["role"] == "assistant":
                u = (r.get("meta") or {}).get("usage") or {}
                names = [t["function"]["name"] for t in
                         (r.get("tool_calls") or [])]
                steps.append({
                    "t": round(ts - t0, 1),
                    "since_prev": round(ts - prev, 1),
                    "prompt_tokens": u.get("prompt_tokens"),
                    "calls": names,
                    "thinking_s": (r.get("meta") or {}).get(
                        "thinking_secs"),
                    "timing": (r.get("meta") or {}).get("timing"),
                })
                prev = ts
                tool_calls.update(names)
            elif r["role"] == "tool":
                prev = max(prev, ts)
        tool_rows = [r for r in rows if r["role"] == "tool"]
        tool_chars = sum(len(r.get("content") or "") for r in tool_rows)
        db_calls = Counter()
        for r in rows:
            for t in (r.get("tool_calls") or []):
                if t["function"]["name"] == "db_query":
                    a = t["function"].get("arguments") or {}
                    if isinstance(a, str):
                        try:
                            a = json.loads(a)
                        except Exception:
                            a = {}
                    db_calls[f"{a.get('db')}.{a.get('operation')}"] += 1
        errors = 0
        err_log = []
        names = {}
        for r in rows:
            for t in (r.get("tool_calls") or []):
                names[t.get("id")] = t["function"]["name"]
        for r in tool_rows:
            body = r.get("content") or ""
            if '"ok": false' in body[:60]:
                errors += 1
                nm = names.get((r.get("meta") or {}).get("call_id"), "?")
                err_log.append(f"{nm}: {body[:230]}")

        shape = {}
        try:
            p = None
            for f in glob.glob(str(tmp / "data" / "**" / "admet_screen.runbook"),
                               recursive=True):
                p = f
            if p:
                doc = json.loads(Path(p).read_text())
                ns = doc.get("nodes") or []
                shape = {
                    "nodes": len(ns), "edges": len(doc.get("edges") or []),
                    "data_nodes": sum(1 for n in ns
                                      if str(n.get("ref", "")).startswith(
                                          "sys:data:")),
                    "script_nodes": sum(1 for n in ns
                                        if str(n.get("ref", "")).startswith(
                                            "sys:script:")),
                    "custom_nodes": sum(1 for n in ns
                                        if str(n.get("ref", "")).startswith(
                                            "custom:")),
                }
        except Exception as e:
            shape = {"error": str(e)}

        last = next((r for r in reversed(rows)
                     if r["role"] == "assistant"
                     and (r.get("content") or "").strip()), None)
        summary = {
            "label": args.label, "model": MODEL,
            "installed_nodes": len(nodes),
            "wall_s": round(wall, 1), "timed_out": timed_out,
            "assistant_steps": len(steps),
            "tool_calls": dict(tool_calls),
            "db_query_ops": dict(db_calls),
            "tool_errors": errors,
            "tool_result_chars_total": tool_chars,
            "prompt_tokens_by_step": [s["prompt_tokens"] for s in steps],
            "canvas": shape,
            "errors": err_log,
            "final_reply": (last or {}).get("content", "")[:300],
            "steps": steps,
        }
        out = Path(f"/tmp/sorcery-bench-{args.label}.json")
        out.write_text(json.dumps(summary, indent=2))

    print(f"\n== bench[{args.label}] model={MODEL} "
          f"installed_nodes={summary['installed_nodes']} ==")
    for k in ("wall_s", "timed_out", "assistant_steps", "tool_calls",
              "db_query_ops", "tool_errors", "tool_result_chars_total",
              "prompt_tokens_by_step", "canvas"):
        print(f"  {k:26} {summary[k]}")
    for e in summary["errors"][:8]:
        print("  ERR", e[:200])
    print(f"  final: {summary['final_reply'][:160]!r}")
    print(f"  full detail: {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
