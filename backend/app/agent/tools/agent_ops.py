# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""agent_op + ask_user — the agent's own utilities and the prompt channel.

agent_op.todo is a session worklist persisted on the store (survives
compaction AND restart — it's the agent's memory of what it was doing).
agent_op.notify pushes a user-facing notice over the bus.

ask_user suspends the turn until the human answers — the loop wires
ctx.pending_ask (an asyncio.Future keyed by ask id, resolved by the
asks endpoint); the question is persisted as an assistant message so a
reconnecting client sees the pending question, not a silent wait.
"""

from __future__ import annotations

import asyncio
import os
import time
import uuid
from typing import Any

from .. import cron as _cron
from ...core import notifications as _ntf
from .base import (DISPATCH, OP_CLASS, Pending, ToolContext, ToolError,
                   TODO_ALIASES, err, ok, register, sub_action)


def _todo_key(ctx: ToolContext) -> str:
    return f"agent.todo.{ctx.session_id}"


def _todo_list(ctx: ToolContext) -> list[dict[str, Any]]:
    v = ctx.store.get_setting(_todo_key(ctx), scope="user")
    items = v if isinstance(v, list) else []
    # legacy rows carry only done:bool — every item also reports a
    # status now (pending|running|done) so the UI can show progress
    for it in items:
        it.setdefault("status", "done" if it.get("done") else "pending")
    return items


def agent_op(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    action = str(args.get("action") or "")
    payload = args.get("payload") or {}

    if action == "todo":
        if not isinstance(payload, dict):
            raise ToolError("bad_args", "todo needs an object payload")
        sub = sub_action(payload)
        sub = TODO_ALIASES.get(sub, sub)
        items = _todo_list(ctx)
        if "add" in payload:
            if sub != "add" or set(payload) != {"add"}:
                raise ToolError("bad_args", 'use payload={"add":["task", …]}')
            batch = payload["add"]
            if not isinstance(batch, list) or not batch or len(batch) > 50:
                raise ToolError("bad_args", "todo add needs 1–50 items")
            texts = [v.get("text") if isinstance(v, dict) else v for v in batch]
            if any(not isinstance(t, str) or not t.strip() for t in texts):
                raise ToolError("bad_args", "todo items need non-empty text")
            added = [{"id": uuid.uuid4().hex[:8], "text": t.strip(),
                      "done": False, "status": "pending"} for t in texts]
            ctx.store.set_setting(_todo_key(ctx), items + added, scope="user")
            return ok(added)
        if sub == "add":
            text = next((str(payload[k]) for k in
                         ("text", "content", "task", "title", "item")
                         if payload.get(k)), "")
            if not text:
                raise ToolError("bad_args", "todo add needs payload.text")
            item = {"id": uuid.uuid4().hex[:8], "text": text,
                    "done": False, "status": "pending"}
            items.append(item)
            ctx.store.set_setting(_todo_key(ctx), items, scope="user")
            return ok(item)
        if sub == "list":
            if set(payload) - {"action", "op", "operation", "sub", "type"}:
                raise ToolError(
                    "bad_args", 'todo needs {"action":"add","text":"task"}, '
                    '{"add":["task", …]}, or {"action":"list"}')
            return ok(items)
        if sub in ("start", "doing", "running", "done", "reopen", "undo", "pending"):
            if not any(it["id"] == payload.get("id") for it in items):
                raise ToolError("not_found", "todo id not found; list items first")
        if sub in ("start", "doing", "running"):
            tid = str(payload.get("id") or "")
            hit = False
            for it in items:
                if it.get("id") == tid:
                    it["status"] = "running"
                    it["done"] = False
                    hit = True
                elif it.get("status") == "running":
                    # one item runs at a time — the UI shows a single
                    # spinner, not a list of half-claimed tasks
                    it["status"] = "pending"
            if hit:
                ctx.store.set_setting(_todo_key(ctx), items, scope="user")
            return ok({"id": tid, "status": "running" if hit else "missing"})
        if sub == "done":
            tid = str(payload.get("id") or "")
            for it in items:
                if it.get("id") == tid:
                    it["done"] = True
                    it["status"] = "done"
            ctx.store.set_setting(_todo_key(ctx), items, scope="user")
            return ok({"id": tid})
        if sub in ("reopen", "undo", "pending"):
            tid = str(payload.get("id") or "")
            for it in items:
                if it.get("id") == tid:
                    it["done"] = False
                    it["status"] = "pending"
            ctx.store.set_setting(_todo_key(ctx), items, scope="user")
            return ok({"id": tid})
        if sub == "clear":
            ctx.store.delete_setting(_todo_key(ctx), scope="user")
            return ok({"cleared": len(items)})
        return err(
            "unknown_action",
            f"todo '{sub}' — add|start|done|reopen|list|clear")

    if action == "notify":
        text = str(payload.get("text") or "")
        if not text:
            raise ToolError("bad_args", "notify needs payload.text")
        _ntf.push(ctx.store, ctx.bus, ctx.user_id,
                  kind="agent", title="Agent", body=text,
                  status="info", data={"session_id": ctx.session_id})
        return ok({"notified": True})

    if action == "wait":
        # in-turn sleep for polling — the agent picks the interval,
        # the card shows a countdown (ctx.progress), and a user message
        # or a stopped turn wakes it early. Long check-ins belong on
        # cron, not a held-open turn.
        try:
            secs = float(payload.get("seconds")
                         or payload.get("secs") or 0)
        except (TypeError, ValueError):
            secs = 0
        if secs <= 0:
            raise ToolError(
                "bad_args",
                "wait needs payload.seconds — for check-ins beyond "
                "the cap use agent_op.cron instead")
        cap = float(os.environ.get("SORCERY_AGENT_WAIT_MAX", "3600"))
        capped = secs > cap
        secs = min(secs, cap)
        reason = str(payload.get("reason") or payload.get("note") or "")
        try:
            base = max(
                (r["id"] for r in
                 ctx.store.list_agent_messages(ctx.session_id)),
                default=0)
        except Exception:
            base = 0
        deadline = time.monotonic() + secs
        next_note = 0.0
        woke: str | None = None
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                break
            if ctx.progress and time.monotonic() >= next_note:
                next_note = time.monotonic() + 2.0
                ctx.progress(f"waiting — {int(left)}s left"
                             + (f" ({reason})" if reason else ""))
            time.sleep(min(0.5, left))
            try:
                if any(r["role"] == "user" and r["id"] > base
                       and not (r.get("meta") or {}).get("system_nudge")
                       for r in ctx.store.list_agent_messages(
                           ctx.session_id)):
                    woke = "new user message — answer it"
                    break
            except Exception:
                pass
            task = getattr(getattr(ctx, "runner", None),
                           "_tasks", {}).get(ctx.session_id)
            if task is not None and task.done():
                woke = "turn stopped"
                break
        waited = round(secs - max(0.0, deadline - time.monotonic()), 1)
        out: dict[str, Any] = {"waited_s": waited}
        if woke:
            out["woke_early"] = woke
        if capped:
            out["capped_at_s"] = int(cap)
        return ok(out)

    if action == "tools":
        # self-discovery — which tools + op classes exist right now;
        # survives compaction because it's a live query, not memory
        from ..catalog import op_names
        rows = [{"tool": n,
                 "ops": sorted({a for (t, a) in OP_CLASS
                                if t == n and a != "*"})}
                for n in sorted(DISPATCH)]
        return ok({"tools": rows, "catalog": op_names()})

    if action == "cron":
        sub = sub_action(payload)
        if sub == "list":
            return ok(_cron.list_entries(ctx.store))
        if sub == "create":
            task = str(payload.get("task") or "").strip()
            if not task:
                raise ToolError("bad_args",
                                "cron create needs payload.task")
            return ok(_cron.create(
                ctx.store, ctx.user_id, task,
                float(payload.get("interval_seconds") or 3600),
                str(payload.get("name") or "")))
        if sub == "delete":
            cid = str(payload.get("id") or "")
            if not _cron.delete(ctx.store, cid):
                raise ToolError("not_found", f"no cron '{cid}'")
            return ok({"deleted": cid})
        if sub == "set":
            cid = str(payload.get("id") or "")
            if not _cron.set_enabled(
                    ctx.store, cid, bool(payload.get("enabled", True))):
                raise ToolError("not_found", f"no cron '{cid}'")
            return ok({"id": cid,
                       "enabled": bool(payload.get("enabled", True))})
        return err("unknown_action",
                   f"cron '{sub}' — create|list|delete|set")

    if action == "routine":
        from .. import labs_sync as _labs
        from .. import routines as _R
        mirror = _labs.mirror_fn(
            getattr(ctx.hub, "state", None), ctx.user_id)
        sub = sub_action(payload)
        if sub == "list":
            return ok({"routines": _R.list_routines(ctx.store)})
        if sub == "get":
            rid = str(payload.get("id") or "")
            r = _R.get_routine(ctx.store, rid)
            if r is None:
                raise ToolError("not_found", f"no routine '{rid}'")
            return ok({"routine": r})
        if sub == "runs":
            return ok({"runs": _R.list_runs(
                ctx.store, str(payload.get("id") or ""))})
        if sub == "approvals":
            return ok({"approvals": _R.pending_approvals(ctx.store)})
        if sub == "versions":
            return ok({"versions": _R.list_versions(
                ctx.store, str(payload.get("id") or ""))})
        if sub == "create":
            try:
                spec = dict(payload.get("spec")
                            or payload.get("routine") or {})
                return ok({"routine": _R.create_routine(
                    ctx.store, spec,
                    base_dir=ctx.home_dir or next(
                        (str(f.path) for f in ctx.workspaces.list()),
                        None), mirror=mirror)})
            except ValueError as e:
                raise ToolError("bad_args", str(e))
        if sub in ("update", "enable", "disable"):
            rid = str(payload.get("id") or "")
            patch = ({"enabled": sub == "enable"}
                     if sub in ("enable", "disable")
                     else dict(payload.get("patch") or {}))
            try:
                r = _R.patch_routine(
                    ctx.store, rid, patch,
                    base_dir=ctx.home_dir or next(
                        (str(f.path) for f in ctx.workspaces.list()),
                        None), mirror=mirror)
            except ValueError as e:
                raise ToolError("bad_args", str(e))
            if r is None:
                raise ToolError("not_found", f"no routine '{rid}'")
            return ok({"routine": r})
        if sub == "delete":
            rid = str(payload.get("id") or "")
            routine = _R.get_routine(ctx.store, rid)
            if routine and routine.get("builtin"):
                raise ToolError(
                    "forbidden", "built-in agents can't be deleted")
            if not _R.delete_routine(ctx.store, rid, mirror=mirror):
                raise ToolError("not_found", f"no routine '{rid}'")
            return ok({"deleted": rid})
        if sub == "restore":
            r = _R.restore_version(ctx.store, str(payload.get("id") or ""),
                                   int(payload.get("version") or 0))
            if r is None:
                raise ToolError("not_found", "no such routine version")
            return ok({"routine": r})
        if sub == "run":
            sched = getattr(ctx.runner, "routine_scheduler", None)
            rid = str(payload.get("id") or "")
            routine = _R.get_routine(ctx.store, rid)
            if routine is None:
                raise ToolError("not_found", f"no routine '{rid}'")
            if sched is None:
                return err("unavailable", "routine scheduler not running")
            run = sched.fire(ctx.user_id, routine, "manual",
                             f"manual:{uuid.uuid4().hex[:8]}",
                             {"trigger": "agent_op"})
            if run is None:
                return err("busy", "routine is busy, cooling down, "
                                   "or fire-capped")
            return ok({"run": run})
        if sub == "resolve_approval":
            sched = getattr(ctx.runner, "routine_scheduler", None)
            if sched is None:
                return err("unavailable", "routine scheduler not running")
            row = sched.resolve_approval(
                ctx.user_id, str(payload.get("id") or ""),
                bool(payload.get("approved")))
            if row is None:
                raise ToolError("not_found",
                                "approval not found or already resolved")
            return ok({"approval": row})
        return err(
            "unknown_action",
            f"routine '{sub}' — list|get|runs|approvals|versions|"
            "create|update|enable|disable|delete|restore|run|"
            "resolve_approval")

    return err("unknown_action",
               f"agent_op '{action}' — todo|notify|wait|tools|cron|routine")


def ask_user(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any] | Pending:
    # small models routinely send query/prompt/text for question —
    # accept the common aliases rather than failing the turn
    question = next(
        (str(args[k]) for k in ("question", "query", "prompt", "text")
         if args.get(k)), "")
    if not question:
        got = ", ".join(sorted(args)) or "none"
        return err(
            "bad_args",
            f"ask_user needs question (string) — optional options "
            f"(string[]); got keys: [{got}]")
    options = args.get("options") or []

    ask_id = f"ask-{uuid.uuid4().hex[:12]}"
    # the future binds on the event loop in loop._resolve — dispatch may
    # run in a worker thread where no loop is running
    fut: asyncio.Future | None = None

    if ctx.pending_ask is None:
        return err("unavailable",
                   "ask_user needs an attached UI — no ask channel "
                   "is wired in this context")
    return ctx.pending_ask(Pending(
        kind="question",
        request_id=ask_id,
        future=fut,
        display={"question": question, "options": options},
    ))


register("agent_op", agent_op, {
    "todo": "mutate", "notify": "read", "tools": "read",
    "wait": "read", "cron": "mutate", "routine": "mutate",
    "*": "mutate"})
register("ask_user", ask_user, {"*": "read"})
