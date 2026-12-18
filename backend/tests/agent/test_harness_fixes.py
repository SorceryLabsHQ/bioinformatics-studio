# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Harness fixes behind 'the model is dumb sometimes': agent shells
start in the user's workspace (not the studio's own folder), terminal
reads can't flood a turn, and the turn budget charges new tokens, not
the fixed system prompt re-sent every step."""

from app.agent.loop import _new_tokens, _reply_text

TURN_TOKEN_BUDGET = 250_000   # the cap a deployment may opt into
from app.agent.tools import dispatch as tool_dispatch
from app.agent.tools import terminal_ops as T


class Sess:
    def __init__(self, sid, owner, cwd, lines=0):
        self.id, self.owner, self.cwd = sid, owner, cwd
        self.alive, self.pid, self.rows, self.cols = True, 1, 24, 80
        self.writes = []
        self.scrollback = [f"line {i}\n".encode() for i in range(lines)]

    def write(self, data):
        self.writes.append(data)


class Term:
    def __init__(self, lines=0):
        self.sessions, self.lines = {}, lines

    def get_or_create(self, sid, rows, cols, cwd, owner, runas, tmux):
        s = self.sessions.setdefault(sid, Sess(sid, owner, cwd, self.lines))
        return s

    def list(self):
        return []


def call(ctx, **args):
    return tool_dispatch(ctx, "terminal_op", args)


def test_spawn_defaults_to_the_first_workspace_root(ctx):
    ctx.terminal = Term()
    root = str(ctx.workspaces.list()[0].path)
    r = call(ctx, action="spawn", session="a")
    assert r["ok"] and r["result"]["cwd"] == root
    # an explicit folder still wins
    r = call(ctx, action="spawn", session="b", payload={"cwd": "/tmp"})
    assert r["result"]["cwd"] == "/tmp"
    # auto-spawn through write/read lands there too (the failure seen live)
    call(ctx, action="write", session="c", payload={"text": "pwd"})
    assert ctx.terminal.sessions["c"].cwd == root


def test_default_cwd_survives_no_workspaces(ctx):
    class NoWs:
        def list(self):
            raise RuntimeError("boom")
    ctx.workspaces = NoWs()
    ctx.terminal = Term()
    assert call(ctx, action="spawn", session="x")["ok"]


def test_terminal_read_is_capped_and_says_what_was_dropped(ctx):
    ctx.terminal = Term(lines=1000)
    call(ctx, action="spawn", session="t")
    out = call(ctx, action="read", session="t",
               payload={"lines": 500})["result"]["scrollback"]
    assert out.splitlines()[0].startswith("[800 earlier line(s) omitted")
    assert out.count("line ") == T.READBACK_MAX
    assert "line 999" in out and "line 799" not in out
    # a monster single line can't blow the budget either
    ctx.terminal.sessions["t"].scrollback = [b"x" * 100_000]
    big = call(ctx, action="read", session="t")["result"]["scrollback"]
    assert len(big) <= T.READBACK_CHARS + 5


def test_agent_terminal_spawns_and_runs_demoted(ctx, monkeypatch, tmp_path):
    """Server-tier regression: the agent must not get backend-uid shell
    authority when the app user is OS-bound. PTY creation threads the
    bound account through, and one-shot commands go through demote_exec."""
    ctx.os_username = "bounduser"
    seen = []

    class RecordingTerm(Term):
        def get_or_create(self, sid, rows, cols, cwd, owner, runas, tmux):
            seen.append(("spawn", runas))
            return super().get_or_create(
                sid, rows, cols, cwd, owner, runas, tmux)

    ctx.terminal = RecordingTerm()
    call(ctx, action="spawn", session="bound")
    assert seen == [("spawn", "bounduser")]

    calls = []

    def fake_demote(argv, runas, cwd=None):
        calls.append((argv, runas, cwd))
        return argv

    monkeypatch.setattr(T, "demote_exec", fake_demote)
    out = call(ctx, action="run", payload={
        "cmd": "printf terminal-ok", "cwd": str(tmp_path)})
    assert out["ok"] and out["result"]["stdout_tail"] == "terminal-ok"
    assert calls and calls[0][1] == "bounduser"
    assert calls[0][0][:2] == ["/bin/sh", "-c"]


def test_agent_terminal_run_fails_closed_when_demotion_fails(ctx, monkeypatch):
    ctx.os_username = "bounduser"
    ctx.terminal = Term()

    def boom(argv, runas, cwd=None):
        raise PermissionError("no demotion")

    monkeypatch.setattr(T, "demote_exec", boom)
    out = call(ctx, action="run", payload={"cmd": "echo must-not-run"})
    assert out["error"]["code"] == "demotion_failed"


def test_run_never_inherits_backend_secrets(ctx, monkeypatch):
    """Secret-leak regression: deployment keys in the backend env must
    not reach the one-shot shell — output persists in transcripts where
    a later prompt injection could read it back."""
    import os
    ctx.terminal = Term()
    monkeypatch.setenv("SORCERY_GW_API_KEY", "sk-test-secret")
    monkeypatch.setenv("ZAI_API_KEY", "zai-test-secret")
    monkeypatch.setenv("SORCERY_INGEST_KEY", "ingest-test-secret")
    out = call(ctx, action="run", payload={
        "cmd": "echo gw=$SORCERY_GW_API_KEY zai=$ZAI_API_KEY ing=$SORCERY_INGEST_KEY"})
    assert out["ok"]
    tail = out["result"]["stdout_tail"]
    assert "sk-test-secret" not in tail
    assert "zai-test-secret" not in tail
    assert "ingest-test-secret" not in tail
    # the expansions happened but found nothing — whitelisted out
    assert "gw= zai= ing=" in tail
    # non-secret session shaping still passes through
    monkeypatch.setenv("PATH", os.environ.get("PATH", "/usr/bin"))
    out2 = call(ctx, action="run", payload={"cmd": "echo path-ok-$HOME"})
    assert "path-ok-" in out2["result"]["stdout_tail"]


def test_budget_charges_new_tokens_not_the_resent_prompt():
    # step 1: the whole 12k prompt; later steps only what grew
    assert _new_tokens({"prompt_tokens": 12_000, "eval_tokens": 300}, 0) == 12_300
    assert _new_tokens({"prompt_tokens": 14_000, "eval_tokens": 200}, 12_000) == 2_200
    # compaction shrank the prompt: never negative
    assert _new_tokens({"prompt_tokens": 9_000, "eval_tokens": 100}, 14_000) == 100
    assert _new_tokens({}, 5_000) == 0


def test_a_healthy_20_step_task_no_longer_hits_the_budget():
    spent, prev, prompt = 0, 0, 12_000
    for _ in range(20):                       # each step adds ~1.5k of results
        spent += _new_tokens({"prompt_tokens": prompt, "eval_tokens": 300}, prev)
        prev, prompt = prompt, prompt + 1_500
    assert spent < TURN_TOKEN_BUDGET
    # old accounting (full prompt each step) would have blown past it
    old = sum(12_000 + 1_500 * i + 300 for i in range(20))
    assert old > TURN_TOKEN_BUDGET


def test_budget_stop_message_is_informative():
    msg = _reply_text("budget_limit", steps=14, tokens="251,000")
    assert "14 tool steps" in msg and "251,000" in msg and "continue" in msg


def test_db_help_lists_ops_params_and_the_guide(ctx):
    from app.agent.catalog import dispatch as cat, op_class
    out = cat(ctx, "graph", "help", {})["result"]
    ops = {o["op"]: o for o in out["operations"]}
    assert "resolve_entities" in ops and "dry_run" in ops["resolve_entities"]["params"]
    assert ops["add_edge"]["kind"] == "write" and ops["hubs"]["kind"] == "read"
    assert "Which graph" in out["guide"]               # the long guide lives here
    prof = cat(ctx, "profile", "help", {})["result"]
    assert "NARROWEST" in prof["guide"] or "scope" in prof["guide"]
    # a db with no hand-written guide still gets generated signatures
    mem = cat(ctx, "memory", "help", {})["result"]
    assert "guide" not in mem and {o["op"] for o in mem["operations"]} >= {"remember", "recall"}
    assert op_class("graph", "help") == "read"
    assert op_class("nope", "help") == "unknown"


def test_runbook_inventory_counts_nodes_in_one_call(ctx):
    import json
    from pathlib import Path
    root = Path(ctx.workspaces.list()[0].path)

    def rb(rel, n, edges=0, kind="script"):
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps({"nodes": [{"id": f"n{i}", "kind": kind}
                                           for i in range(n)],
                                 "edges": [{}] * edges}))
    rb("a.runbook", 3, 2)
    rb("sub/b.runbook", 5, 4, kind="router")
    rb("node_modules/x/skip.runbook", 99)          # vendored: ignored
    (root / "bad.runbook").write_text("{not json")
    out = tool_dispatch(ctx, "runbook_op", {"action": "inventory"})
    assert out["ok"], out
    r = out["result"]
    assert [x["path"] for x in r["runbooks"]] == ["sub/b.runbook", "a.runbook"]
    assert r["total_nodes"] == 8 and r["total_edges"] == 6
    assert r["runbooks"][0]["kinds"] == {"router": 5}
    assert r["unreadable"] == ["bad.runbook: JSONDecodeError"]
    assert r["count"] == 3
