# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Live validation of the agent env ops against a REAL runbook.

Phase 1 — deterministic tool path: real PackageService discovers the
host's envs, `db_query(state, envs)` lists them, `canvas_apply set_env`
writes doc/node env blocks, `runbook_op` casts/stops, `canvas_read`
inspects nodes. Runtime output must show the selected interpreter.

Phase 2 — a real LLM turn (zai) drives the same ops itself.

    uv run python tests/agent/live_env_ops.py

The zai key is resolved READ-ONLY from ~/.sorcery's secrets service
into SORCERY_ZAI_API_KEY for this process — never printed. Sessions/
runs land in a tmp data dir; the runbook file itself is edited in
place (that's the point — the agent must change the real file).
"""

import asyncio
import getpass
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from _auth_util import login_as as _login  # noqa: E402

MODEL = os.environ.get("SORCERY_LIVE_MODEL", "zai:glm-5.3-flash")
RUNBOOK = Path(os.environ.get(
    "SORCERY_ENV_RUNBOOK",
    "/Users/dev/Desktop/experiments/ss_trash/new_world/new_trash/"
    "test.runbook"))
TURN_DEADLINE = 240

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


def _resolve_key() -> None:
    """Runtime secret wins over env — the test flips the order by
    resolving the stored key and exporting it for this process."""
    try:
        from app.hub.secrets import SecretService
        from app.hub.store import HubStore
        home = Path.home() / ".sorcery"
        svc = SecretService(HubStore(home), home)
        key = svc.resolve("zai:api_key")
        if key:
            os.environ.setdefault("SORCERY_ZAI_API_KEY", key)
            print("zai key resolved from ~/.sorcery secrets")
    except Exception as e:
        print(f"zai key resolve failed: {e}")


def _wait(runner, sid: str, timeout=TURN_DEADLINE) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if sid not in runner.running_sessions():
            return True
        time.sleep(0.5)
    return False


_TERMINAL = ("completed", "succeeded", "failed", "stopped",
             "interrupted")


def _wait_run(orch, run_id: str, timeout=120) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            st = orch.status(run_id)
        except Exception:
            time.sleep(0.5)
            continue
        agg = st.get("run") if isinstance(st.get("run"), dict) else st
        if agg.get("status") in _TERMINAL:
            return agg
        time.sleep(0.5)
    try:
        st = orch.status(run_id)
        return st.get("run") if isinstance(st.get("run"), dict) else st
    except Exception as e:
        return {"status": f"status_error:{e}"}


def main() -> int:
    _resolve_key()

    tmp = Path(tempfile.mkdtemp(prefix="sorcery-envlive-"))
    os.environ["SORCERY_DATA_DIR"] = str(tmp / "data")

    from fastapi.testclient import TestClient
    from app.main import app
    from app.agent.tools import dispatch
    from app.routes.agent import service

    with TestClient(app) as c:
        state = c.app.state
        state.users.create("root", "root-password-1", is_admin=True)
        login = _login(c, "root").json()
        user_id = login["user"]["id"]
        # bind the real OS account — home venvs + conda demotion behave
        # exactly like the user's desktop session
        state.users.bind_os_account(user_id, getpass.getuser())
        u = state.users.get(user_id)
        home = getattr(u, "home_dir", None) or u.get("home_dir")
        os_user = getattr(u, "os_username", None) or u.get("os_username")

        wsm = state.user_ctx.workspaces_for(user_id, home)
        ws = wsm.add(RUNBOOK.parent, name="new_trash")
        ctx = service.turn_context(
            state, user_id, home, "envtest-1", os_user)
        orch = ctx.orch
        print(f"workspace {ws.id} -> {ws.path}")

        # == 1. db_query(state, envs) — the same list the UI shows ======
        print("\n== db_query(state, envs) ==")
        r = dispatch(ctx, "db_query",
                     {"db": "state", "operation": "envs"})
        check("envs op ok", r.get("ok") is True)
        envs = (r.get("result") or [])
        print("  envs:", [e["id"] for e in envs])
        check("at least one env listed", len(envs) >= 1)
        usable = [e for e in envs if e.get("python")]
        check("at least one python env", len(usable) >= 1,
              str([e["id"] for e in usable]))
        if not usable:
            print("\nno usable python env on this host — aborting")
            return 1
        pick = next((e for e in usable if e["id"].startswith("conda:")),
                    usable[0])
        print(f"  using env: {pick['id']} -> {pick['python']}")

        # == 1b. repair the doc's pre-existing compile error ============
        # sys:blueprint:notebook ships with params.path="" — the file
        # was never compilable. Fix it through set_param (the same tool
        # path an agent uses).
        print("\n== repair blueprint:notebook path param ==")
        nb_node = next((n for n in json.loads(RUNBOOK.read_text())
                        .get("nodes") or []
                        if n.get("ref") == "sys:blueprint:notebook"), None)
        if nb_node and not (nb_node.get("params") or {}).get("path"):
            r = dispatch(ctx, "canvas_apply", {
                "ws": ws.id, "path": RUNBOOK.name,
                "ops": [{"op": "set_param", "id": nb_node["id"],
                         "key": "path", "value": "test_report.nbk"}]})
            check("notebook path set", r.get("ok") is True,
                  json.dumps(r)[:200])

        # == 2. set_env doc-level via canvas_apply ======================
        print("\n== canvas_apply set_env (doc) ==")
        r = dispatch(ctx, "canvas_apply", {
            "ws": ws.id, "path": RUNBOOK.name,
            "ops": [{"op": "set_env", "env": pick["id"]}]})
        check("set_env ok", r.get("ok") is True, json.dumps(r)[:200])
        raw = json.loads(RUNBOOK.read_text())
        check("doc.env written",
              (raw.get("env") or {}).get("python_env") == pick["id"],
              json.dumps(raw.get("env")))
        check("compile ok in result",
              (r.get("result") or {}).get("compile", {}).get("ok") is True,
              json.dumps((r.get("result") or {}).get("compile"))[:300])

        # == 3. validation failures =====================================
        print("\n== validation ==")
        r = dispatch(ctx, "canvas_apply", {
            "ws": ws.id, "path": RUNBOOK.name,
            "ops": [{"op": "set_env", "env": "conda:does-not-exist"}]})
        check("bad env id rejected", r.get("ok") is False,
              json.dumps(r.get("error", {}))[:160])
        raw2 = json.loads(RUNBOOK.read_text())
        check("file not corrupted",
              (raw2.get("env") or {}).get("python_env") == pick["id"])

        r = dispatch(ctx, "canvas_apply", {
            "ws": ws.id, "path": RUNBOOK.name,
            "ops": [{"op": "set_env", "env": pick["id"],
                     "id": "no-such-node"}]})
        check("bad node id rejected", r.get("ok") is False,
              json.dumps(r.get("error", {}))[:160])

        r = dispatch(ctx, "canvas_apply", {
            "ws": ws.id, "path": RUNBOOK.name, "etag": "bogus-etag",
            "ops": [{"op": "set_env", "env": pick["id"]}]})
        check("stale etag conflict", r.get("ok") is False
              and r.get("error", {}).get("code") == "etag_conflict")

        # == 4. run the runbook — env must reach the interpreter ========
        print("\n== runbook_op cast ==")
        r = dispatch(ctx, "runbook_op", {
            "action": "cast", "ws": ws.id, "path": RUNBOOK.name})
        check("cast ok", r.get("ok") is True, json.dumps(r)[:200])
        run_id = str((r.get("result") or {}).get("run_id")
                     or (r.get("result") or {}).get("id") or "")
        check("run id returned", bool(run_id), run_id)
        st = _wait_run(orch, run_id)
        check("run finished", st.get("status") in _TERMINAL,
              st.get("status"))
        check("run completed", st.get("status") == "completed",
              json.dumps(st)[:300])

        # -- per-node inspection ---------------------------------------
        print("\n== canvas_read per node ==")
        nodes = [n["id"] for n in raw2.get("nodes") or []]
        model_node = next(n for n in raw2["nodes"]
                          if n.get("ref") == "sys:script:python")
        for nid in nodes:
            r = dispatch(ctx, "canvas_read", {
                "ws": ws.id, "path": RUNBOOK.name,
                "scope": "node", "target": nid})
            check(f"node {nid} readable", r.get("ok") is True)

        r = dispatch(ctx, "runbook_op", {
            "action": "node_logs", "ws": ws.id, "path": RUNBOOK.name,
            "run": run_id,
            "payload": {"node_id": model_node["id"]}})
        check("node_logs ok", r.get("ok") is True)
        logs = json.dumps(r.get("result") or {})
        print("  logs tail:", logs[-400:])
        check("[env] banner printed", "[env] executable" in logs)
        check("selected interpreter ran",
              pick["python"] in logs,
              f"want {pick['python']}")

        # == 5. stop a running cast =====================================
        # pin n=60 (delay=1s per print) so the run is still mid-flight
        # when stop lands — a 5-iteration run races to completed first.
        print("\n== runbook_op stop ==")
        int_node = next(n for n in raw2["nodes"]
                        if n.get("ref") == "sys:data:int")
        r = dispatch(ctx, "runbook_op", {
            "action": "cast", "ws": ws.id, "path": RUNBOOK.name,
            "payload": {"pins": {int_node["id"]: {"value": 60}}}})
        run2 = str((r.get("result") or {}).get("run_id")
                   or (r.get("result") or {}).get("id") or "")
        time.sleep(2)   # let the model node reach its sleep loop
        r = dispatch(ctx, "runbook_op", {
            "action": "stop", "run": run2})
        check("stop accepted", r.get("ok") is True, json.dumps(r)[:160])
        st2 = _wait_run(orch, run2)
        check("run stopped", st2.get("status") in ("stopped", "cancelled"),
              st2.get("status"))

        # == 6. node-level override + clear =============================
        print("\n== node-level set_env / clear ==")
        other = next((e for e in usable if e["id"] != pick["id"]), None)
        if other:
            r = dispatch(ctx, "canvas_apply", {
                "ws": ws.id, "path": RUNBOOK.name,
                "ops": [{"op": "set_env", "env": other["id"],
                         "id": model_node["id"]}]})
            check("node env set", r.get("ok") is True, json.dumps(r)[:160])
            raw3 = json.loads(RUNBOOK.read_text())
            mn = next(n for n in raw3["nodes"] if n["id"] == model_node["id"])
            check("node.env written",
                  (mn.get("env") or {}).get("python_env") == other["id"])
            r = dispatch(ctx, "canvas_apply", {
                "ws": ws.id, "path": RUNBOOK.name,
                "ops": [{"op": "set_env", "env": "default",
                         "id": model_node["id"]}]})
            check("node env cleared", r.get("ok") is True)
            raw4 = json.loads(RUNBOOK.read_text())
            mn = next(n for n in raw4["nodes"] if n["id"] == model_node["id"])
            check("node.env removed",
                  "python_env" not in (mn.get("env") or {}))
            check("doc.env kept",
                  (raw4.get("env") or {}).get("python_env") == pick["id"])
        else:
            print("  only one python env — skipping node-override run")

        # == 7. real LLM turn — the model drives the same ops ===========
        print(f"\n== LLM turn ({MODEL}) ==")
        if not os.environ.get("SORCERY_ZAI_API_KEY"):
            print("  no key — skipping LLM phase")
        else:
            c.headers["Authorization"] = f"Bearer {login['token']}"
            c.patch("/api/agent/flags",
                    json={"permission_mode": "archmage"})
            sess = c.post("/api/agent/sessions",
                          json={"title": "env-live", "model": MODEL}).json()
            sid = sess["id"]
            prompt = (
                f"In workspace {ws.id} there is a runbook at "
                f"'{RUNBOOK.name}'. Steps, in order: (1) list the "
                "available python environments with db_query on db=state "
                "operation=envs; (2) pick the FIRST conda env in that "
                "list and set it on the runbook's 'model' node "
                f"(node id {model_node['id']}) with canvas_apply set_env; "
                "(3) run the runbook with runbook_op cast; (4) poll "
                "runbook_op status until it finishes; (5) read the "
                "model node's logs with runbook_op node_logs and report "
                "which python interpreter the [env] banner printed.")
            r = c.post(f"/api/agent/sessions/{sid}/messages",
                       json={"content": prompt})
            check("prompt accepted", r.status_code == 201)
            check("turn finished", _wait(state.agent_runner, sid))
            rows = state.user_ctx.store_for(user_id) \
                .list_agent_messages(sid)
            calls = []
            for m in rows:
                for tc in (m.get("tool_calls") or []):
                    fn = tc.get("function") or {}
                    inp = fn.get("arguments") or tc.get("input") or {}
                    if isinstance(inp, str):
                        try:
                            inp = json.loads(inp)
                        except Exception:
                            inp = {}
                    calls.append((fn.get("name") or tc.get("tool")
                                  or tc.get("name"),
                                  (inp.get("db") or "")
                                  + ("/" + inp["operation"]
                                     if inp.get("operation") else "")
                                  or inp.get("action") or ""))
            print("  tool calls:", calls)
            names = {c_[0] for c_ in calls}
            check("model listed envs",
                  ("db_query", "state/envs") in calls)
            check("model called canvas_apply", "canvas_apply" in names)
            check("model cast the run", "runbook_op" in names)
            final = next((m for m in reversed(rows)
                          if m.get("role") == "assistant"), {})
            print("  final:", str(final.get("content") or "")[:400])
            raw5 = json.loads(RUNBOOK.read_text())
            mn = next(n for n in raw5["nodes"] if n["id"] == model_node["id"])
            env_after = (mn.get("env") or {}).get("python_env")
            check("LLM set node env", bool(env_after), str(env_after))

        print(f"\n{PASS} passed, {FAIL} failed")
        return 1 if FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
