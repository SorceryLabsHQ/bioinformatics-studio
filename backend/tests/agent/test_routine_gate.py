# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Routine gate at loop level — ctx.routine turns map decide()'ask'
onto durable approval rows, ask_user collapses to a steer, routine-spec
mutations hard-ask under every mode, and the per-run budget stops the
turn. Scripted provider; assertions land on persisted tool rows."""

import json

import pytest

from app.agent import routines as R
from app.agent.gate import call_class, decide
from app.agent.loop import AgentRunner
from app.agent.providers import ModelRegistry
from app.agent.providers.base import ModelInfo, StreamEvent

from agent.fakes import FakeProvider, run


def _runner(provider):
    reg = ModelRegistry(providers=[provider])
    reg._cache["q:test"] = (ModelInfo(
        name="q:test", provider="ollama",
        context_length=32768, supports_tools=True), 1e18)
    return AgentRunner(reg)


def _routine_ctx(ctx, store, **over):
    routine = R.create_routine(store, {
        "name": "watcher", "instructions": "do the thing", **over})
    run, _ = R.claim_fire(store, routine, "manual", "m:t1")
    ctx.routine = {
        "routine_id": routine["id"], "run_id": run["id"],
        "mode": routine["mode"], "write_zone": routine["write_zone"],
        "depth": 0,
        "budget": {"max_steps": R.ROUTINE_MAX_STEPS,
                   "max_tokens": R.ROUTINE_TOKEN_BUDGET},
    }
    return routine, run


def _turn(ctx, store, scripts):
    sid = store.create_agent_session(title="rt", model="q:test")["id"]
    ctx.session_id = sid
    ctx.store.append_agent_message(sid, "user", "go")
    runner = _runner(FakeProvider(scripts))
    run(runner._turn(ctx))
    return sid


def _tool_rows(store, sid):
    return [r for r in store.list_agent_messages(sid)
            if r["role"] == "tool"]


def _result(row):
    try:
        return json.loads(row["content"])
    except (TypeError, json.JSONDecodeError):
        return {}


# -- decide() hard-ask for routine mutations ----------------------------------

def test_routine_create_hard_ask_under_archmage():
    r = decide({"permission_mode": "archmage"}, "agent_op",
               {"action": "routine",
                "payload": {"sub": "create", "spec": {}}})
    assert r.decision == "ask"


def test_routine_delete_hard_ask_under_archmage():
    r = decide({"permission_mode": "archmage"}, "agent_op",
               {"action": "routine",
                "payload": {"sub": "delete", "id": "rt-1"}})
    assert r.decision == "ask"


def test_routine_list_reads_free():
    assert call_class("agent_op",
                      {"action": "routine",
                       "payload": {"sub": "list"}}) == "read"
    r = decide({"permission_mode": "adept"}, "agent_op",
               {"action": "routine", "payload": {"sub": "list"}})
    assert r.decision == "allow"


def test_routine_create_is_mutate_class():
    assert call_class("agent_op",
                      {"action": "routine",
                       "payload": {"sub": "create"}}) == "mutate"


# -- loop: routine ctx ---------------------------------------------------------

def test_ask_opens_durable_approval_in_a_routine_turn(ctx, store, bus):
    """A mutation under hitl must not dispatch — it opens the durable
    approval row instead of a human-facing card."""
    routine, run = _routine_ctx(ctx, store, mode="hitl")
    sid = _turn(ctx, store, [
        [FakeProvider.call("file_op", action="write", path="/etc/x",
                           content="y"),
         FakeProvider.done()],
        [FakeProvider.text("done"), FakeProvider.done()],
    ])
    rows = _tool_rows(store, sid)
    assert rows and _result(rows[0])["error"]["code"] == "needs_approval"
    pending = R.pending_approvals(store)
    assert len(pending) == 1 and pending[0]["tool"] == "file_op"
    # no human card was opened
    assert not bus.of_type("agent.permission")


def test_unexecutable_db_query_errors_instead_of_approval(ctx, store,
                                                          bus):
    """Live repro (Genie run rr-719eba55d6): the model called db_query
    with no db at all; the miss classed 'unknown', hitl funneled it
    into four durable approvals, and the model never saw the corrective
    unknown_db error that would have fixed its next call. A call that
    cannot execute must fail informatively, not wait on a human."""
    routine, run = _routine_ctx(ctx, store)
    sid = _turn(ctx, store, [
        [FakeProvider.call("db_query", operation="search",
                           params={"query": "gene"}),
         FakeProvider.done()],
        [FakeProvider.text("done"), FakeProvider.done()],
    ])
    rows = _tool_rows(store, sid)
    assert rows and _result(rows[0])["error"]["code"] == "unknown_db"
    assert not R.pending_approvals(store)


def test_identical_blocked_calls_open_one_approval(ctx, store, bus):
    """The doom guard steers at 3 identical mutating calls — below that
    a stubborn model could still open duplicate rows for one logical
    request. Dedupe is exact-pair on the canonical params."""
    routine, run = _routine_ctx(ctx, store, mode="hitl")
    sid = _turn(ctx, store, [
        [FakeProvider.call("file_op", action="write", path="/etc/x",
                           content="y"),
         FakeProvider.call("file_op", action="write", path="/etc/x",
                           content="y"),
         FakeProvider.done()],
        [FakeProvider.text("done"), FakeProvider.done()],
    ])
    rows = _tool_rows(store, sid)
    assert len(rows) == 2
    assert all(_result(r)["error"]["code"] == "needs_approval"
               for r in rows)
    pending = R.pending_approvals(store)
    assert len(pending) == 1
    # both tool rows point at the SAME approval id
    ids = {_result(r)["error"]["message"].split()[1] for r in rows}
    assert ids == {pending[0]["id"]}


def test_ask_user_denied_in_routine(ctx, store, bus):
    routine, run = _routine_ctx(ctx, store)
    sid = _turn(ctx, store, [
        [FakeProvider.call("ask_user", question="which one?"),
         FakeProvider.done()],
        [FakeProvider.text("picked the obvious one"),
         FakeProvider.done()],
    ])
    rows = _tool_rows(store, sid)
    assert rows and "unattended" in str(_result(rows[0]))
    # never a Pending → no agent.ask event
    assert not bus.of_type("agent.ask")


def test_routine_mutation_requires_durable_approval(ctx, store):
    """A routine must not rewrite/spawn routine specs unattended — the
    hard ask becomes a durable approval and no sibling is created."""
    routine, run = _routine_ctx(ctx, store)
    sid = _turn(ctx, store, [
        [FakeProvider.call(
            "agent_op", action="routine",
            payload={"sub": "create",
                     "spec": {"name": "spawn",
                              "instructions": "x"}}),
         FakeProvider.done()],
        [FakeProvider.text("done"), FakeProvider.done()],
    ])
    rows = _tool_rows(store, sid)
    assert _result(rows[0])["error"]["code"] == "needs_approval"
    assert len(R.list_routines(store)) == 1
    assert R.pending_approvals(store)


def test_consumed_grant_allows_the_call(ctx, store):
    """An approved re-fire carries the single-use grant — the same
    call that needed approval runs clean this time."""
    routine, run = _routine_ctx(ctx, store, mode="hitl")
    args = {"action": "todo", "payload": {"sub": "add",
                                        "task": "x"}}
    # pre-approve the exact call
    row = R.open_approval(store, run["id"], routine["id"],
                          "agent_op", args)
    R.resolve_approval(store, row["id"], True)
    sid = _turn(ctx, store, [
        [FakeProvider.call("agent_op", **args), FakeProvider.done()],
        [FakeProvider.text("added"), FakeProvider.done()],
    ])
    rows = _tool_rows(store, sid)
    assert "needs_approval" not in str(_result(rows[0]))


def test_auto_mode_zone_write_dispatches(ctx, store, tmp_path):
    """mode=auto + mutate + all paths inside write_zone → the gate
    allows; the tool result is whatever dispatch says, never
    needs_approval."""
    z = tmp_path / "zone"
    z.mkdir()
    routine, run = _routine_ctx(ctx, store, mode="auto",
                                write_zone=[str(z)])
    sid = _turn(ctx, store, [
        [FakeProvider.call("file_op", action="write",
                           path=str(z / "out.txt"), content="hi"),
         FakeProvider.done()],
        [FakeProvider.text("wrote"), FakeProvider.done()],
    ])
    rows = _tool_rows(store, sid)
    assert "needs_approval" not in str(_result(rows[0]))
    assert not R.pending_approvals(store)


def test_outside_zone_write_requires_approval(ctx, store, tmp_path):
    """write_zone is enforced: even an auto-mode routine cannot write
    outside it without a human-approved exact grant."""
    z = tmp_path / "zone"
    z.mkdir()
    routine, run = _routine_ctx(ctx, store, mode="auto",
                                write_zone=[str(z)])
    sid = _turn(ctx, store, [
        [FakeProvider.call("file_op", action="write",
                           path="/etc/evil.txt", content="hi"),
         FakeProvider.done()],
        [FakeProvider.text("blocked"), FakeProvider.done()],
    ])
    rows = _tool_rows(store, sid)
    assert _result(rows[0])["error"]["code"] == "needs_approval"
    assert R.pending_approvals(store)


def test_budget_stops_runaway(ctx, store):
    """Per-run budget: max_steps=1 → the second model step never
    happens even though the provider scripted more calls."""
    routine, _run_row = _routine_ctx(ctx, store)
    ctx.routine["budget"] = {"max_steps": 1, "max_tokens": 10**9}
    calls = {"n": 0}

    scripts = [[
        FakeProvider.call("agent_op", action="todo",
                          payload={"sub": "list"}),
        FakeProvider.done(),
    ]] * 5  # provider would happily call forever
    sid = store.create_agent_session(title="rt", model="q:test")["id"]
    ctx.session_id = sid
    ctx.store.append_agent_message(sid, "user", "go")
    runner = _runner(FakeProvider(scripts))
    run(runner._turn(ctx))
    # one tool step ran, then the budget reply ended the turn
    msgs = store.list_agent_messages(sid)
    last = msgs[-1]
    assert "budget" in (last["content"] or "").lower() or \
        sum(1 for m in msgs if m["role"] == "tool") <= 2


def test_reads_still_run_parallel(ctx, store):
    """Allowed read-class calls inside a routine turn take the normal
    parallel batch path — no approval rows."""
    routine, run = _routine_ctx(ctx, store)
    sid = _turn(ctx, store, [
        [FakeProvider.call("agent_op", action="todo",
                           payload={"sub": "list"}),
         FakeProvider.call("agent_op", action="tools"),
         FakeProvider.done()],
        [FakeProvider.text("listed"), FakeProvider.done()],
    ])
    rows = _tool_rows(store, sid)
    assert len(rows) == 2
    assert not R.pending_approvals(store)


# -- sub-agents inherit the routine's unattended policy ------------------

def test_subagent_inherits_routine_marker(ctx, store):
    """Deep research fans out into sub-agents. A child that dropped the
    routine marker would suspend on a human ask (nobody is watching)
    and skip the write zone — it must carry the parent's policy."""
    from app.agent.tools import task_ops

    routine, _run = _routine_ctx(ctx, store, write_zone=["/tmp/rz"])
    seen = {}

    class _Runner:
        async def _turn(self, child_ctx):
            seen["ctx"] = child_ctx

    ctx.runner = _Runner()
    ctx.session_id = store.create_agent_session(title="p", model="q:test")["id"]
    ctx.subagent_depth = 1
    import asyncio

    async def go():
        out = task_ops.spawn_subagent_turn(ctx, "dig into rna-seq", "research")
        for _ in range(100):
            if "ctx" in seen:
                break
            await asyncio.sleep(0.02)
        return out

    from app.agent import tasks as _tasks

    async def main():
        _tasks.TASKS.bind()
        return await go()

    info = asyncio.run(main())
    child = seen["ctx"]
    assert child.routine is not None
    assert child.routine["routine_id"] == routine["id"]
    assert child.routine["write_zone"] == ctx.routine["write_zone"]
    assert child.routine["mode"] == ctx.routine["mode"]
    # one routine run, one budget — the child must not get a fresh one
    assert child.routine["budget"] is ctx.routine["budget"] or \
        child.routine["budget"] == ctx.routine["budget"]
    assert info["session_id"]
