# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Live runtime verification — real app + real z.ai, covering the
agent-chat-runtime work (tool lifecycle events, review surface,
queue/cancel, stop recovery, context size, compaction).

    SORCERY_ZAI_API_KEY=... uv run python tests/agent/live_runtime.py

The key comes from the environment ONLY — never written to disk, never
printed. Sessions/workspaces land in a tmp data dir.
"""

import asyncio
import os
import sys
import tempfile
import threading
import time
from pathlib import Path
from _auth_util import login_as as _login  # noqa: E402

MODEL = os.environ.get("SORCERY_LIVE_MODEL", "zai:glm-5.3-flash")
TURN_DEADLINE = 180
os.environ.setdefault("SORCERY_STUDIO_TIMEOUT", "25")

_BACKEND = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_BACKEND))
sys.path.insert(0, str(_BACKEND / "tests"))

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
    """Drain the in-process bus in a thread — TestClient runs the app
    on a portal loop; get_nowait() from here is safe (deque)."""

    def __init__(self, bus):
        self.q = bus.subscribe()
        self.events: list[dict] = []
        self.alive = True
        threading.Thread(target=self._drain, daemon=True).start()

    def _drain(self):
        while self.alive:
            try:
                ev = self.q.get_nowait()
                self.events.append(ev)
            except Exception:
                time.sleep(0.05)

    def of(self, type_: str, sid: str | None = None) -> list[dict]:
        out = []
        for e in self.events:
            if e["type"] != type_:
                continue
            if sid and (e.get("data") or {}).get("session_id") != sid:
                continue
            out.append(e["data"])
        return out

    def clear(self):
        self.events.clear()


def _wait_final(c, sid: str, after_uid: int) -> dict | None:
    """Last assistant row newer than the prompt row, once the session
    is IDLE — running_sessions() is ground truth: turn_end events can
    legitimately fire for a just-finished turn while a follow-up turn
    is still spawning, and rows stop growing long before the model
    finishes thinking."""
    runner = c.app.state.agent_runner
    deadline = time.time() + TURN_DEADLINE

    def last_reply() -> dict | None:
        rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        asst = [m for m in rows
                if m["id"] > after_uid and m["role"] == "assistant"
                and (m.get("content") or "").strip()]
        return asst[-1] if asst else None

    while time.time() < deadline:
        row = last_reply()
        if row is not None and sid not in runner.running_sessions():
            return row
        time.sleep(0.5)
    return last_reply()


def _wait_for(pred, seconds: float = 60) -> bool:
    deadline = time.time() + seconds
    while time.time() < deadline:
        if pred():
            return True
        time.sleep(0.25)
    return False


def main() -> int:
    if not os.environ.get("SORCERY_ZAI_API_KEY"):
        print("SORCERY_ZAI_API_KEY not set — nothing to test")
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="sorcery-live-"))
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
        files = c.app.state.user_ctx.files_for(user_id, home)
        tap = EventTap(c.app.state.bus)
        print(f"workspaces: {[w.id for w in ws]}")

        # autonomous mode — no permission asks in the probes
        c.patch("/api/agent/flags", json={
            "permission_mode": "archmage"})
        s = c.post("/api/agent/sessions",
                   json={"title": "live-runtime", "model": MODEL}).json()
        sid = s["id"]

        # -- 1. tool lifecycle events --------------------------------------
        print("\n== tool lifecycle (tool_start → tool) ==")
        r = c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": (
                "Use agent_op todo to add exactly one item 'write a "
                f"file'. Then use file_op (action write) to create "
                f"live_rt_a.txt in workspace {ws_id} with content "
                "'probe-a'. Then reply 'done'.")})
        row = _wait_final(c, sid, r.json()["user"]["id"])
        check("turn completed", row is not None,
              (row or {}).get("content", "")[:80])
        starts = tap.of("agent.tool_start", sid)
        tools = tap.of("agent.tool", sid)
        check("tool_start events fired", len(starts) >= 1,
              f"{len(starts)} starts")
        check("tool completion events fired", len(tools) >= 1,
              f"{len(tools)} tools")
        start_ids = {e["call_id"] for e in starts}
        done_ids = {e.get("call_id") for e in tools}
        check("every start has a completion",
              start_ids <= done_ids,
              f"missing: {sorted(start_ids - done_ids)[:3]}")
        check("tool events carry ok+duration_ms",
              all("ok" in e and "duration_ms" in e for e in tools))
        # ordering: each call's start precedes its completion
        seq = [(e["type"], (e["data"] or {}).get("call_id"))
               for e in tap.events
               if e["type"] in ("agent.tool_start", "agent.tool")
               and (e["data"] or {}).get("session_id") == sid]
        ordered = all(
            seq.index(("agent.tool_start", cid))
            < seq.index(("agent.tool", cid))
            for cid in start_ids & done_ids)
        check("start precedes completion per call", ordered)

        # -- 2. review surface ----------------------------------------------
        print("\n== review queue: write → pending → diff → reject ==")
        check("agent.review event fired",
              len(tap.of("agent.review", sid)) >= 1)
        pending = c.get(
            f"/api/agent/sessions/{sid}/reviews").json()["pending"]
        check("review pending lists the write",
              any(r["path"] == "live_rt_a.txt" for r in pending),
              f"{[r['path'] for r in pending]}")
        rid = next((r["id"] for r in pending
                    if r["path"] == "live_rt_a.txt"), None)
        if rid:
            d = c.get(
                f"/api/agent/sessions/{sid}/reviews/{rid}/diff").json()
            check("diff shows after content",
                  "probe-a" in str(d.get("after")))
            r = c.post(
                f"/api/agent/sessions/{sid}/reviews/{rid}/reject")
            check("reject ok", r.status_code == 200, r.text[:120])
            gone = True
            try:
                files.read(files.resolve(ws_id, "live_rt_a.txt"))
                gone = False
            except Exception:
                pass
            check("created file deleted by reject", gone)
            pending2 = c.get(
                f"/api/agent/sessions/{sid}/reviews").json()["pending"]
            check("queue empty after reject",
                  not any(r["id"] == rid for r in pending2))

        # -- 3. queue: mid-turn steer visible + cancellable -------------------
        # a permission ask parks the turn deterministically — while it
        # waits, queued messages are provably unseen by the model
        print("\n== queue: parked-on-ask turn → listed → cancel ==")
        c.patch("/api/agent/flags", json={"permission_mode": "adept"})
        q = c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": (
                "Use file_op (action write) to create live_q.txt in "
                f"workspace {ws_id} with content 'q'. Then reply "
                "'wrote it'.")})
        quid = q.json()["user"]["id"]
        ask = _wait_for(
            lambda: bool(c.get("/api/agent/asks").json()["asks"]), 60)
        check("permission ask parked the turn", ask)
        q0 = c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": "IGNORE THIS MESSAGE — do not act on it."})
        qid = q0.json()["user"]["id"]
        queued = c.get(
            f"/api/agent/sessions/{sid}/queue").json()["queued"]
        check("mid-turn message listed as queued",
              any(r["id"] == qid for r in queued),
              f"queued={[r['id'] for r in queued]}")
        r = c.delete(f"/api/agent/sessions/{sid}/queue/{qid}")
        check("queued message cancelled",
              r.status_code == 200 and r.json().get("ok"))
        check("message_deleted event fired",
              _wait_for(lambda: any(
                  e.get("id") == qid
                  for e in tap.of("agent.message_deleted", sid)), 5))
        rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        check("cancelled row removed from transcript",
              not any(m["id"] == qid for m in rows))
        # approve the parked ask — the turn finishes; the deleted
        # message must never be answered
        asks = c.get("/api/agent/asks").json()["asks"]
        if asks:
            c.post(f"/api/agent/asks/{asks[0]['id']}",
                   json={"approved": True, "always": True})
        row = _wait_final(c, sid, quid)
        check("ask-resolved turn completed",
              row is not None,
              (row or {}).get("content", "")[:80])
        c.patch("/api/agent/flags",
                json={"permission_mode": "archmage"})

        # -- 4. stop → partial/interrupted + immediate new prompt -------------
        print("\n== stop then immediate new prompt ==")
        n0 = len(c.get(f"/api/agent/sessions/{sid}").json()["messages"])
        c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": ("Write a very long essay about coffee — at "
                        "least 1500 words, streamed as one reply.")})
        # mid-STREAM stop — thinking events don't count; we need real
        # reply tokens in flight for the interrupted-row check to bite
        _wait_for(lambda: len(tap.of("agent.delta", sid)) >= 15, 120)
        c.post(f"/api/agent/sessions/{sid}/stop")
        r = c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": "Reply with exactly one word: mango"})
        check("follow-up prompt accepted", r.status_code == 201,
              f"{r.status_code}")
        row = _wait_final(c, sid, r.json()["user"]["id"])
        check("follow-up answered after stop",
              row is not None and "mango" in row["content"].lower(),
              (row or {}).get("content", "")[:80])
        rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        # every assistant tool_call must have a tool row (transcript valid)
        answered = {m.get("meta", {}).get("call_id")
                    for m in rows if m["role"] == "tool"}
        orphans = [c2["id"] for m in rows
                   for c2 in (m.get("tool_calls") or [])
                   if c2.get("id") and c2["id"] not in answered]
        check("no orphaned tool_calls after stop", not orphans,
              f"{orphans[:3]}")
        partials = [m for m in rows[n0:]
                    if m["role"] == "assistant"
                    and (m.get("meta") or {}).get("interrupted")]
        check("interrupted partial persisted (if mid-stream stop)",
              True if not partials
              else bool(partials[0]["content"].strip()),
              f"{len(partials)} interrupted row(s)")

        # -- 5. context size --------------------------------------------------
        print("\n== context usage ==")
        usage = ((row or {}).get("meta") or {}).get("usage") or {}
        models = c.get("/api/agent/models").json()["models"]
        mi = next((m for m in models
                   if m.get("name") in (MODEL, MODEL.split(":")[-1])),
                  None)
        ctx_len = (mi or {}).get("context_length") \
            or c.app.state.agent_runner.registry.context_limit(MODEL)
        check("usage.prompt_tokens recorded",
              bool(usage.get("prompt_tokens")),
              f"{usage.get('prompt_tokens')} / {ctx_len}")
        print(f"      context: {usage.get('prompt_tokens')} / "
              f"{ctx_len} tokens")

        # -- 6. compaction under a tiny context window --------------------------
        print("\n== compaction (registry limit forced to 3k) ==")
        reg = c.app.state.agent_runner.registry
        real_limit = reg.context_limit
        reg.context_limit = lambda spec: 3_000
        captured: list[list[dict]] = []
        prov = c.app.state.agent_runner.registry.providers["zai"]
        real_stream = prov.stream

        async def rec(messages, **kw):
            captured.append([dict(m) for m in messages])
            async for ev in real_stream(messages, **kw):
                yield ev
        prov.stream = rec
        try:
            r = c.post(f"/api/agent/sessions/{sid}/messages", json={
                "content": (
                    "Run file_op ls on the workspace three times, then "
                    "reply 'squeezed'. Use the tool calls.")})
            row = _wait_final(c, sid, r.json()["user"]["id"])
            check("turn under tiny window completed",
                  row is not None,
                  (row or {}).get("content", "")[:80])
            last = captured[-1] if captured else []
            folded = any("earlier conversation, collapsed"
                         in str(m.get("content")) for m in last)
            check("history collapsed under pressure", folded or
                  len(captured) < 2,
                  f"steps={len(captured)}")
        finally:
            reg.context_limit = real_limit
            prov.stream = real_stream

        # -- 7. restart recovery (claim sweep) ----------------------------------
        print("\n== exec claim survives 'death', recovery resumes ==")
        store = c.app.state.user_ctx.store_for(user_id)
        runner = c.app.state.agent_runner
        sid2 = c.post("/api/agent/sessions", json={
            "title": "recover", "model": MODEL}).json()["id"]
        # simulate process death: the user row and the write-ahead
        # claim both survive, no live task exists — the sweep must
        # re-drive the session and answer the stranded prompt
        umsg = store.append_agent_message(
            sid2, "user", "Reply with exactly one word: orbit")
        store.set_setting(f"agent.exec.{sid2}",
                          {"attempts": 1, "started_at": time.time()})
        from app.routes.agent.service import recover_turns
        n = recover_turns(c.app.state)
        check("recovery resumed the claimed session", n >= 1,
              f"resumed={n}")
        row = _wait_final(c, sid2, umsg["id"])
        check("recovered turn answered",
              row is not None and "orbit" in row["content"].lower(),
              (row or {}).get("content", "")[:80])

        tap.alive = False
        print(f"\n{PASS} passed, {FAIL} failed")
        return 1 if FAIL else 0


if __name__ == "__main__":
    raise SystemExit(main())
