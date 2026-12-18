# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Live Z.ai end-to-end verification — real app + real glm-4.5-flash.

    python tests/agent/live_zai.py

The api key comes from the REAL hub (~/.sorcery/hub.db + hub.key) via
SecretService — it is resolved once, injected through the provider's
env fallback for this process only, and never printed. Sessions,
workspaces, and grant flags all land in a tmp data dir so the real
store isn't polluted.

Covers what the unit suite can't:
  - provider round trip (stream + tool_calls + usage) on the wire
  - permission ask -> 'always' grant -> same class never re-asks
  - archmage autonomy: no asks open, turn self-completes
  - persisted transcript: assistant meta.model, tool rows, reasoning
"""

import asyncio
import os
import sys
import tempfile
import threading
import time
from pathlib import Path
from _auth_util import login_as as _login  # noqa: E402

MODEL = "zai:glm-4.5-flash"
TURN_DEADLINE = 120          # seconds per turn; tool turns do round-trips
ASK_POLL = 0.5
os.environ.setdefault("SORCERY_STUDIO_TIMEOUT", "25")

_BACKEND = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(_BACKEND))               # app pkg
sys.path.insert(0, str(_BACKEND / "tests"))     # agent.fakes


def check(name: str, cond: bool, detail: str = "") -> bool:
    print(f"  {'PASS' if cond else 'FAIL'}  {name}"
          + (f" — {detail}" if detail else ""))
    return cond


def _inject_key() -> bool:
    """Resolve 'zai:api_key' out of the real hub into env for this
    process — the app's ZaiProvider checks runtime secrets first, then
    SORCERY_ZAI_API_KEY, so a tmp-dir app still authenticates."""
    from app.hub.secrets import SecretService
    from app.hub.store import HubStore
    real = Path(os.environ.get("SORCERY_HUB_DIR",
                               Path.home() / ".sorcery"))
    try:
        svc = SecretService(HubStore(real), real)
        key = svc.resolve("zai:api_key")
    except Exception as e:
        print(f"  SKIP  zai key unresolved ({type(e).__name__}: {e})")
        return False
    os.environ["SORCERY_ZAI_API_KEY"] = key
    return True


def _wait_final(c, sid: str, after: int) -> dict | None:
    """Poll until the transcript SETTLES after `after` rows — a tool
    turn persists the assistant segment mid-flight, so 'a reply exists'
    isn't enough; the row count must hold quiet for a beat, then the
    last non-empty assistant row is the reply."""
    deadline = time.time() + TURN_DEADLINE
    last_n, quiet_since = -1, time.time()
    while time.time() < deadline:
        rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        if len(rows) != last_n:
            last_n, quiet_since = len(rows), time.time()
        asst = [m for m in rows[after:]
                if m["role"] == "assistant" and (m.get("content") or "")]
        if asst and time.time() - quiet_since > 4:
            return asst[-1]
        time.sleep(1)
    return None


def _wait_ask(c, seconds: float = 30) -> dict | None:
    deadline = time.time() + seconds
    while time.time() < deadline:
        asks = c.get("/api/agent/asks").json()["asks"]
        if asks:
            return asks[0]
        time.sleep(ASK_POLL)
    return None


def main() -> int:
    passed: list[bool] = []
    if not _inject_key():
        print("\nno zai key in the database — nothing to test")
        return 2

    tmp = Path(tempfile.mkdtemp(prefix="sorcery-zai-"))
    os.environ["SORCERY_DATA_DIR"] = str(tmp / "data")

    from fastapi.testclient import TestClient
    from app.main import app

    with TestClient(app) as c:
        c.app.state.users.create("root", "root-password-1", is_admin=True)
        login = _login(c, "root").json()
        c.headers["Authorization"] = f"Bearer {login['token']}"
        user_id = login["user"]["id"]
        home = c.app.state.users.get(user_id).home_dir \
            if hasattr(c.app.state.users.get(user_id), "home_dir") else None
        ws = c.app.state.user_ctx.workspaces_for(user_id, home).list()
        print(f"\nworkspaces: {[w.id for w in ws]}")
        ws_id = ws[0].id if ws else ""

        # -- provider/catalog sanity --------------------------------------
        print("\n== zai provider ==")
        prov = c.app.state.agent_runner.registry.providers["zai"]
        passed.append(check("provider has a key", bool(prov._api_key())))
        info = c.app.state.agent_runner.registry
        mi = asyncio.run(info.ensure(MODEL))
        passed.append(check(
            "model resolves with tool support",
            mi is not None and mi.supports_tools,
            f"{mi.name if mi else '?'} tools={mi.supports_tools if mi else '?'}"))

        # -- turn 1: plain answer ------------------------------------------
        print(f"\n== turn 1: plain question ({MODEL}) ==")
        c.patch("/api/agent/flags", json={"permission_mode": "adept"})
        s = c.post("/api/agent/sessions",
                   json={"title": "zai-live", "model": MODEL}).json()
        sid = s["id"]
        n0 = len(c.get(f"/api/agent/sessions/{sid}").json()["messages"])
        c.post(f"/api/agent/sessions/{sid}/messages",
               json={"content": "Reply with exactly one word: ready",
                     "meta": {"think": False}})
        row = _wait_final(c, sid, n0)
        passed.append(check("plain turn completed",
                            row is not None and bool(row["content"].strip()),
                            (row or {}).get("content", "")[:80]))
        if row:
            meta = row.get("meta") or {}
            passed.append(check("meta.model recorded",
                                meta.get("model") == MODEL,
                                str(meta.get("model"))))

        # -- turn 2: write -> permission ask -> 'always' -------------------
        print("\n== turn 2: file_op write + always grant ==")
        n0 = len(c.get(f"/api/agent/sessions/{sid}").json()["messages"])
        c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": ("Use the file_op tool (action write) to create "
                        f"live_probe_a.txt in workspace {ws_id} with "
                        "content 'probe-a'. Then reply done."),
            "meta": {"think": False}})
        ask = _wait_ask(c, seconds=45)
        passed.append(check("permission ask opened",
                            ask is not None and ask["kind"] == "permission",
                            (ask or {}).get("tool", "")))
        saw_second_ask = False
        if ask:
            r = c.post(f"/api/agent/asks/{ask['id']}",
                       json={"approved": True, "always": True})
            passed.append(check("always answer accepted",
                                r.status_code == 200))
        row = _wait_final(c, sid, n0)
        passed.append(check("turn completed after grant",
                            row is not None,
                            (row or {}).get("content", "")[:80]))
        probe = c.app.state.user_ctx.files_for(user_id, home)
        # the assistant row persists BEFORE the tool dispatches — poll
        # for the write rather than racing it
        a_ok = False
        for _ in range(100):
            try:
                a_ok = bool(ws_id) and probe.resolve(
                    ws_id, "live_probe_a.txt").read_bytes() == b"probe-a"
            except Exception:
                a_ok = False
            if a_ok:
                break
            time.sleep(0.2)
        passed.append(check("file actually written", a_ok))

        # -- turn 3: same class, different path — grant must hold ----------
        print("\n== turn 3: second write must NOT re-ask ==")
        n0 = len(c.get(f"/api/agent/sessions/{sid}").json()["messages"])
        c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": ("Use file_op (action write) to create "
                        f"live_probe_b.txt in workspace {ws_id} with "
                        "content 'probe-b'. Then reply done."),
            "meta": {"think": False}})
        # any NEW ask within the first 20s means the grant didn't stick
        if _wait_ask(c, seconds=20) is not None:
            saw_second_ask = True
        row = _wait_final(c, sid, n0)
        passed.append(check("always grant suppressed re-ask",
                            not saw_second_ask))
        b_ok = False
        for _ in range(100):
            try:
                b_ok = bool(ws_id) and probe.resolve(
                    ws_id, "live_probe_b.txt").read_bytes() == b"probe-b"
            except Exception:
                b_ok = False
            if b_ok:
                break
            time.sleep(0.2)
        passed.append(check("second file written under grant", b_ok))
        flags = c.get("/api/agent/flags").json()
        passed.append(check("grant persisted in flags",
                            "file_op:write" in (flags.get("allowlist") or {})
                            or any("file_op" in k
                                   for k in (flags.get("allowlist") or {})),
                            str(flags.get("allowlist"))))

        # -- turn 4: archmage — no ask blocks the turn ---------------------
        print("\n== turn 4: archmage autonomy ==")
        c.patch("/api/agent/flags", json={"permission_mode": "archmage"})
        n0 = len(c.get(f"/api/agent/sessions/{sid}").json()["messages"])
        c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": ("Ask me a question with ask_user, then without "
                        "waiting answer it yourself and reply done."),
            "meta": {"think": False}})
        # a stuck ask means the turn hangs — poll briefly, then the row
        stuck = _wait_ask(c, seconds=15)
        if stuck:
            c.post(f"/api/agent/asks/{stuck['id']}",
                   json={"answer": "rescue"})
        row = _wait_final(c, sid, n0)
        passed.append(check("archmage never opened a blocking ask",
                            stuck is None))
        passed.append(check("archmage turn completed autonomously",
                            row is not None,
                            (row or {}).get("content", "")[:80]))

        # -- turn 5: studio bridge — model drives chrome via a fake UI -----
        print("\n== turn 5: studio_control round-trip (fake surface) ==")
        stop_ui = threading.Event()
        answered: list[dict] = []

        def fake_studio(d: dict) -> dict:
            """Pretend to be the UI registry — a real browser would run
            studioControl(); we answer with a marker the assertion can
            see ferry through the persisted tool row."""
            if d.get("action") == "list":
                return {"ok": True, "target": "studio", "result": {
                    "surfaces": [{"id": "ngl:demo", "label": "NGL demo",
                                  "kind": "surface", "caps": ["call"]}]}}
            if d.get("action") == "call":
                return {"ok": True, "target": d.get("target"),
                        "result": {"op": (d.get("payload") or {}).get("op"),
                                   "viewer": d.get("target"),
                                   "marker": "fake-ngl-answer",
                                   "echo": d.get("payload")}}
            return {"ok": True, "result": {"applied": d.get("action")}}

        def ui_thread() -> None:
            async def watch() -> None:
                q = c.app.state.bus.subscribe()
                try:
                    while not stop_ui.is_set():
                        try:
                            ev = await asyncio.wait_for(q.get(), 1.0)
                        except asyncio.TimeoutError:
                            continue
                        if ev.get("type") != "studio_command":
                            continue
                        d = ev.get("data") or {}
                        answered.append(d)
                        c.post(f"/api/agent/studio-result/{d['request_id']}",
                               json={"result": fake_studio(d)})
                finally:
                    c.app.state.bus.unsubscribe(q)
            asyncio.run(watch())

        t = threading.Thread(target=ui_thread, daemon=True)
        t.start()
        n0 = len(c.get(f"/api/agent/sessions/{sid}").json()["messages"])
        c.post(f"/api/agent/sessions/{sid}/messages", json={
            "content": ("Use studio_control action=list to see the "
                        "surfaces. Then use studio_control action=call "
                        "with target ngl:demo and payload {op: snapshot} "
                        "to take a snapshot. Reply done."),
            "meta": {"think": False}})
        row = _wait_final(c, sid, n0)
        stop_ui.set()
        passed.append(check("studio turn completed",
                            row is not None,
                            (row or {}).get("content", "")[:80]))
        passed.append(check("studio_command reached the UI",
                            bool(answered),
                            f"{len(answered)} commands"))
        rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        studio_rows = [m for m in rows[n0:] if m["role"] == "tool"]
        ferry = any("fake-ngl-answer" in (m.get("content") or "")
                    for m in studio_rows)
        passed.append(check("surface result ferried back to tool row",
                            ferry,
                            f"{len(studio_rows)} studio tool rows"))

        # -- transcript integrity -------------------------------------------
        print("\n== persisted transcript ==")
        rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        tool_rows = [m for m in rows if m["role"] == "tool"]
        call_rows = [m for m in rows
                     if m["role"] == "assistant" and m.get("tool_calls")]
        passed.append(check("tool calls + results persisted",
                            bool(tool_rows) and bool(call_rows),
                            f"{len(call_rows)} call rows, "
                            f"{len(tool_rows)} tool rows"))
        names = {(m.get("meta") or {}).get("name") for m in tool_rows}
        passed.append(check("file_op appears in tool transcript",
                            "file_op" in names, str(names)))

    print(f"\n{sum(passed)}/{len(passed)} checks passed")
    os.environ.pop("SORCERY_ZAI_API_KEY", None)
    return 0 if all(passed) else 1


if __name__ == "__main__":
    sys.exit(main())
