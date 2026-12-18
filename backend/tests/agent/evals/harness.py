# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Eval harness — extracted from live_build.py.

Boots the real app on a throwaway data dir (TestClient), seeds a
catalog (the user's real installed nodes, read-only — or a synthetic
fixture pack), runs one scripted turn per run-spec against a REAL
provider, and collects a transcript record that the checks in
`checks.py` grade deterministically.

Key from SORCERY_ZAI_API_KEY / ZAI_API_KEY env only — never a file
(R31). Not collected by pytest: live calls cost money.
"""

from __future__ import annotations

import glob
import json
import os
import sqlite3
import sys
import tempfile
import threading
import time
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable
from _auth_util import login_as as _login  # noqa: E402

_BACKEND = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(_BACKEND))
sys.path.insert(0, str(_BACKEND / "tests"))

MODEL = os.environ.get("BENCH_MODEL", "zai:glm-5.3-flash")
DEADLINE = float(os.environ.get("EVAL_DEADLINE", "300"))

# result classes (R35): pass | fail | unevaluable{<reason>}
REPLY_MARKERS = {
    "provider_error": ("Model error —",),
    "loop_crash": ("The agent loop hit an internal error",),
    "budget_stop": ("Stopping the turn — I used this turn's budget",),
    "step_limit": ("Stopping the turn — I hit the safety limit",),
}
UNEVALUABLE = {"provider_error", "loop_crash", "budget_stop", "timeout",
               "empty_reply"}

# per-1M-token USD — for the R38 frontier column. Leave 0.0 for models
# we don't price; the column shows tokens, cost stays None rather than
# being invented.
PRICING: dict[str, tuple[float, float]] = {
    # "zai:glm-5.3-flash": (in_per_1m, out_per_1m),
}


def real_nodes() -> dict:
    """custom_nodes from the richest real user db (read-only) — E1/E2
    need a realistically-sized catalog, not a 3-entry fixture."""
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


@dataclass
class RunSpec:
    """One scripted conversation inside a task. Most tasks have one;
    E13 has three persona variants; E10 has a 25-turn script; E16 has a
    mid-turn `steer` posted once `after_steps` assistant rows exist."""
    prompt: str
    name: str = "main"
    doc_glob: str = "*.runbook"
    steer: tuple[int, str] | None = None   # (after assistant steps, text)
    turns: list[str] | None = None        # extra turns after the first


@dataclass
class Transcript:
    """What checks grade. `docs` = parsed .runbook files found under
    the tmp workspace roots after the turn(s) settle."""
    rows: list[dict] = field(default_factory=list)
    step_times: list[dict] = field(default_factory=list)
    tool_calls: Counter = field(default_factory=Counter)
    tool_errors: list[str] = field(default_factory=list)
    # every call's name + args (truncated) — debugging model behavior
    # needs the SENT payload, not just counts
    op_trace: list[dict] = field(default_factory=list)
    db_ops: Counter = field(default_factory=Counter)
    final_reply: str = ""
    docs: dict[str, dict] = field(default_factory=dict)
    wall_s: float = 0.0
    timed_out: bool = False
    prompt_tokens: list[int] = field(default_factory=list)
    env: dict = field(default_factory=dict)
    # classified by classify()
    outcome: str = "fail"            # pass | fail | unevaluable
    reason: str = ""
    checks: list[tuple] = field(default_factory=list)

    @property
    def steps(self) -> int:
        return len(self.step_times)

    @property
    def tool_result_chars(self) -> int:
        return sum(len(r.get("content") or "") for r in self.rows
                   if r.get("role") == "tool")

    def calls(self, name: str, action: str | None = None) -> int:
        n = 0
        for r in self.rows:
            for t in (r.get("tool_calls") or []):
                if t["function"]["name"] != name:
                    continue
                if action is None:
                    n += 1
                    continue
                a = t["function"].get("arguments") or {}
                if isinstance(a, str):
                    try:
                        a = json.loads(a)
                    except Exception:
                        a = {}
                if a.get("action") == action or a.get("op") == action:
                    n += 1
        return n

    def tool_texts(self) -> str:
        return "\n".join(r.get("content") or "" for r in self.rows
                         if r.get("role") == "tool")

    def user_texts(self) -> str:
        return "\n".join(r.get("content") or "" for r in self.rows
                         if r.get("role") == "user")


class EvalEnv:
    """The booted app + helpers tasks use in setup()."""

    def __init__(self) -> None:
        if not (os.environ.get("SORCERY_ZAI_API_KEY")
                or os.environ.get("ZAI_API_KEY")):
            raise SystemExit(
                "set SORCERY_ZAI_API_KEY (env only — never a file)")
        self.tmp = Path(tempfile.mkdtemp(prefix="sorcery-eval-"))
        os.environ["SORCERY_DATA_DIR"] = str(self.tmp / "data")
        from fastapi.testclient import TestClient
        from app.main import app
        self.client = TestClient(app)
        self.client.__enter__()
        c = self.client
        user = c.app.state.users.create("root", "root-password-1",
                                        is_admin=True)
        login = _login(c, "root").json()
        c.headers["Authorization"] = f"Bearer {login['token']}"
        self.uid = login["user"]["id"]
        home = getattr(c.app.state.users.get(self.uid), "home_dir", None)
        self.workspaces = c.app.state.user_ctx.workspaces_for(
            self.uid, home)
        ws = self.workspaces.list()
        self.ws_id = ws[0].id
        self.ws_root = Path(ws[0].path)
        c.patch("/api/agent/flags", json={"permission_mode": "archmage"})

    # -- helpers used by task setup() ---------------------------------

    def store(self):
        return self.client.app.state.user_ctx.store_for(self.uid)

    def install_nodes(self, entries: list[dict]) -> None:
        """Seed a fixture catalog — same path pack install uses."""
        self.store().set_setting(
            "custom_nodes", {e["node_id"]: e for e in entries})

    def write_file(self, rel: str, content: str) -> Path:
        p = self.ws_root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content)
        return p

    def orch(self):
        """Per-user orchestrator — same lazy fill the routers do
        (agent_router.py / orch_router.py)."""
        app_state = self.client.app.state
        svc = app_state.orchs.get(self.uid)
        if svc is None:
            from app.orchestrator.service import OrchestratorService
            from app.agent.router_bridge import RouterDecider
            uctx = app_state.user_ctx
            runner = app_state.agent_runner
            svc = OrchestratorService(
                uctx.store_for(self.uid),
                uctx.user_dir(self.uid) / "orch",
                bus=app_state.bus, owner=self.uid,
                decide_fn=RouterDecider(
                    uctx.store_for(self.uid), runner.registry))
            app_state.orchs[self.uid] = svc
        return svc

    def wait_run(self, run_id: str, timeout: float = 120) -> dict:
        t0 = time.monotonic()
        while time.monotonic() - t0 < timeout:
            st = self.orch().status(run_id)
            if st.get("status") in ("completed", "failed", "cancelled"):
                return st
            time.sleep(0.5)
        return {"status": "timeout"}

    def close(self) -> None:
        self.client.__exit__(None, None, None)

    # -- turn runner -----------------------------------------------------

    def _watch(self, sid: str, seen: dict, stop: threading.Event,
               post: Callable[[str], None],
               steer: tuple[int, str] | None) -> None:
        steered = False
        while not stop.is_set():
            try:
                rows = self.client.get(
                    f"/api/agent/sessions/{sid}").json()["messages"]
            except Exception:
                rows = []
            now = time.monotonic()
            for r in rows:
                seen.setdefault(r["id"], (now, r))
            if steer and not steered:
                n_asst = sum(1 for r in rows if r.get("role") == "assistant")
                if n_asst >= steer[0]:
                    post(steer[1])
                    steered = True
            time.sleep(0.1)

    def _post(self, sid: str, text: str) -> None:
        self.client.post(f"/api/agent/sessions/{sid}/messages",
                         json={"content": text})

    def _wait_idle(self, sid: str, deadline: float) -> bool:
        """True if the deadline hit with the turn still running.

        A message posted mid-turn flags the session dirty — the loop
        ends the current turn, then re-enqueues. There's a gap where
        `running_sessions` reads empty while the follow-up turn spins
        up, so 'idle' needs a quiet window, not a single empty read."""
        runner = self.client.app.state.agent_runner
        t0 = time.monotonic()
        quiet_since: float | None = None
        time.sleep(0.8)
        while time.monotonic() - t0 < deadline:
            if sid in runner.running_sessions():
                quiet_since = None
            else:
                quiet_since = quiet_since or time.monotonic()
                if time.monotonic() - quiet_since > 1.5:
                    return False
            time.sleep(0.4)
        return sid in runner.running_sessions()

    def run(self, spec: RunSpec, task_env: dict | None = None
            ) -> Transcript:
        c = self.client
        s = c.post("/api/agent/sessions",
                   json={"title": "eval", "model": MODEL}).json()
        sid = s["id"]

        seen: dict = {}
        stop = threading.Event()
        post = lambda text: self._post(sid, text)
        threading.Thread(
            target=self._watch, args=(sid, seen, stop, post, spec.steer),
            daemon=True).start()

        turns = [spec.prompt] + list(spec.turns or [])
        t0 = time.monotonic()
        timed_out = False
        for text in turns:
            text = text.replace("{ws}", self.ws_id)
            self._post(sid, text)
            if self._wait_idle(sid, DEADLINE):
                timed_out = True
                break
        wall = time.monotonic() - t0
        if timed_out:
            c.post(f"/api/agent/sessions/{sid}/stop")
            time.sleep(0.5)
        stop.set()

        rows = c.get(f"/api/agent/sessions/{sid}").json()["messages"]
        t = Transcript(rows=rows, wall_s=round(wall, 1),
                       timed_out=timed_out, env=task_env or {})

        # step timing / tool accounting (same math as live_build.py)
        ordered = sorted(seen.items(), key=lambda kv: kv[1][0])
        prev = t0
        for rid, (ts, r) in ordered:
            if r["role"] == "assistant":
                u = (r.get("meta") or {}).get("usage") or {}
                names = [x["function"]["name"]
                         for x in (r.get("tool_calls") or [])]
                t.step_times.append({
                    "t": round(ts - t0, 1), "since_prev": round(ts - prev, 1),
                    "prompt_tokens": u.get("prompt_tokens"),
                    "calls": names})
                t.prompt_tokens.append(u.get("prompt_tokens") or 0)
                prev = ts
                t.tool_calls.update(names)
            elif r["role"] == "tool":
                prev = max(prev, ts)
        names_by_id = {}
        for r in rows:
            for x in (r.get("tool_calls") or []):
                names_by_id[x.get("id")] = x["function"]["name"]
        for r in rows:
            if r.get("role") != "tool":
                continue
            body = r.get("content") or ""
            if '"ok": false' in body[:60]:
                nm = names_by_id.get((r.get("meta") or {}).get("call_id"), "?")
                t.tool_errors.append(f"{nm}: {body[:230]}")
        # args trace — what the model actually sent, per call
        for r in rows:
            if r.get("role") != "assistant":
                continue
            for x in (r.get("tool_calls") or []):
                a = x["function"].get("arguments") or {}
                if isinstance(a, str):
                    try:
                        a = json.loads(a)
                    except Exception:
                        a = {"_raw": a[:200]}
                s = json.dumps(a, default=str)
                t.op_trace.append({
                    "tool": x["function"]["name"],
                    "args": a if len(s) <= 600 else {"_raw": s[:600]},
                })
        # db_query op counts — arguments live on the assistant row
        for r in rows:
            if r.get("role") != "assistant":
                continue
            for x in (r.get("tool_calls") or []):
                if x["function"]["name"] == "db_query":
                    a = x["function"].get("arguments") or {}
                    if isinstance(a, str):
                        try:
                            a = json.loads(a)
                        except Exception:
                            a = {}
                    t.db_ops[f"{a.get('db')}.{a.get('operation')}"] += 1

        last = next((r for r in reversed(rows)
                     if r["role"] == "assistant"
                     and (r.get("content") or "").strip()), None)
        t.final_reply = (last or {}).get("content", "")

        for p in glob.glob(str(self.ws_root / "**" / spec.doc_glob),
                           recursive=True):
            try:
                doc = json.loads(Path(p).read_text())
                t.docs[str(Path(p).relative_to(self.ws_root))] = doc
            except Exception:
                pass
        self._classify(t)
        return t

    def _classify(self, t: Transcript) -> None:
        """Result class (R35): pass is decided by checks later — here
        we only split off 'unevaluable' so a 429 never reads as a fail
        of the *task's* logic, and an empty run can't fake a pass."""
        if t.timed_out:
            t.outcome, t.reason = "unevaluable", "timeout"
            return
        for r in t.rows:
            if r.get("role") != "assistant":
                continue
            content = r.get("content") or ""
            for cls, markers in REPLY_MARKERS.items():
                if any(content.startswith(m) for m in markers):
                    t.outcome, t.reason = ("unevaluable", cls) \
                        if cls in UNEVALUABLE else ("fail", cls)
                    return
        if not t.final_reply.strip() and not t.tool_calls:
            t.outcome, t.reason = "unevaluable", "empty_reply"
            return
        t.outcome = "pending"  # checks decide pass/fail


def cost_usd(model: str, in_toks: int, out_toks: int) -> float | None:
    price = PRICING.get(model)
    if not price:
        return None
    return (in_toks * price[0] + out_toks * price[1]) / 1_000_000
