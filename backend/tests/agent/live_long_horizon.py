# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Long-horizon live check — a multi-step task (~20 tool calls across
~10 model steps) against a real provider, asserting the event contract
holds for the WHOLE run, not just the first calls:

- every tool_start has a tool completion, in order
- every completion carries ok + duration_ms
- no orphan tool_calls in the persisted transcript
- usage/steps metadata grows and lands on the final reply
- the turn settles (running_sessions empty) with a real reply

    SORCERY_ZAI_API_KEY=... uv run python tests/agent/live_long_horizon.py
"""

import os
import sys
import tempfile
import threading
import time
from pathlib import Path
from _auth_util import login_as as _login  # noqa: E402

MODEL = os.environ.get("SORCERY_LIVE_MODEL", "zai:glm-5.3-flash")
TURN_DEADLINE = 420

_BACKEND = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_BACKEND))

PASS = 0
FAIL = 0


def check(name: str, cond: bool, detail: str = "") -> bool:
    global PASS, FAIL
    ok = bool(cond)
    PASS += ok
    FAIL += (not ok)
    print(f"  {'PASS' if ok else 'FAIL'}  {name}"
          + (f" — {detail}" if detail else ""))
    return ok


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

    def of(self, type_: str, sid: str | None = None) -> list[dict]:
        return [e["data"] for e in self.events
                if e["type"] == type_
                and (not sid
                     or (e.get("data") or {}).get("session_id") == sid)]


def main() -> int:
    if not os.environ.get("SORCERY_ZAI_API_KEY"):
        print("SORCERY_ZAI_API_KEY not set — nothing to test")
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="sorcery-horizon-"))
    os.environ["SORCERY_DATA_DIR"] = str(tmp / "data")

    from fastapi.testclient import TestClient
    from app.main import app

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
        s = c.post("/api/agent/sessions",
                   json={"title": "horizon", "model": MODEL}).json()
        sid = s["id"]

        print("== long horizon: ~20 tool calls across many steps ==")
        t0 = time.time()
        r = c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": (
                "Do this checklist EXACTLY, one tool call at a time, "
                "no batching:\n"
                "1. agent_op todo add: 'write five files'\n"
                f"2. file_op write lh_1.txt in workspace {ws_id} "
                "content 'one'\n"
                f"3. file_op write lh_2.txt in workspace {ws_id} "
                "content 'two'\n"
                f"4. file_op write lh_3.txt in workspace {ws_id} "
                "content 'three'\n"
                f"5. file_op write lh_4.txt in workspace {ws_id} "
                "content 'four'\n"
                f"6. file_op write lh_5.txt in workspace {ws_id} "
                "content 'five'\n"
                f"7. file_op ls on workspace {ws_id}\n"
                f"8. file_op read lh_3.txt in workspace {ws_id}\n"
                f"9. file_op read lh_5.txt in workspace {ws_id}\n"
                "10. agent_op todo mark item 1 done\n"
                "11. file_op write lh_report.txt in workspace "
                f"{ws_id} with a one-line summary of what you found\n"
                "Then reply 'horizon done' plus the summary.")})
        uid = r.json()["user"]["id"]

        deadline = time.time() + TURN_DEADLINE
        row = None
        while time.time() < deadline:
            rows = c.get(
                f"/api/agent/sessions/{sid}").json()["messages"]
            asst = [m for m in rows
                    if m["id"] > uid and m["role"] == "assistant"
                    and (m.get("content") or "").strip()]
            if asst and sid not in runner.running_sessions():
                row = asst[-1]
                break
            time.sleep(1)
        elapsed = time.time() - t0

        check("long turn settled with a reply", row is not None,
              f"{elapsed:.0f}s — {(row or {}).get('content', '')[:70]}")

        starts = tap.of("agent.tool_start", sid)
        tools = tap.of("agent.tool", sid)
        check("many tool calls ran", len(starts) >= 10,
              f"{len(starts)} starts / {len(tools)} completions")
        start_ids = {e["call_id"] for e in starts}
        done_ids = {e.get("call_id") for e in tools}
        check("every start completed — no orphans mid-run",
              start_ids <= done_ids,
              f"missing: {sorted(start_ids - done_ids)[:5]}")
        check("all completions carry ok+duration_ms",
              all("ok" in e and "duration_ms" in e for e in tools))
        failed = [e for e in tools if e.get("ok") is False]
        check("no tool failures", not failed,
              f"{[(e.get('name'), str(e.get('error'))[:60])
                  for e in failed][:3]}")
        retries = tap.of("agent.retry", sid)
        print(f"      retries seen: {len(retries)}"
              + (f" — {retries[0].get('reason', '')[:60]}"
                 if retries else ""))

        # ordering: start strictly before its completion, per call
        seq = [(e["type"], (e["data"] or {}).get("call_id"))
               for e in tap.events
               if e["type"] in ("agent.tool_start", "agent.tool")
               and (e["data"] or {}).get("session_id") == sid]
        ordered = all(
            seq.index(("agent.tool_start", cid))
            < seq.index(("agent.tool", cid))
            for cid in start_ids & done_ids)
        check("start precedes completion across the run", ordered)

        rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        answered = {m.get("meta", {}).get("call_id")
                    for m in rows if m["role"] == "tool"}
        orphans = [c2["id"] for m in rows
                   for c2 in (m.get("tool_calls") or [])
                   if c2.get("id") and c2["id"] not in answered]
        check("persisted transcript has no orphan calls",
              not orphans, f"{orphans[:3]}")

        usage = ((row or {}).get("meta") or {}).get("usage") or {}
        steps = ((row or {}).get("meta") or {}).get("steps")
        check("usage + steps metadata on final reply",
              bool(usage.get("prompt_tokens")) and steps is not None,
              f"prompt={usage.get('prompt_tokens')} steps={steps}")
        print(f"      context: {usage.get('prompt_tokens')} prompt "
              f"tokens, {steps} tool steps, {elapsed:.0f}s elapsed")

        review_events = tap.of("agent.review", sid)
        pending = c.get(
            f"/api/agent/sessions/{sid}/reviews").json()["pending"]
        check("review queue tracked the writes",
              len(review_events) >= 1 and len(pending) >= 5,
              f"{len(pending)} pending")

        tap.alive = False
        print(f"\n{PASS} passed, {FAIL} failed")
        return 1 if FAIL else 0


if __name__ == "__main__":
    raise SystemExit(main())
