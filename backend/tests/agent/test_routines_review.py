# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Regression tests from the agents-code review — each one failed
before its fix. Grouped by layer: domain, scheduler, loop gate, API,
compile."""

import asyncio
import json
import os
import threading
import time
from datetime import datetime, timezone

import pytest

from app.agent import routines as R
from app.agent.compile import compile_routine

# scheduler fixtures (state/sched) live with the scheduler tests
from agent.test_routine_scheduler import (  # noqa: F401
    FakeBus, FakeRunner, FakeUserCtx, sched, state)
from agent.test_routine_gate import _routine_ctx, _tool_rows, _result, _turn
from agent.fakes import FakeProvider
from agent.test_compile import FakeProvider as CFake, FakeRegistry
from _auth_util import login_as as _login


def mk(store, **over):
    spec = {"name": "r", "instructions": "do it", "cooldown_s": 0}
    spec.update(over)
    return R.create_routine(store, spec)


# =====================================================================
# domain
# =====================================================================

def test_schedule_trigger_requires_a_schedule(store):
    """A schedule trigger with no schedule saved fine and then never
    fired — silent dead agent."""
    with pytest.raises(ValueError, match="schedule"):
        mk(store, trigger_kind="schedule", trigger_detail={})


def test_weekly_requires_weekdays(store):
    with pytest.raises(ValueError, match="weekday"):
        mk(store, trigger_kind="schedule", trigger_detail={
            "kind": "weekly", "time_of_day": "09:00", "weekdays": []})


def test_weekly_interval_small_step_still_finds_next_day():
    """4032 hops of 5s is ~5.6h — Tuesday-only from a Wednesday found
    nothing and the routine silently stopped firing."""
    wed = datetime(2030, 1, 9, 12, 0, tzinfo=timezone.utc)   # Wednesday
    nxt = R.compute_next_run(
        {"kind": "weekly_interval", "interval_s": 5, "weekdays": [1],
         "tz": "UTC"}, wed.timestamp())
    assert nxt is not None
    assert datetime.fromtimestamp(nxt, tz=timezone.utc).weekday() == 1


def test_skipped_rows_do_not_eat_the_fire_cap(store):
    """A burst of cooldown/overlap skips counted against the hourly
    cap and then blocked the first legitimate fire."""
    r = mk(store)
    for i in range(R.MAX_FIRES_PER_HOUR + 10):
        run = R._insert_run(store, r["id"], "watch", f"k{i}", {}, 0,
                            "queued")
        R._settle(store, run["id"], "skipped", error="cooldown")
    run, why = R.claim_fire(store, r, "watch", "fresh")
    assert run is not None, why


def test_manual_run_ignores_cooldown(store):
    """'Run now' is an explicit act — the 60s default cooldown
    silently skipped it."""
    r = mk(store, cooldown_s=60)
    store.write("UPDATE agent_routines SET last_run_at=? WHERE id=?",
                (time.time(), r["id"]))
    run, why = R.claim_fire(store, r, "manual", "manual:x")
    assert run is not None, why


def test_grant_is_single_use_under_contention(store):
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    ap = R.open_approval(store, run["id"], r["id"], "file_op",
                         {"path": "/a"})
    R.resolve_approval(store, ap["id"], True)
    wins, gate = [], threading.Barrier(8)

    def go():
        gate.wait()
        wins.append(R.consume_grant(store, r["id"], "file_op",
                                    {"path": "/a"}))
    ts = [threading.Thread(target=go) for _ in range(8)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert wins.count(True) == 1


def test_zone_rejects_relative_traversal_alongside_in_zone_path(tmp_path):
    zone = os.path.realpath(str(tmp_path / "z"))
    os.makedirs(zone)
    # abs src is inside, relative dst escapes — only the abs one was
    # inspected so the call passed as "confined"
    assert not R.paths_in_zone(
        {"src": f"{zone}/a", "dst": "../../etc/x"}, [zone])
    assert not R.paths_in_zone({"path": "notes.txt"}, [zone])


def test_zone_checks_every_arg_key_not_just_known_ones(tmp_path):
    zone = os.path.realpath(str(tmp_path / "z"))
    os.makedirs(zone)
    assert not R.paths_in_zone(
        {"path": f"{zone}/a", "output": "/etc/x"}, [zone])
    # a workspace handle is not a path
    assert R.paths_in_zone({"ws": "main", "path": f"{zone}/a"}, [zone])
    assert R.paths_in_zone({"path": f"{zone}/sub/a"}, [zone])


def test_expiring_approvals_releases_awaiting_runs(store):
    """An expired approval left its run 'awaiting_approval' forever —
    and that status counts as active, so the routine never fired
    again."""
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    ap = R.open_approval(store, run["id"], r["id"], "file_op", {"p": 1})
    store.write("UPDATE agent_routine_runs SET status='awaiting_approval'"
                " WHERE id=?", (run["id"],))
    old = time.time() - R.APPROVAL_TTL_S - 10
    store.write("UPDATE agent_routine_approvals SET created_at=?"
                " WHERE id=?", (old, ap["id"]))
    R.expire_approvals(store)
    assert R.get_run(store, run["id"])["status"] == "cancelled"
    assert not R.has_active_run(store, r["id"])


def test_list_routines_keeps_creation_order(store):
    names = [f"r{i}" for i in range(6)]
    for n in names:
        mk(store, name=n)
    assert [r["name"] for r in R.list_routines(store)] == names


def test_once_schedule_disables_after_it_fires(store):
    r = mk(store, trigger_kind="schedule",
           trigger_detail={"kind": "once", "at": time.time() + 60})
    r = R.get_routine(store, r["id"])
    R.recompute_next_run(store, {**r, "trigger_detail":
                                 {"kind": "once", "at": time.time() - 1}},
                         time.time())
    got = R.get_routine(store, r["id"])
    assert got["next_run_at"] is None and got["enabled"] is False


# =====================================================================
# scheduler
# =====================================================================

def test_one_broken_routine_does_not_starve_the_rest(state, sched):
    store = state.user_ctx.store_for("u1")
    a = mk(store, name="a", trigger_kind="schedule",
           trigger_detail={"kind": "interval", "interval_s": 60})
    b = mk(store, name="b", trigger_kind="schedule",
           trigger_detail={"kind": "interval", "interval_s": 60})
    past = time.time() - 5
    store.write("UPDATE agent_routines SET next_run_at=?", (past,))
    real = sched.fire

    def fire(uid, routine, *a, **k):
        if routine["id"] == a_id:
            raise RuntimeError("boom")
        return real(uid, routine, *a, **k)
    a_id = a["id"]
    sched.fire = fire
    sched._tick()
    assert R.list_runs(store, b["id"]), "b never fired"
    # and a's schedule still advanced, instead of retrying every second
    assert R.get_routine(store, a_id)["next_run_at"] > time.time()


def test_two_watchers_on_one_folder_both_reconcile(state, sched, tmp_path):
    """agent_routine_seen was keyed by path alone — the first routine's
    scan marked the file seen and the second never fired."""
    wdir = tmp_path / "w"
    wdir.mkdir()
    store = state.user_ctx.store_for("u1")
    a = mk(store, name="a", trigger_kind="watch",
           trigger_detail={"path": str(wdir)})
    b = mk(store, name="b", trigger_kind="watch",
           trigger_detail={"path": str(wdir)})
    f = wdir / "new.fastq"
    f.write_text("x")
    os.utime(f, (time.time() + 5, time.time() + 5))
    sched._reconcile_user("u1", time.time())
    assert R.list_runs(store, a["id"]) and R.list_runs(store, b["id"])


def test_deleting_a_routine_clears_its_seen_rows(state, sched, tmp_path):
    wdir = tmp_path / "w"
    wdir.mkdir()
    store = state.user_ctx.store_for("u1")
    a = mk(store, trigger_kind="watch", trigger_detail={"path": str(wdir)})
    (wdir / "x").write_text("1")
    sched._reconcile_user("u1", time.time())
    assert R.seen_all(store)
    R.delete_routine(store, a["id"])
    assert not R.seen_all(store)


def _settle_with(state, sched, *, reply=None, meta=None, approval=False,
                 raises=None):
    """Drive RoutineScheduler._settle against a scripted turn task."""
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    sid = store.create_agent_session(title="t")["id"]
    store.patch_agent_session(sid, archived=True)
    R.run_started(store, run["id"], sid)
    if approval:
        R.open_approval(store, run["id"], r["id"], "file_op", {"p": 1})

    async def go():
        async def turn():
            if reply is not None:
                store.append_agent_message(sid, "assistant", reply,
                                           meta=meta or {})
            if raises:
                raise raises
        t = asyncio.create_task(turn())
        state.agent_runner._tasks[sid] = t
        await sched._settle("u1", run, r, sid)
    asyncio.run(go())
    return store, r, R.get_run(store, run["id"])


def test_completed_run_keeps_the_agents_final_message(state, sched):
    """The Runs tab showed completed runs with nothing — `result` was
    never written."""
    store, r, run = _settle_with(state, sched, reply="Found 3 new papers.")
    assert run["status"] == "completed"
    assert run["result"] == "Found 3 new papers."


def test_provider_error_is_a_failed_run_not_completed(state, sched):
    """A missing key / dead daemon makes the turn return normally with
    an error reply — it was recorded as completed, so the failure
    streak never grew and nothing was ever auto-disabled."""
    store, r, run = _settle_with(
        state, sched, reply="model error: no key",
        meta={"error": "no key"})
    assert run["status"] == "failed"
    assert "no key" in run["error"]
    assert R.fail_streak(store, r["id"]) == 1


def test_run_with_pending_approval_is_awaiting_not_completed(state, sched):
    store, r, run = _settle_with(state, sched, reply="needs a human",
                                 approval=True)
    assert run["status"] == "awaiting_approval"
    assert R.fail_streak(store, r["id"]) == 0
    assert R.has_active_run(store, r["id"])


def test_resolving_an_approval_expires_its_siblings(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    a1 = R.open_approval(store, run["id"], r["id"], "file_op", {"p": 1})
    R.open_approval(store, run["id"], r["id"], "file_op", {"p": 2})
    sched.resolve_approval("u1", a1["id"], True)
    assert R.pending_approvals(store, r["id"]) == []


def test_reconcile_pass_expires_stale_approvals(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    ap = R.open_approval(store, run["id"], r["id"], "file_op", {"p": 1})
    store.write("UPDATE agent_routine_approvals SET created_at=?",
                (time.time() - R.APPROVAL_TTL_S - 10,))
    sched._reconcile_user("u1", time.time())
    assert R.get_approval(store, ap["id"])["status"] == "expired"


def test_mention_requeue_survives_concurrent_appends(state, sched):
    """_drain_requeue rebuilt the deque while worker threads append."""
    stop, n = threading.Event(), [0]

    def feeder():
        while not stop.is_set():
            sched._requeue_add({"at": time.time() + 999, "uid": "u1",
                                "routine_id": "x", "fire_key": f"k{n[0]}",
                                "attempts": 0, "payload": {}})
            n[0] += 1
    t = threading.Thread(target=feeder)
    t.start()
    for _ in range(200):
        sched._drain_requeue()
    stop.set()
    t.join()
    sched._drain_requeue()
    assert len(sched._requeue) == n[0]


# =====================================================================
# loop gate: the routine's own policy beats the global permission mode
# =====================================================================

def _write_call(path, ws):
    return [FakeProvider.call("file_op", action="write", ws=ws, path=path,
                              payload={"content": "y"}),
            FakeProvider.done()]


def test_hitl_routine_write_waits_for_approval(ctx, store,
                                               tmp_path, ws_id):
    """hitl mode: a write that would have executed in a live
    archmage turn instead leaves no bytes and opens a durable approval."""
    _routine_ctx(ctx, store, mode="hitl")
    target = tmp_path / "ws" / "out.txt"
    _turn(ctx, store, [_write_call(str(target), ws_id),
                       [FakeProvider.text("done"), FakeProvider.done()]])
    assert not target.exists()
    assert R.pending_approvals(store)


def test_auto_routine_stops_at_the_write_zone(ctx, store,
                                              tmp_path, ws_id):
    """write_zone is a boundary, not documentation: an auto-mode write
    outside it must not dispatch without owner approval."""
    zone = tmp_path / "ws" / "zone"
    zone.mkdir(parents=True)
    _routine_ctx(ctx, store, mode="auto",
                 write_zone=[os.path.realpath(str(zone))])
    target = tmp_path / "ws" / "elsewhere.txt"
    _turn(ctx, store, [_write_call(str(target), ws_id),
                       [FakeProvider.text("done"), FakeProvider.done()]])
    assert not target.exists()
    assert R.pending_approvals(store)


def test_auto_routine_inside_its_zone_runs_under_archmage(ctx, store,
                                                          tmp_path, ws_id):
    store.set_setting("agent.flags", {"permission_mode": "archmage"})
    zone = tmp_path / "ws" / "zone"
    zone.mkdir(parents=True)
    _routine_ctx(ctx, store, mode="auto",
                 write_zone=[os.path.realpath(str(zone))])
    target = zone / "ok.txt"
    _turn(ctx, store, [_write_call(str(target), ws_id),
                       [FakeProvider.text("done"), FakeProvider.done()]])
    assert target.exists()
    assert not R.pending_approvals(store)


def test_provider_error_reply_carries_error_meta(ctx, store):
    """The stream-error-event path wrote the reply without meta.error,
    so nothing downstream could tell the turn had failed."""
    sid = _turn(ctx, store, [[FakeProvider.error("no key configured")]])
    last = [r for r in store.list_agent_messages(sid)
            if r["role"] == "assistant"][-1]
    assert (last.get("meta") or {}).get("error")


def test_exhausted_retries_reply_carries_error_meta(ctx, store, monkeypatch):
    """The daemon-down case: transient errors burn the retry budget and
    the turn ends with a "Model error" reply — which a routine run
    recorded as `completed` (seen live: ollama unreachable)."""
    import app.agent.loop as loop
    monkeypatch.setattr(loop, "RETRY_MAX", 1)
    monkeypatch.setattr(loop, "RETRY_CAP_SECS", 0.01)
    sid = _turn(ctx, store, [[FakeProvider.error("ollama unreachable")]])
    last = [r for r in store.list_agent_messages(sid)
            if r["role"] == "assistant"][-1]
    assert "unreachable" in last["content"]
    assert (last.get("meta") or {}).get("error")


# =====================================================================
# API
# =====================================================================

@pytest.fixture()
def client(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    from app.main import app
    with TestClient(app) as c:
        c.app.state.users.create("root", "root-password-1", is_admin=True)
        r = _login(c, "root")
        c.headers["Authorization"] = f"Bearer {r.json()['token']}"
        yield c


def test_failed_watch_registration_leaves_no_orphan_routine(client,
                                                            monkeypatch):
    """create persisted the row first; a 400 from folder registration
    left a routine the client was told did not exist."""
    from fastapi import HTTPException
    import app.routes.agent.routines_router as rr

    def boom(*a, **k):
        raise HTTPException(400, "cannot register")
    monkeypatch.setattr(rr, "_register_watch_paths", boom)
    r = client.post("/api/agent/routines", json={
        "name": "w", "instructions": "x", "trigger_kind": "watch",
        "trigger_detail": {"path": "inbox"}})
    assert r.status_code == 400
    assert client.get("/api/agent/routines").json()["routines"] == []


def test_run_now_inside_cooldown_still_runs(client):
    rid = client.post("/api/agent/routines", json={
        "name": "m", "instructions": "x", "cooldown_s": 600}
    ).json()["routine"]["id"]
    uid = client.get("/api/auth/me").json()["id"]
    client.app.state.user_ctx.store_for(uid).write(
        "UPDATE agent_routines SET last_run_at=?", (time.time(),))
    r = client.post(f"/api/agent/routines/{rid}/run")
    assert r.status_code == 200, r.text


def test_run_now_over_the_fire_cap_says_why(client):
    rid = client.post("/api/agent/routines", json={
        "name": "m", "instructions": "x", "max_fires_per_hour": 1}
    ).json()["routine"]["id"]
    assert client.post(f"/api/agent/routines/{rid}/run").status_code == 200
    r = client.post(f"/api/agent/routines/{rid}/run")
    assert r.status_code == 429
    assert "cap" in r.json()["detail"]


def test_cancelling_a_run_expires_its_pending_approvals(client):
    rid = client.post("/api/agent/routines", json={
        "name": "m", "instructions": "x"}).json()["routine"]["id"]
    uid = client.get("/api/auth/me").json()["id"]
    store = client.app.state.user_ctx.store_for(uid)
    run, _ = R.claim_fire(store, R.get_routine(store, rid), "watch", "k1")
    R.open_approval(store, run["id"], rid, "file_op", {"p": 1})
    store.write("UPDATE agent_routine_runs SET status='awaiting_approval'"
                " WHERE id=?", (run["id"],))
    client.post(f"/api/agent/routines/{rid}/cancel")
    assert R.pending_approvals(store, rid) == []


# =====================================================================
# compile
# =====================================================================

def _compile(raw, text="x"):
    return asyncio.run(compile_routine(
        FakeRegistry(CFake(raw)), text, "fake:m"))


def test_schedule_without_a_cadence_asks_for_one():
    """No cadence → the model's spec saved fine and then never ran.
    Ask instead of defaulting to a dead schedule."""
    out = _compile('{"trigger_kind":"schedule","trigger_detail":{}}')
    qs = out["questions"]
    assert qs and qs[0]["required"] and "often" in qs[0]["question"].lower()


def test_watch_without_a_folder_asks_for_one_even_if_model_forgot():
    out = _compile('{"trigger_kind":"watch","trigger_detail":{}}')
    qs = out["questions"]
    assert qs and qs[0]["required"] and "folder" in qs[0]["question"].lower()


def test_valid_schedule_adds_no_question():
    out = _compile('{"trigger_kind":"schedule","trigger_detail":'
                   '{"kind":"interval","interval_s":3600}}')
    assert out["questions"] == []


def test_once_with_iso_time_becomes_an_epoch():
    soon = datetime.fromtimestamp(time.time() + 7200, timezone.utc)
    out = _compile(json.dumps({
        "trigger_kind": "schedule",
        "trigger_detail": {"kind": "once", "at": soon.isoformat()}}))
    at = out["spec"]["trigger_detail"]["at"]
    assert isinstance(at, (int, float)) and abs(at - soon.timestamp()) < 2
    R.validate_schedule(out["spec"]["trigger_detail"])      # accepted


def test_once_with_a_time_of_day_becomes_a_future_epoch():
    out = _compile('{"trigger_kind":"schedule","trigger_detail":'
                   '{"kind":"once","time_of_day":"07:45","tz":"UTC"}}')
    at = out["spec"]["trigger_detail"]["at"]
    assert at > time.time()
    R.validate_schedule(out["spec"]["trigger_detail"])


def test_prompt_makes_automatic_the_default():
    from app.agent.prompts import utility
    p = utility("compile")
    assert "runs on its own" in p
    assert "manual" in p and "ONLY" in p


# =====================================================================
# chat delivery — "share it in chat"
# =====================================================================

def test_routine_runs_share_one_visible_chat_session(state, sched):
    """Every run used to spawn its own archived session — the output
    had nowhere visible to land. One persistent un-archived session
    per routine now carries every run's turn, like a chat."""
    store = state.user_ctx.store_for("u1")
    r = mk(store, name="Auri")
    r1 = sched.fire("u1", r, "schedule", "s:1")
    # a second fire while r1 runs would correctly overlap-skip —
    # settle it first
    R._settle(store, r1["id"], "completed")
    r2 = sched.fire("u1", R.get_routine(store, r["id"]),
                    "schedule", "s:2")
    s1 = R.get_run(store, r1["id"])["session_id"]
    s2 = R.get_run(store, r2["id"])["session_id"]
    assert s1 and s1 == s2
    sess = store.get_agent_session(s1)
    assert not sess["archived"]
    assert sess["title"] == "Auri"
    # the routine row links it so the card can open the tab
    assert R.get_routine(store, r["id"])["chat_session_id"] == s1
    # both turns share the thread
    msgs = store.list_agent_messages(s1)
    assert len([m for m in msgs if m["role"] == "user"]) == 2


def test_spawn_publishes_the_session_event(state, sched):
    """The tab strip joins un-archived sessions on agent.session —
    without the event the routine's chat only appears on reload."""
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    sched.fire("u1", r, "manual", "m:1")
    evs = [d for t, d, _ in state.bus.events if t == "agent.session"]
    sid = R.get_routine(store, r["id"])["chat_session_id"]
    assert any(e.get("id") == sid for e in evs)


def test_deleting_a_routine_removes_its_chat_and_every_row(state, sched):
    """'Delete the agent and its stuff' — its chat session, transcript,
    run history, approvals and versions all go with the row (children
    cascade, seen watermarks and the session go explicitly)."""
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    run = sched.fire("u1", r, "manual", "m:1")
    R.open_approval(store, run["id"], r["id"], "file_op", {"p": 1})
    sid = R.get_routine(store, r["id"])["chat_session_id"]
    assert store.list_agent_messages(sid)
    R.delete_routine(store, r["id"])
    assert store.get_agent_session(sid) is None
    assert store.list_agent_messages(sid) == []
    assert R.list_runs(store, r["id"]) == []
    assert R.pending_approvals(store, r["id"]) == []
    assert R.list_versions(store, r["id"]) == []


def test_delete_stops_an_in_flight_run(client, monkeypatch):
    """A run mid-stream would keep burning model calls into a session
    that's gone — delete stops the turn first."""
    rid = client.post("/api/agent/routines", json={
        "name": "m", "instructions": "x"}).json()["routine"]["id"]
    uid = client.get("/api/auth/me").json()["id"]
    store = client.app.state.user_ctx.store_for(uid)
    sess = store.create_agent_session(title="run")
    run, _ = R.claim_fire(store, R.get_routine(store, rid),
                          "watch", "k1")
    store.write(
        "UPDATE agent_routine_runs SET session_id=? WHERE id=?",
        (sess["id"], run["id"]))
    stopped = []
    monkeypatch.setattr(client.app.state.agent_runner, "stop_turn",
                        stopped.append)
    r = client.delete(f"/api/agent/routines/{rid}")
    assert r.status_code == 200, r.text
    assert stopped == [sess["id"]]


def test_missing_chat_session_is_recreated(state, sched):
    """If the session row went away (cleared history), the next run
    makes a fresh tab instead of dying."""
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    sched.fire("u1", r, "manual", "m:1")
    sid = R.get_routine(store, r["id"])["chat_session_id"]
    store.delete_agent_session(sid)
    sched.fire("u1", R.get_routine(store, r["id"]), "manual", "m:2")
    cur = R.get_routine(store, r["id"])["chat_session_id"]
    assert cur and cur != sid
    assert store.get_agent_session(cur) is not None


def test_archived_chat_tab_reopens_on_the_next_run(state, sched):
    """Archiving the tab can't silence a live routine — the next run
    re-opens it so output stays visible."""
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    run = sched.fire("u1", r, "manual", "m:1")
    sid = R.get_run(store, run["id"])["session_id"]
    R._settle(store, run["id"], "completed")
    store.patch_agent_session(sid, archived=True)
    sched.fire("u1", R.get_routine(store, r["id"]), "manual", "m:2")
    assert store.get_agent_session(sid)["archived"] == 0


def test_mention_fire_answers_in_the_mentioning_chat(state, sched):
    """A chat_mention run replies where the user asked — not in the
    agent's own tab — and must not retune the user's session model
    to the routine's."""
    store = state.user_ctx.store_for("u1")
    chat = store.create_agent_session(title="mine", model="q:mine")
    r = mk(store, name="piko", model="q:piko")
    run = sched.fire("u1", r, "mention", "mt:1",
                     payload={"session_id": chat["id"]})
    row = R.get_run(store, run["id"])
    assert row["session_id"] == chat["id"]
    # the nudge landed in the user's chat
    msgs = store.list_agent_messages(chat["id"])
    assert msgs[-1]["role"] == "user"
    # the user's chat keeps its own model; the routine's rides on ctx
    assert store.get_agent_session(chat["id"])["model"] == "q:mine"
    ctx = state.agent_runner.enqueued[0]
    assert ctx.routine["model"] == "q:piko"
    # the foreign chat is never claimed as the routine's own tab —
    # delete would wrongly archive the user's chat
    assert R.get_routine(store, r["id"])["chat_session_id"] is None


def test_capabilities_snapshot_shows_the_whole_surface(state):
    """'Can it even do this' needs more than tool names — the model's
    own support, what the user turned off, the DB catalog, and the
    write/approval constraints a run lives under."""
    from types import SimpleNamespace as NS
    from app.routes.agent import routines_router as rr
    from app.agent.providers.base import ModelInfo
    store = state.user_ctx.store_for("u1")
    store.set_setting("agent.flags", {"disabled_tools": ["web_op"]})
    reg = NS(info=lambda spec: ModelInfo(
        name=spec, provider="q", context_length=8192,
        supports_tools=True, supports_vision=False))
    req = NS(app=NS(state=NS(
        user_ctx=state.user_ctx,
        agent_runner=NS(registry=reg))))
    text = rr._capabilities_snapshot(req, NS(id="u1"), "q:m")
    assert "tool calls: yes" in text
    assert "vision: no" in text
    assert "file_op" in text
    # the user's disable + ask_user (never reaches a human in a run)
    assert "tools turned OFF: ask_user, web_op" in text
    assert "queryable databases" in text
    # unattended does not mean ungated — the snapshot must describe
    # write-zone autonomy plus durable approvals accurately
    assert "write_zone" in text and "durable" in text and "approval" in text


def test_chat_seed_makes_the_creation_conversation_the_agent_chat(client):
    """The chat the agent was described in IS its chat — runs continue
    that same thread, seeded with the compile conversation."""
    r = client.post("/api/agent/routines", json={
        "name": "piko", "instructions": "hourly research",
        "chat_seed": [
            {"role": "user", "text": "research every hour"},
            {"role": "assistant", "text": "Angle?",
             "questions": [{"question": "Which angle?"}]},
            {"role": "user", "text": "single-cell"},
        ]})
    assert r.status_code == 201, r.text
    routine = r.json()["routine"]
    sid = routine["chat_session_id"]
    assert sid
    uid = client.get("/api/auth/me").json()["id"]
    store = client.app.state.user_ctx.store_for(uid)
    sess = store.get_agent_session(sid)
    assert sess["title"] == "piko"
    assert not sess["archived"]
    msgs = store.list_agent_messages(sid)
    assert [m["role"] for m in msgs] == ["user", "assistant", "user"]
    assert msgs[0]["content"] == "research every hour"
    assert "Which angle?" in msgs[1]["content"]
    assert msgs[2]["content"] == "single-cell"


# =====================================================================
# cadence — "every 5 seconds"
# =====================================================================

def test_compile_keeps_the_brief_on_the_first_turn():
    """Auri's task kept 'ever 5 second' — the rewrite that strips the
    cadence was dropped whenever the user hadn't replied yet, so the
    run tried to schedule itself instead of writing a poem."""
    out = _compile(json.dumps({
        "trigger_kind": "schedule",
        "trigger_detail": {"kind": "interval", "interval_s": 5},
        "instructions": "Write one line of poetry about an animal."}))
    assert out["instructions"] == \
        "Write one line of poetry about an animal."
    assert out["spec"]["trigger_kind"] == "schedule"
    assert out["spec"]["trigger_detail"]["interval_s"] == 5


def test_routine_preface_says_the_trigger_already_fired():
    """The agent read the cadence in its task and tried to build cron
    inside the run — the preface now says the schedule is external."""
    from app.agent.prompts import utility
    p = utility("routine")
    assert "trigger already fired" in p
    assert "once" in p.lower()
    assert "never" in p.lower() and "schedule" in p.lower()


def test_compile_prompt_states_the_interval_floor():
    """'every 5 seconds' compiled to manual because nothing told the
    model sub-minute schedules are legal."""
    from app.agent.prompts import utility
    p = utility("compile")
    assert "interval_s" in p and "5" in p


def test_compile_passes_write_zone_through():
    """An auto-mode agent writing files needs a write zone — the
    compile spec never emitted one, so every write stalled on an
    approval nobody granted."""
    out = _compile(json.dumps({
        "trigger_kind": "schedule",
        "trigger_detail": {"kind": "interval", "interval_s": 5},
        "mode": "auto",
        "write_zone": ["data/out", ""]}))
    assert out["spec"]["write_zone"] == ["data/out"]
    assert out["spec"]["mode"] == "auto"


def test_compile_prompt_covers_auto_and_write_zone():
    from app.agent.prompts import utility
    p = utility("compile")
    assert "write_zone" in p and '"auto"' in p
