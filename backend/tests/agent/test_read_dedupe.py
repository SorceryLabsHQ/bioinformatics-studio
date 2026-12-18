# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Read-dedupe + streak nudge in tools.dispatch — identical read-class
calls within a session must point at the earlier result, mutations
must clear the memo, and long read streaks must surface a nudge."""

import threading

from app.agent.tools import dispatch
from app.agent.tools.base import _READ_STREAK_NUDGE, DISPATCH


def test_identical_read_returns_same_as(ctx):
    a = {"db": "nodes", "operation": "list"}
    r1 = dispatch(ctx, "db_query", dict(a))
    r2 = dispatch(ctx, "db_query", dict(a))
    assert r1.get("ok")
    assert r2.get("ok") and r2.get("same_as")


def test_arg_order_does_not_defeat_dedupe(ctx):
    r1 = dispatch(ctx, "db_query", {"db": "nodes", "operation": "list"})
    r2 = dispatch(ctx, "db_query", {"operation": "list", "db": "nodes"})
    assert r2.get("same_as")


def test_mutation_clears_memo(ctx, ws_id):
    a = {"action": "ls", "ws": ws_id, "path": "."}
    dispatch(ctx, "file_op", dict(a))
    dispatch(ctx, "file_op", {"action": "write", "ws": ws_id,
                              "path": "f.txt", "content": "x"})
    r = dispatch(ctx, "file_op", dict(a))
    assert not r.get("same_as")          # re-executed after the write


def test_time_varying_ops_never_deduped(ctx):
    a = {"db": "hub", "operation": "install_status",
         "params": {"install_id": "x"}}
    r1 = dispatch(ctx, "db_query", dict(a))
    r2 = dispatch(ctx, "db_query", dict(a))
    assert not r1.get("same_as") and not r2.get("same_as")


def test_read_streak_surfaces_a_nudge(ctx):
    for i in range(_READ_STREAK_NUDGE):
        # a non-catalog read: catalog lookups carry the stronger
        # discovery-budget hint instead (tested below)
        r = dispatch(ctx, "db_query",
                     {"db": "memory", "operation": "recall",
                      "params": {"query": f"topic {i}"}})
    assert "read-only calls" in (r.get("hint") or "")


def test_parallel_twins_run_once(ctx):
    """Same-batch parallel reads race through dispatch — the memo
    reservation must make the twin point at the in-flight call."""
    gate, ran = threading.Event(), {"n": 0}

    def slow_read(c, a):
        ran["n"] += 1
        gate.wait(5)
        return {"ok": True, "answer": 42}

    real = DISPATCH["canvas_read"]
    DISPATCH["canvas_read"] = slow_read
    try:
        out = {}
        a = {"action": "summary", "ws": "w", "path": "x"}
        t = threading.Thread(
            target=lambda: out.setdefault(
                "a", dispatch(ctx, "canvas_read", dict(a))))
        t.start()
        while ran["n"] == 0:          # first call is mid-flight
            pass
        out["b"] = dispatch(ctx, "canvas_read", dict(a))
        gate.set()
        t.join(5)
        assert ran["n"] == 1
        assert out["a"]["answer"] == 42
        assert out["b"].get("same_as")
    finally:
        DISPATCH["canvas_read"] = real


def test_failed_call_frees_its_slot(ctx):
    """A failed read must not pin the key — an identical retry executes."""
    calls = {"n": 0}

    def flaky(c, a):
        calls["n"] += 1
        return {"ok": calls["n"] > 1}

    real = DISPATCH["canvas_read"]
    DISPATCH["canvas_read"] = flaky
    try:
        a = {"action": "summary", "ws": "w", "path": "x"}
        r1 = dispatch(ctx, "canvas_read", dict(a))
        r2 = dispatch(ctx, "canvas_read", dict(a))
        assert not r1.get("ok") and r2.get("ok") and calls["n"] == 2
    finally:
        DISPATCH["canvas_read"] = real


def test_nodes_get_steers_to_get_many(ctx):
    ctx.store.set_setting("custom_nodes", {
        "p": {"name": "p", "nodes": {
            "n1": {"function_name": "n1", "language": "python",
                   "inputs": [], "outputs": [], "params": {},
                   "source_code": "def n1(): pass"}}}})
    r = dispatch(ctx, "db_query",
                 {"db": "nodes", "operation": "get",
                  "params": {"node_id": "custom:n1"}})
    assert "get_many" in (r.get("hint") or "")


# --- discovery budget -------------------------------------------------

def _lookup(ctx, i):
    return dispatch(ctx, "db_query", {
        "db": "nodes", "operation": "search",
        "params": {"query": f"capability {i}"}})


def test_lookup_budget_steers_then_refuses(ctx, monkeypatch):
    monkeypatch.setenv("SORCERY_AGENT_LOOKUP_LIMIT", "6")
    res = [_lookup(ctx, i) for i in range(8)]
    assert all(r.get("ok") for r in res[:6])
    assert "lookups spent" in res[2]["hint"]          # steer at half
    assert res[6]["error"]["code"] == "lookup_budget"  # refused, not run
    assert res[7]["error"]["code"] == "lookup_budget"


def test_progress_reopens_lookups_but_terminal_and_todo_do_not(
        ctx, ws_id, monkeypatch):
    monkeypatch.setenv("SORCERY_AGENT_LOOKUP_LIMIT", "4")
    for i in range(4):
        _lookup(ctx, i)
    # bookkeeping is not progress — still refused afterwards
    dispatch(ctx, "agent_op", {"action": "todo",
                               "payload": {"op": "add", "text": "x"}})
    assert _lookup(ctx, 10)["error"]["code"] == "lookup_budget"
    # a real write reopens the budget
    w = dispatch(ctx, "file_op", {"action": "write", "ws": ws_id,
                                  "path": "out.txt", "payload": {"content": "x"}})
    assert w.get("ok")
    assert _lookup(ctx, 11).get("ok")


def test_data_acquisition_never_counts(ctx, ws_id, monkeypatch):
    monkeypatch.setenv("SORCERY_AGENT_LOOKUP_LIMIT", "3")
    dispatch(ctx, "file_op", {"action": "write", "ws": ws_id,
                              "path": "d.txt", "payload": {"content": "x"}})
    for _ in range(3):
        _lookup(ctx, _)
    # reading file CONTENT and graph/memory is the work, not discovery
    for i in range(6):
        r = dispatch(ctx, "db_query", {"db": "memory", "operation": "recall",
                                       "params": {"query": f"q{i}"}})
        assert r.get("error", {}).get("code") != "lookup_budget"
    r = dispatch(ctx, "file_op", {"action": "read", "ws": ws_id,
                                  "path": "d.txt"})
    assert r.get("ok")


def test_lookup_limit_zero_disables(ctx, monkeypatch):
    monkeypatch.setenv("SORCERY_AGENT_LOOKUP_LIMIT", "0")
    assert all(_lookup(ctx, i).get("ok") for i in range(40))


def test_status_polls_count_and_progress_refills_half(ctx, ws_id, monkeypatch):
    monkeypatch.setenv("SORCERY_AGENT_LOOKUP_LIMIT", "8")
    for i in range(8):
        dispatch(ctx, "db_query", {"db": "hub", "operation": "install_status",
                                   "params": {"install_id": f"x{i}"}})
    assert _lookup(ctx, 0)["error"]["code"] == "lookup_budget"
    dispatch(ctx, "file_op", {"action": "write", "ws": ws_id,
                              "path": "o.txt", "payload": {"content": "x"}})
    oks = [_lookup(ctx, 20 + i).get("ok") for i in range(6)]
    assert oks == [True] * 4 + [False] * 2     # refilled 4, not all 8
