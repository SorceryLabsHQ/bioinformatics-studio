# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""tool=task_op — background tasks and sub-agent sessions.

spawn(kind=task)     — run a python-side coroutine detached
spawn(kind=subagent) — a child agent session running its own turn
                       with the parent's ctx; mode narrows, never
                       widens (the child can't exceed the caller's
                       gate — flags are shared per user, so the
                       ladder applies verbatim)

The durable list lives in the store (agent.tasks) — status survives
restarts; live cancellation uses the in-process handle registry.
"""

from __future__ import annotations

import os
from typing import Any

from .. import tasks as _tasks
from .base import ToolContext, ToolError, ok


def _effective_mode(ctx: ToolContext) -> str:
    """The mode this ctx's gate actually applies — flags' mode narrowed
    by any inherited ceiling. Deferred import: gate → tools → here."""
    from ..gate import MODE_ORDER
    v = ctx.store.get_setting("agent.flags")
    mode = str(v.get("permission_mode") or "adept") \
        if isinstance(v, dict) else "adept"
    ceiling = getattr(ctx, "mode_ceiling", None)
    if ceiling and MODE_ORDER.get(ceiling, 3) < MODE_ORDER.get(mode, 1):
        return ceiling
    return mode


def _list(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    return ok({"tasks": _tasks.list_tasks(
        ctx.store, status=args.get("status"),
        limit=int(args.get("limit", 50)))})


def _status(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    tid = str(args.get("task_id") or "")
    for t in _tasks.list_tasks(ctx.store, limit=500):
        if t["id"] == tid:
            return ok(t)
    raise ToolError("not_found", f"no task {tid}")


def _cancel(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    tid = str(args.get("task_id") or "")
    if not _tasks.TASKS.cancel(ctx.store, tid):
        raise ToolError("not_found", f"no live task {tid}")
    return ok({"cancelled": tid})


MAX_SUBAGENT_DEPTH = int(os.environ.get("SORCERY_SUBAGENT_DEPTH", "3"))


def spawn_subagent_turn(ctx: ToolContext, task_text: str,
                        name: str = "") -> dict[str, Any]:
    """Create a child agent session and drive one turn against it —
    shared by task_op.spawn and the cron scheduler. Returns the ids
    the caller reports ({task_id, session_id})."""
    depth = int(getattr(ctx, "subagent_depth", 0) or 0)
    if depth >= MAX_SUBAGENT_DEPTH:
        raise ToolError(
            "gated",
            f"sub-agent depth limit ({MAX_SUBAGENT_DEPTH}) — children "
            "can't spawn further sub-agents from here")
    runner = getattr(ctx, "runner", None)
    if runner is None:
        raise ToolError("unavailable", "sub-agents need the agent runner")
    # the child runs the PARENT session's model — spawning a sub-agent
    # must not silently swap the caller's pick for the env default
    # (ollama qwen3.5:0.8b). Order: parent session → user's agent.model
    # default → SORCERY_AGENT_MODEL in _turn's _default_model()
    parent = ctx.store.get_agent_session(ctx.session_id) or {}
    child = ctx.store.create_agent_session(
        title=(name or task_text)[:60],
        model=parent.get("model")
        or ctx.store.get_setting("agent.model"),
        # spawned inside a routine run — its tab wears the agent's
        # avatar like the routine's own chats
        routine_id=(ctx.routine or {}).get("routine_id"))
    ctx.store.append_agent_message(child["id"], "user", task_text)
    child_ctx = ToolContext(
        store=ctx.store, workspaces=ctx.workspaces, files=ctx.files,
        terminal=ctx.terminal, orch=ctx.orch, bus=ctx.bus,
        packages=ctx.packages, hub=ctx.hub,
        user_id=ctx.user_id, session_id=child["id"],
        os_username=ctx.os_username, home_dir=ctx.home_dir)
    child_ctx.runner = runner
    child_ctx.subagent_depth = depth + 1
    # mode narrows: the child's ceiling is its parent's EFFECTIVE mode
    # (already narrowed by any ancestor ceiling) — it can only drop
    child_ctx.mode_ceiling = _effective_mode(ctx)
    # an unattended routine's children stay unattended — same approval
    # rows, write zone and budget limits, never a human ask that hangs
    child_ctx.routine = getattr(ctx, "routine", None)

    async def drive() -> str:
        await runner._turn(child_ctx)   # noqa: SLF001 — same package, same loop
        msgs = ctx.store.list_agent_messages(child["id"])
        last = next((m for m in reversed(msgs)
                     if m["role"] == "assistant"), None)
        return (last or {}).get("content", "")

    info = _tasks.TASKS.spawn(
        ctx.store, name or "subagent", drive(),
        kind="subagent", session_id=child["id"],
        parent_session=ctx.session_id)
    return {"task_id": info.id, "session_id": child["id"]}


def _spawn_subagent(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    """A child agent turn in its own session — the loop's AgentRunner
    drives it; the parent gets the session id to poll."""
    task_text = str(args.get("task") or "").strip()
    if not task_text:
        raise ToolError("bad_args", "spawn needs a task description")
    return ok(spawn_subagent_turn(
        ctx, task_text, str(args.get("name") or "")))


def _read(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    """A subagent's transcript tail — how the parent checks what the
    child produced without joining its session."""
    sid = str(args.get("session_id") or "")
    msgs = ctx.store.list_agent_messages(sid)
    if not msgs:
        raise ToolError("not_found", f"no session {sid}")
    tail = [{"role": m["role"], "content": (m.get("content") or "")[:2000]}
            for m in msgs[-int(args.get("limit", 20)):]]
    return ok({"session_id": sid, "messages": tail})


def handle(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    action = str(args.get("action") or "")
    if action == "spawn":
        if str(args.get("kind") or "subagent") != "subagent":
            raise ToolError("bad_args",
                            "task kind 'subagent' is implemented; "
                            "generic coroutine spawns are internal")
        return _spawn_subagent(ctx, args)
    table = {"list": _list, "status": _status, "cancel": _cancel,
             "read": _read}
    fn = table.get(action)
    if fn is None:
        raise ToolError(
            "bad_args",
            f"task_op needs action in {sorted(table) | {'spawn'}}")
    return fn(ctx, args)


from .base import register  # noqa: E402

register("task_op", handle, classes={
    "list": "read", "status": "read", "read": "read",
    "spawn": "mutate", "cancel": "mutate",
})
