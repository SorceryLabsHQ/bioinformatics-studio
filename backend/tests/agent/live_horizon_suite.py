# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Multi-task long-horizon suite — runs several varied long tasks
against a real provider and reports per-task metrics for the
opencode head-to-head:

    SORCERY_ZAI_API_KEY=... uv run python tests/agent/live_horizon_suite.py

Each task runs in its own session; we capture elapsed time, model
steps, tool calls, failures, orphans, retries, reviews and usage —
the same metrics the opencode run collects for comparison.
"""

import json
import os
import sys
import tempfile
import threading
import time
from pathlib import Path
from _auth_util import login_as as _login  # noqa: E402

MODEL = os.environ.get("SORCERY_LIVE_MODEL", "zai:glm-5.3-flash")
TURN_DEADLINE = 600

_BACKEND = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_BACKEND))

TASKS: list[dict] = [
    {
        "id": "files",
        "prompt": (
            "Do this checklist one tool call at a time, no batching:\n"
            "1. agent_op todo add: 'write five files'\n"
            "2-6. file_op write lh_1.txt..lh_5.txt in workspace {ws} "
            "with contents 'one'..'five'\n"
            "7. file_op ls on workspace {ws}\n"
            "8-9. file_op read lh_3.txt and lh_5.txt in workspace {ws}\n"
            "10. agent_op todo mark item 1 done\n"
            "11. file_op write lh_report.txt in workspace {ws} with a "
            "one-line summary\n"
            "Then reply 'horizon done' plus the summary."),
    },
    {
        "id": "research",
        "prompt": (
            "Research task — use real tool calls:\n"
            "1. agent_op todo add: 'survey the workspace'\n"
            "2. file_op tree on workspace {ws} (or ls if tree fails)\n"
            "3. file_op read any 3 files you find interesting\n"
            "4. db_query db=state operation=workspaces\n"
            "5. db_query db=nodes operation=search "
            "params={\"q\": \"read\"}\n"
            "6. agent_op todo mark item 1 done\n"
            "7. file_op write survey.txt in workspace {ws} — a short "
            "paragraph on what the workspace contains\n"
            "Then reply 'survey done'."),
    },
    {
        "id": "revise",
        "prompt": (
            "Iterative edit task, one call at a time:\n"
            "1. file_op write counter.txt in workspace {ws} content '0'\n"
            "2. file_op read counter.txt\n"
            "3. file_op write counter.txt content '1'\n"
            "4. file_op read counter.txt\n"
            "5. file_op write counter.txt content '2'\n"
            "6. file_op read counter.txt\n"
            "7. file_op write counter.txt content '3'\n"
            "8. file_op read counter.txt and confirm it says 3\n"
            "9. file_op write done.txt in workspace {ws} content 'ok'\n"
            "Then reply 'counter done'."),
    },
]


class EventTap:
    def __init__(self, bus):
        self.q = bus.subscribe()
        self.events: list[dict] = []
        self.alive = True
        threading.Thread(target=self._drain, daemon=True).start()

    def _drain(self):
        while self.alive:
            try:
                self.events.append(self.q.get_nowait())
            except Exception:
                time.sleep(0.05)

    def of(self, type_: str, sid: str) -> list[dict]:
        return [e["data"] for e in self.events
                if e["type"] == type_
                and (e.get("data") or {}).get("session_id") == sid]


def run_task(c, tap, runner, sid: str, prompt: str) -> dict:
    r = c.post(f"/api/agent/sessions/{sid}/messages",
               json={"content": prompt})
    uid = r.json()["user"]["id"]
    t0 = time.time()
    row = None
    while time.time() - t0 < TURN_DEADLINE:
        rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        asst = [m for m in rows
                if m["id"] > uid and m["role"] == "assistant"
                and (m.get("content") or "").strip()]
        if asst and sid not in runner.running_sessions():
            row = asst[-1]
            break
        time.sleep(1)
    elapsed = time.time() - t0

    rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
    answered = {m.get("meta", {}).get("call_id")
                for m in rows if m["role"] == "tool"}
    orphans = [c2["id"] for m in rows
               for c2 in (m.get("tool_calls") or [])
               if c2.get("id") and c2["id"] not in answered]
    starts = tap.of("agent.tool_start", sid)
    tools = tap.of("agent.tool", sid)
    start_ids = {e["call_id"] for e in starts}
    done_ids = {e.get("call_id") for e in tools}
    usage = ((row or {}).get("meta") or {}).get("usage") or {}
    pending = c.get(
        f"/api/agent/sessions/{sid}/reviews").json()["pending"]
    return {
        "elapsed_s": round(elapsed, 1),
        "reply": (row or {}).get("content", "")[:120] or "(none)",
        "starts": len(starts),
        "completions": len(tools),
        "starts_missing_end": sorted(start_ids - done_ids),
        "tool_failures": sum(1 for e in tools if e.get("ok") is False),
        "orphans": orphans,
        "retries": len(tap.of("agent.retry", sid)),
        "prompt_tokens": usage.get("prompt_tokens"),
        "steps": ((row or {}).get("meta") or {}).get("steps"),
        "reviews_pending": len(pending),
        "settled": row is not None,
    }


def main() -> int:
    if not os.environ.get("SORCERY_ZAI_API_KEY"):
        print("SORCERY_ZAI_API_KEY not set — nothing to test")
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="sorcery-horizon-suite-"))
    os.environ["SORCERY_DATA_DIR"] = str(tmp / "data")

    from fastapi.testclient import TestClient
    from app.main import app

    results: dict[str, dict] = {}
    with TestClient(app) as c:
        c.app.state.users.create("root", "root-password-1", is_admin=True)
        login = _login(c, "root").json()
        c.headers["Authorization"] = f"Bearer {login['token']}"
        user_id = login["user"]["id"]
        u = c.app.state.users.get(user_id)
        home = u.get("home_dir") if isinstance(u, dict) \
            else getattr(u, "home_dir", None)
        ws = c.app.state.user_ctx.workspaces_for(user_id, home).list()
        ws_id = ws[0].id if ws else ""
        tap = EventTap(c.app.state.bus)
        runner = c.app.state.agent_runner

        c.patch("/api/agent/flags", json={"permission_mode": "archmage"})

        for task in TASKS:
            s = c.post("/api/agent/sessions", json={
                "title": f"horizon-{task['id']}",
                "model": MODEL}).json()
            print(f"\n== {task['id']} ==")
            res = run_task(
                c, tap, runner, s["id"],
                task["prompt"].replace("{ws}", ws_id))
            results[task["id"]] = res
            print(json.dumps(res, indent=2))

        tap.alive = False

    print("\n===== SUMMARY =====")
    for tid, res in results.items():
        ok = (res["settled"] and not res["starts_missing_end"]
              and not res["orphans"] and res["tool_failures"] == 0)
        print(f"{'PASS' if ok else 'FAIL'}  {tid}: {res['elapsed_s']}s, "
              f"{res['starts']} calls, {res['steps']} steps, "
              f"{res['prompt_tokens']} prompt tok, "
              f"{res['retries']} retries")
    fails = [t for t, r in results.items()
             if not (r["settled"] and not r["starts_missing_end"]
                     and not r["orphans"] and r["tool_failures"] == 0)]
    print(f"\n{len(results) - len(fails)}/{len(results)} tasks clean")
    out = tmp / "results.json"
    out.write_text(json.dumps(results, indent=2))
    print(f"results: {out}")
    return 1 if fails else 0


if __name__ == "__main__":
    raise SystemExit(main())
