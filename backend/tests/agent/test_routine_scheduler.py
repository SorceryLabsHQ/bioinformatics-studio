# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""RoutineScheduler — fire/spawn plumbing with fakes, bus-event
handlers, reconcile scan, boot sweep, mention requeue, approvals
re-fire. No model: a FakeRunner captures enqueued ctx objects."""

import os
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.agent import routines as R
from app.agent.routine_scheduler import RoutineScheduler, MAX_HOOK_DEPTH
from app.core.store import Store
from app.files.workspaces import WorkspaceManager


class FakeUserCtx:
    def __init__(self, data_dir):
        self.data_dir = Path(data_dir)
        self._stores = {}
        self._mgrs = {}

    def store_for(self, uid):
        if uid not in self._stores:
            self._stores[uid] = Store(self.data_dir / "users" / uid)
        return self._stores[uid]

    def workspaces_for(self, uid, home_dir=None):
        if uid not in self._mgrs:
            self._mgrs[uid] = WorkspaceManager(self.store_for(uid))
        return self._mgrs[uid]

    def files_for(self, uid, home_dir=None):
        return None


class FakeRunner:
    def __init__(self):
        self.enqueued = []
        self._tasks = {}
        self.routine_scheduler = None
        self.stopped = []

    def enqueue_threadsafe(self, ctx):
        self.enqueued.append(ctx)
        return True

    def stop_turn(self, sid):
        self.stopped.append(sid)
        return True


class FakeBus:
    def __init__(self):
        self.events = []

    def publish(self, type_, data, owner=None):
        self.events.append((type_, data, owner))


class FakeUsers:
    def get(self, uid):
        return None


@pytest.fixture()
def state(tmp_path):
    s = SimpleNamespace(
        user_ctx=FakeUserCtx(tmp_path),
        bus=FakeBus(),
        agent_runner=FakeRunner(),
        users=FakeUsers(),
        terminal=None,
    )
    return s


@pytest.fixture()
def sched(state):
    s = RoutineScheduler(state)
    # spawn must not build a real ToolContext — return a namespace the
    # ctx markers can land on
    s.ensure_ctx = lambda uid, sid="": SimpleNamespace(
        runner=None, routine=None, subagent_depth=0, user_id=uid,
        session_id=sid)
    return s


def mk(store, **over):
    spec = {"name": "watcher", "instructions": "do it",
            "cooldown_s": 0}
    spec.update(over)
    return R.create_routine(store, spec)


# -- fire / spawn -------------------------------------------------------------

def test_fire_spawns_turn(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    run = sched.fire("u1", r, "manual", "m:1")
    assert run is not None
    assert len(state.agent_runner.enqueued) == 1
    ctx = state.agent_runner.enqueued[0]
    assert ctx.routine["routine_id"] == r["id"]
    assert ctx.routine["budget"]["max_steps"] > 0
    # run row moved queued → running with the routine's chat session —
    # visible, not archived, so run output lands where the user reads
    row = R.get_run(store, run["id"])
    assert row["status"] == "running"
    sess = store.get_agent_session(row["session_id"])
    assert not sess["archived"]
    msgs = store.list_agent_messages(row["session_id"])
    assert "do it" in msgs[0]["content"]


def test_fire_fresh_chat_mints_session_per_run(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store, fresh_chat=True)
    r1 = sched.fire("u1", r, "manual", "m:1")
    assert r1 is not None
    R.settle_run(store, r1, "completed")
    # production re-reads the routine per fire — so must the test,
    # or ensure_chat_session sees a stale chat_session_id=None
    r = R.get_routine(store, r["id"])
    r2 = sched.fire("u1", r, "manual", "m:2")
    assert r2 is not None
    s1 = R.get_run(store, r1["id"])["session_id"]
    s2 = R.get_run(store, r2["id"])["session_id"]
    # each run got its own chat — and neither is a persistent routine
    # tab (fresh_chat leaves chat_session_id unset)
    assert s1 and s2 and s1 != s2
    assert R.get_routine(store, r["id"])["chat_session_id"] is None
    assert store.get_agent_session(s1)["title"].startswith(
        "watcher · manual")
    # routine_id links each fresh tab back to its agent — that's how
    # the tab strip resolves the marble avatar when chat_session_id
    # isn't the session id
    assert store.get_agent_session(s1)["routine_id"] == r["id"]
    assert store.get_agent_session(s2)["routine_id"] == r["id"]


def test_fire_default_shares_one_session(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    r1 = sched.fire("u1", r, "manual", "m:1")
    R.settle_run(store, r1, "completed")
    r = R.get_routine(store, r["id"])
    r2 = sched.fire("u1", r, "manual", "m:2")
    s1 = R.get_run(store, r1["id"])["session_id"]
    s2 = R.get_run(store, r2["id"])["session_id"]
    assert s1 == s2
    assert R.get_routine(store, r["id"])["chat_session_id"] == s1
    # the persistent tab carries the link too
    assert store.get_agent_session(s1)["routine_id"] == r["id"]


def test_fire_fresh_chat_mention_still_answers_in_place(state, sched):
    store = state.user_ctx.store_for("u1")
    asker = store.create_agent_session(title="ask")["id"]
    r = mk(store, fresh_chat=True)
    run = sched.fire("u1", r, "mention", f"mm:{asker}",
                     {"session_id": asker})
    # a mention replies where it was asked — fresh_chat must not
    # pull the answer into a new tab
    assert R.get_run(store, run["id"])["session_id"] == asker


def test_fire_dedupes(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    assert sched.fire("u1", r, "watch", "w:1") is not None
    assert sched.fire("u1", r, "watch", "w:1") is None
    assert len(state.agent_runner.enqueued) == 1


def test_fire_notifies(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    sched.fire("u1", r, "manual", "m:1")
    notes = [d for t, d, _ in state.bus.events if t == "notification.upsert"]
    assert any(n["status"] == "running" for n in notes)
    # the toast needs the agent and the trigger to render against
    n = next(n for n in notes if n["status"] == "running")
    assert n["data"]["routine_id"] == r["id"]
    assert n["data"]["fired_by"] == "manual"


def test_disabled_routine_no_fire(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store, enabled=False)
    assert sched.fire("u1", r, "manual", "m:1") is None
    assert not state.agent_runner.enqueued


# -- files.changed ------------------------------------------------------------

def _files_changed(state, sched, uid, tmp_path):
    """Register a workspace folder and return an event factory."""
    mgr = state.user_ctx.workspaces_for(uid)
    folder = mgr.add(tmp_path, name="w")

    def emit(changes):
        sched._on_event({
            "type": "files.changed", "owner": uid,
            "data": {"folder": folder.id, "changes": changes}})
    return folder, emit


def test_watch_fires_on_change(state, sched, tmp_path):
    wdir = tmp_path / "watched"
    wdir.mkdir()
    f = wdir / "a.fastq"
    f.write_text("x")
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="watch",
           trigger_detail={"path": str(wdir)})
    _folder, emit = _files_changed(state, sched, "u1", wdir)
    emit([{"type": "added", "path": "a.fastq"}])
    runs = R.list_runs(store, r["id"])
    assert len(runs) == 1
    assert runs[0]["fired_by"] == "watch"
    assert len(state.agent_runner.enqueued) == 1


def test_watch_condition_skips(state, sched, tmp_path):
    wdir = tmp_path / "watched"
    wdir.mkdir()
    (wdir / "a.txt").write_text("x")
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="watch",
           trigger_detail={"path": str(wdir),
                           "condition": {"ext": ".fastq"}})
    _folder, emit = _files_changed(state, sched, "u1", wdir)
    emit([{"type": "added", "path": "a.txt"}])
    runs = R.list_runs(store, r["id"])
    assert runs[0]["status"] == "skipped"
    assert not state.agent_runner.enqueued


def test_file_created_hook_only_on_added(state, sched, tmp_path):
    wdir = tmp_path / "watched"
    wdir.mkdir()
    (wdir / "b.fastq").write_text("x")
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="manual",
           hooks=[{"kind": "file_created", "path": str(wdir)}])
    _folder, emit = _files_changed(state, sched, "u1", wdir)
    emit([{"type": "updated", "path": "b.fastq"}])
    assert not state.agent_runner.enqueued
    emit([{"type": "added", "path": "b.fastq"}])
    runs = R.list_runs(store, r["id"])
    assert runs and runs[0]["fired_by"] == "file_created"


def test_settle_s_defers_fire(state, sched, tmp_path):
    wdir = tmp_path / "watched"
    wdir.mkdir()
    f = wdir / "big.fq"
    f.write_text("x")
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="watch",
           trigger_detail={"path": str(wdir), "settle_s": 3600})
    _folder, emit = _files_changed(state, sched, "u1", wdir)
    emit([{"type": "added", "path": "big.fq"}])
    # deferred, not fired — seen row carries pending_until
    assert not state.agent_runner.enqueued
    assert R.seen_get(store, os.path.realpath(str(f)), r["id"])["pending_until"]


# -- run.finished ---------------------------------------------------------------

def test_run_finished_hook_fires(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store, hooks=[{"kind": "run_finished",
                          "condition": {"status_in": ["failed"]}}])
    sched._on_event({
        "type": "run.finished", "owner": "u1",
        "data": {"run_id": "orch-1", "status": "failed",
                 "plan_id": "p1", "name": "rb"}})
    runs = R.list_runs(store, r["id"])
    assert runs and runs[0]["fired_by"] == "run_finished"


def test_run_finished_condition_miss(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store, hooks=[{"kind": "run_finished",
                          "condition": {"status_in": ["failed"]}}])
    sched._on_event({
        "type": "run.finished", "owner": "u1",
        "data": {"run_id": "orch-1", "status": "completed"}})
    assert not state.agent_runner.enqueued


def test_run_finished_self_exclusion(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store, hooks=[{"kind": "run_finished", "condition": {}}])
    sched._on_event({
        "type": "run.finished", "owner": "u1",
        "data": {"run_id": "o1", "status": "completed",
                 "origin": {"kind": "routine",
                            "routine_id": r["id"], "run_id": "rr-x"}}})
    assert not state.agent_runner.enqueued


def test_run_finished_depth_cap(state, sched):
    store = state.user_ctx.store_for("u1")
    a = mk(store, name="a", hooks=[{"kind": "run_finished",
                                  "condition": {}}])
    # origin depth already at cap → child would exceed → skip
    sched._on_event({
        "type": "run.finished", "owner": "u1",
        "data": {"run_id": "o1", "status": "completed",
                 "origin": {"kind": "routine", "routine_id": "rt-other",
                            "depth": MAX_HOOK_DEPTH}}})
    runs = R.list_runs(store, a["id"])
    assert runs and runs[0]["status"] == "skipped"


def test_run_finished_depth_increments(state, sched):
    store = state.user_ctx.store_for("u1")
    a = mk(store, name="a", hooks=[{"kind": "run_finished",
                                  "condition": {}}])
    sched._on_event({
        "type": "run.finished", "owner": "u1",
        "data": {"run_id": "o1", "status": "completed",
                 "origin": {"kind": "routine", "routine_id": "rt-other",
                            "depth": 1}}})
    runs = R.list_runs(store, a["id"])
    assert runs and runs[0]["depth"] == 2


# -- mentions ------------------------------------------------------------------

def _mention(sched, uid, rid, mid="msg1"):
    sched._on_event({
        "type": "chat.mention", "owner": uid,
        "data": {"routine_id": rid, "message_id": mid,
                 "session_id": "s1", "text": "@agent hi"}})


def test_mention_fires(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="mention")
    _mention(sched, "u1", r["id"])
    runs = R.list_runs(store, r["id"])
    assert runs and runs[0]["fired_by"] == "chat_mention"


def test_mention_unknown_routine_ignored(state, sched):
    _mention(sched, "u1", "rt-ghost")
    assert not state.agent_runner.enqueued


def test_mention_dedupes_message_id(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="mention")
    _mention(sched, "u1", r["id"], mid="m1")
    # same message again → dedupe, not requeue
    _mention(sched, "u1", r["id"], mid="m1")
    assert len(state.agent_runner.enqueued) == 1


def test_mention_requeues_on_overlap(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="mention")
    # park an active run so the mention collides
    run, _ = R.claim_fire(store, r, "manual", "m:pre")
    R.run_started(store, run["id"], "sess")
    _mention(sched, "u1", r["id"], mid="m9")
    assert len(sched._requeue) == 1
    assert sched._requeue[0]["fire_key"] == "mention:m9"


def test_requeue_drains_into_fire(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="mention")
    sched._requeue.append({
        "at": time.time() - 1, "uid": "u1", "routine_id": r["id"],
        "fire_key": "mention:m9", "attempts": 0,
        "payload": {"message_id": "m9"}})
    sched._drain_requeue()
    assert not sched._requeue
    runs = R.list_runs(store, r["id"])
    assert runs and runs[0]["fired_by"] == "mention_requeue"


def test_requeue_gives_up_after_max(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="mention")
    run, _ = R.claim_fire(store, r, "manual", "m:pre")
    R.run_started(store, run["id"], "sess")
    sched._requeue.append({
        "at": time.time() - 1, "uid": "u1", "routine_id": r["id"],
        "fire_key": "mention:m9",
        "attempts": R.MENTION_REQUEUE_MAX - 1,
        "payload": {"message_id": "m9"}})
    sched._drain_requeue()
    assert not sched._requeue  # attempts exhausted — dropped


# -- reconcile -----------------------------------------------------------------

def test_reconcile_fires_new_file(state, sched, tmp_path):
    wdir = tmp_path / "watched"
    wdir.mkdir()
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="watch",
           trigger_detail={"path": str(wdir)})
    # file lands AFTER the routine exists → a real miss, must fire
    f = wdir / "new.fastq"
    f.write_text("x")
    os.utime(f, (time.time(), time.time()))
    sched._reconcile_user("u1", time.time())
    runs = R.list_runs(store, r["id"])
    assert any(x["fired_by"] == "reconcile" for x in runs)


def test_reconcile_skips_baseline_files(state, sched, tmp_path):
    wdir = tmp_path / "watched"
    wdir.mkdir()
    old = wdir / "old.fastq"
    old.write_text("x")
    # backdate well before the routine's created_at
    past = time.time() - 86400
    os.utime(old, (past, past))
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="watch",
           trigger_detail={"path": str(wdir)})
    sched._reconcile_user("u1", time.time())
    assert not state.agent_runner.enqueued
    # baseline registered — a later real change still fires
    assert R.seen_get(store, os.path.realpath(str(old)), r["id"])


def test_reconcile_fires_on_stat_change(state, sched, tmp_path):
    wdir = tmp_path / "watched"
    wdir.mkdir()
    f = wdir / "f.fastq"
    f.write_text("x")
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="watch",
           trigger_detail={"path": str(wdir)})
    ap = os.path.realpath(str(f))
    st = os.stat(ap)
    R.seen_put(store, ap, st.st_mtime - 10, st.st_size - 3, rid=r["id"])
    sched._reconcile_user("u1", time.time())
    runs = R.list_runs(store, r["id"])
    assert any(x["fired_by"] == "reconcile" or x["fired_by"] == "watch"
               for x in runs)


def test_reconcile_pending_until_waits(state, sched, tmp_path):
    wdir = tmp_path / "watched"
    wdir.mkdir()
    f = wdir / "big.fq"
    f.write_text("x")
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="watch",
           trigger_detail={"path": str(wdir), "settle_s": 60})
    ap = os.path.realpath(str(f))
    st = os.stat(ap)
    R.seen_put(store, ap, st.st_mtime, st.st_size,
               pending_until=time.time() + 3600, rid=r["id"])
    sched._reconcile_user("u1", time.time())
    assert not state.agent_runner.enqueued


def test_reconcile_pending_elapsed_fires(state, sched, tmp_path):
    wdir = tmp_path / "watched"
    wdir.mkdir()
    f = wdir / "big.fq"
    f.write_text("x")
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="watch",
           trigger_detail={"path": str(wdir)})
    ap = os.path.realpath(str(f))
    st = os.stat(ap)
    R.seen_put(store, ap, st.st_mtime, st.st_size,
               pending_until=time.time() - 1, rid=r["id"])
    sched._reconcile_user("u1", time.time())
    runs = R.list_runs(store, r["id"])
    assert runs


# -- boot sweep -------------------------------------------------------------------

def test_bootstrap_catchup_fires_once(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store, trigger_kind="schedule",
           trigger_detail={"kind": "interval", "interval_s": 3600})
    store.write("UPDATE agent_routines SET next_run_at=? WHERE id=?",
                (time.time() - 7200, r["id"]))  # 2h overdue
    sched.bootstrap()
    runs = R.list_runs(store, r["id"])
    assert any(x["fired_by"] == "boot_catchup" for x in runs)
    # and next_run_at moved forward — no back-fill storm
    assert R.get_routine(store, r["id"])["next_run_at"] > time.time()


def test_bootstrap_marks_orphans(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:1")
    R.run_started(store, run["id"], "sess")
    sched.bootstrap()
    assert R.get_run(store, run["id"])["status"] == "interrupted"


def test_bootstrap_no_users_is_fine(state, sched):
    assert sched.bootstrap() == 0


# -- approvals re-fire -----------------------------------------------------------

def test_reject_cancels_run(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    run, _ = R.claim_fire(store, r, "watch", "w:1")
    row = R.open_approval(store, run["id"], r["id"], "file_op",
                          {"path": "/x"})
    out = sched.resolve_approval("u1", row["id"], approve=False)
    assert out["status"] == "rejected"
    assert R.get_run(store, run["id"])["status"] == "cancelled"
    assert not state.agent_runner.enqueued


def test_approve_refires(state, sched):
    store = state.user_ctx.store_for("u1")
    r = mk(store)
    run, _ = R.claim_fire(store, r, "watch", "w:1")
    row = R.open_approval(store, run["id"], r["id"], "file_op",
                          {"path": "/x"})
    out = sched.resolve_approval("u1", row["id"], approve=True)
    assert out["status"] == "approved"
    assert state.agent_runner.enqueued  # refire spawned
    # the original run settles as superseded, not completed
    assert R.get_run(store, run["id"])["status"] == "cancelled"
    runs = R.list_runs(store, r["id"])
    assert any(x["fired_by"] == "approval_refire" for x in runs)


def test_resolve_missing_approval(state, sched):
    assert sched.resolve_approval("u1", "ra-ghost", True) is None


# -- workspace_missing ------------------------------------------------------------

def test_workspace_missing_notifies(state, sched):
    sched._on_event({
        "type": "files.workspace_missing", "owner": "u1",
        "data": {"folder": "f1"}})
    notes = [d for t, d, _ in state.bus.events if t == "notification.upsert"]
    assert notes and notes[0]["status"] == "failed"


def test_task_text_prefaces_routine_context():
    from app.agent.routine_scheduler import RoutineScheduler
    sch = RoutineScheduler.__new__(RoutineScheduler)
    text = sch._task_text(
        {"instructions": "deep research on rna-seq"},
        {"trigger_payload": {"path": "a/b.fastq"}})
    assert "ask_user is unavailable" in text
    assert "<task>\ndeep research on rna-seq\n</task>" in text
    assert '"path": "a/b.fastq"' in text
    # preface first, task, then trigger
    assert text.index("scheduled") < text.index("<task>") < text.index("<trigger>")
    # no trigger block when there's no payload
    assert "<trigger>" not in sch._task_text(
        {"instructions": "x"}, {"trigger_payload": {}})


def test_task_text_injects_personality():
    from app.agent.routine_scheduler import RoutineScheduler
    sch = RoutineScheduler.__new__(RoutineScheduler)
    text = sch._task_text(
        {"instructions": "write a poem",
         "personality": "cheerful, speaks in cat puns"},
        {"trigger_payload": {}})
    block = "<personality>\ncheerful, speaks in cat puns\n</personality>"
    assert block in text
    # the block lands after the task (the preface's earlier mention of
    # the tag is documentation, not the injected value)
    assert text.index("</task>") < text.index(block)
    # no personality → no block at all (the preface mentions the open
    # tag in prose; only an injected block adds the closing tag)
    empty = sch._task_text(
        {"instructions": "x", "personality": ""}, {"trigger_payload": {}})
    assert "</personality>" not in empty


# -- _outcome: what the turn left behind ------------------------------------

def _outcome_fixture(store):
    """A routine + claimed run + a fresh session to write messages into."""
    r = mk(store)
    run, _ = R.claim_fire(store, r, "manual", "m:o1")
    sess = store.create_agent_session(title="t", model="q:test")
    return r, run, sess["id"]


def test_outcome_empty_reply_is_failed(state):
    store = state.user_ctx.store_for("u1")
    r, run, sid = _outcome_fixture(store)
    store.append_agent_message(sid, "assistant", "")
    status, result, error = RoutineScheduler._outcome(store, sid, run["id"])
    assert status == "failed" and error == "empty reply"


def test_outcome_error_meta_is_failed(state):
    store = state.user_ctx.store_for("u1")
    r, run, sid = _outcome_fixture(store)
    store.append_agent_message(
        sid, "assistant", "Model error — cap",
        meta={"error": "finish_reason=length with empty reply"})
    status, _, error = RoutineScheduler._outcome(store, sid, run["id"])
    assert status == "failed" and "length" in error


def test_outcome_pending_approval_beats_empty(state):
    """A turn that ended on an approved-gate tool call persists an
    empty-content row mid-turn — a pending approval must win over the
    empty-reply check so the run waits instead of failing."""
    store = state.user_ctx.store_for("u1")
    r, run, sid = _outcome_fixture(store)
    store.append_agent_message(sid, "assistant", "",
                               tool_calls=[{"id": "c1",
                                            "name": "file_op",
                                            "args": {}}])
    R.open_approval(store, run["id"], r["id"], "file_op",
                    {"action": "write"})
    status, _, error = RoutineScheduler._outcome(store, sid, run["id"])
    assert status == "awaiting_approval" and error is None


def test_outcome_tool_call_segment_empty_is_not_failure(state):
    store = state.user_ctx.store_for("u1")
    r, run, sid = _outcome_fixture(store)
    store.append_agent_message(sid, "assistant", "",
                               tool_calls=[{"id": "c1",
                                            "name": "file_op",
                                            "args": {}}])
    status, _, _ = RoutineScheduler._outcome(store, sid, run["id"])
    assert status == "completed"


def test_outcome_normal_text_completes(state):
    store = state.user_ctx.store_for("u1")
    r, run, sid = _outcome_fixture(store)
    store.append_agent_message(sid, "assistant", "all done")
    status, result, error = RoutineScheduler._outcome(store, sid, run["id"])
    assert status == "completed" and result == "all done"
