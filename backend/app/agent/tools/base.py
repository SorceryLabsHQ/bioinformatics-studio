# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Tool dispatch — the agent's consolidated op surface.

Every tool the model can call routes through DISPATCH: name -> handler
taking (ctx, args) and returning the uniform result envelope

    {"ok": True, "result": ..., "state_after": {...}}      or
    {"ok": False, "error": {"code": ..., "message": ...}}

so the agent parses structure, never prose. Handlers are sync fns the
loop runs in a thread (FileService/Store are sync); async-capable
ops (ask_user) return a Pending for the loop to resolve.

Permission classes are declared HERE, next to the ops they class —
the gate reads the same table so what the prompt says and what the
gate does can't drift (the 'say lytic in chat' bug class).
"""

from __future__ import annotations

from dataclasses import dataclass, field
import json
import threading
from pathlib import Path
from typing import Any, Callable

from ...files.errors import EtagMismatchError, FileError


@dataclass
class ToolContext:
    """Per-turn service handles — resolved once per message, passed to
    every op. None-able: a missing service degrades that tool family
    to a clean error, not a crash."""
    store: Any            # user Store
    workspaces: Any       # WorkspaceManager
    files: Any            # FileService
    terminal: Any         # TerminalService | None
    orch: Any             # OrchestratorService | None
    bus: Any              # EventBus
    packages: Any = None  # PackageService | None — env list/resolve
    hub: Any = None       # HubClient | None — registry reads + installs
    user_id: str = ""
    session_id: str = ""
    # user-lite fields PackageService.envs(user) needs — env discovery
    # is per-OS-user (home venvs demote to the owning account)
    os_username: str | None = None
    home_dir: str | None = None
    # set by the loop each call — the gate's answer to 'who asked'
    pending_ask: Callable[..., Any] | None = field(default=None, repr=False)
    # the driving AgentRunner — task_op spawns sub-agent turns through it
    runner: Any = field(default=None, repr=False)
    # sub-agent lineage — a child's gate ceiling (narrows, never
    # widens) and its spawn depth so children can't recurse forever
    mode_ceiling: str | None = None
    subagent_depth: int = 0
    # set by the loop once the session model is resolved — vision-only
    # ops (studio ngl snapshot) fail fast on text-only models
    supports_vision: bool = False
    # read-dedupe memo — identical read-class calls point at the first
    # result instead of re-executing; cleared by any mutate. Lives on
    # the ctx so it dies with the turn. The loop runs same-batch reads
    # in parallel threads, so check+reserve goes under the lock.
    dedupe_memo: dict = field(default_factory=dict, repr=False)
    dedupe_lock: Any = field(default_factory=threading.Lock, repr=False)
    read_streak: int = field(default=0, repr=False)
    call_count: int = field(default=0, repr=False)
    # catalog/workspace lookups since the last real progress call —
    # the discovery budget (see _is_lookup)
    lookups: int = field(default=0, repr=False)
    # wired by the loop before each dispatch — long ops can publish
    # agent.tool_progress notes keyed to their call id; None in tests
    progress: Callable[[str], None] | None = field(
        default=None, repr=False)
    # set by RoutineScheduler._spawn — a routine turn maps gate
    # asks onto durable approval rows, enforces write_zone/auto
    # rules, and applies the per-run step/token budget
    routine: dict[str, Any] | None = None


def open_file(ctx: ToolContext, ws: str, path: str) -> None:
    """A tool just birthed a workspace file — tell the UI to open it in
    a file tab (files.open → workbench.openFile). Best-effort: a dead
    bus must never turn a successful write into a tool error."""
    try:
        ctx.bus.publish("files.open", {"ws": str(ws), "path": str(path)},
                        owner=ctx.user_id)
    except Exception:
        pass


def ok(result: Any = None, *, state_after: Any = None) -> dict[str, Any]:
    out: dict[str, Any] = {"ok": True}
    if result is not None:
        out["result"] = result
    if state_after is not None:
        out["state_after"] = state_after
    return out


def err(code: str, message: str, **extra: Any) -> dict[str, Any]:
    e: dict[str, Any] = {"code": code, "message": message}
    e.update(extra)
    return {"ok": False, "error": e}


class ToolError(Exception):
    """Raised inside an op → becomes err(code, msg) in the envelope."""
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class Pending:
    """An op that suspends the turn until something outside resolves
    it — ask_user waiting on a human, or a permission gate waiting on
    an approval. The loop awaits `future`, then wraps the resolution
    as the op's result. `kind` tells the UI what it's answering."""
    kind: str            # "question" | "permission"
    request_id: str
    future: Any          # asyncio.Future
    display: dict[str, Any] = field(default_factory=dict)
    # owning user — the asks endpoints scope list/resolve by it, so one
    # user's session can't see or answer another's pending asks
    owner: str | None = None


_SUB_KEYS = ("action", "op", "operation", "sub", "type")
# todo-only verb synonyms — cron has its own `create`, so these must
# not be applied inside sub_action
TODO_ALIASES = {
    "create": "add", "new": "add",
    "complete": "done", "completed": "done", "finish": "done",
    "in_progress": "start", "begin": "start",
}


def sub_action(payload: Any, default: str = "list") -> str:
    """The verb inside an agent_op payload (todo/cron). Small models
    send it as op/operation/type instead of `action`, or just send
    {text}; reading only `action` made those calls silently fall back
    to `list` — an add that returned ok and added nothing. The gate
    uses this too, so an aliased mutate can't classify as a read."""
    if not isinstance(payload, dict):
        return default
    for k in _SUB_KEYS:
        v = payload.get(k)
        if isinstance(v, str) and v.strip():
            return v.strip().lower()
    return "add" if payload.get("text") or "add" in payload else default


def require(ctx: Any, attr: str, what: str) -> Any:
    v = getattr(ctx, attr, None)
    if v is None:
        raise ToolError("unavailable", f"{what} is not available in this context")
    return v


def ws_id(ctx: ToolContext, ws: Any) -> str:
    """Agent-supplied workspace handle → a registered folder id.

    The context shows 32-hex ids; models mistype them. Accept the id
    verbatim, the folder NAME (what the user calls it), a unique id
    prefix, or a ≤2-char near-miss — else fail listing the real ids
    instead of a bare 'not registered'."""
    raw = str(ws or "")
    mgr = getattr(ctx, "workspaces", None)
    if mgr is None or not raw:
        return raw
    try:
        folders = list(mgr.list())
    except Exception:
        return raw
    if any(f.id == raw for f in folders):
        return raw
    # folders registered without a name still answer to their basename —
    # models read "…/demo" off the path and send {"ws": "demo"}
    def label(f: Any) -> str:
        return (str(getattr(f, "name", "") or "")
                or Path(str(getattr(f, "path", "") or "")).name)
    by_name = [f for f in folders if label(f).lower() == raw.lower()]
    if len(by_name) == 1:
        return by_name[0].id
    pref = [f for f in folders if len(raw) >= 6 and f.id.startswith(raw)]
    if len(pref) == 1:
        return pref[0].id
    near = [f for f in folders
            if len(f.id) == len(raw)
            and sum(a != b for a, b in zip(raw, f.id)) <= 2]
    if len(near) == 1:
        return near[0].id
    raise ToolError(
        "bad_path",
        f"no workspace '{raw}' — registered: "
        + (", ".join(f"{f.id} ({label(f)})"
                     for f in folders[:8]) or "none"))


# op classes the gate consumes — read is free under adept, mutate asks,
# destructive asks under every supervised mode.
OP_CLASS: dict[tuple[str, str], str] = {}


def op_class(tool: str, action: str) -> str:
    return OP_CLASS.get((tool, action), OP_CLASS.get((tool, "*"), "mutate"))


def register(tool: str, handler: Callable,
             classes: dict[str, str] | None = None) -> None:
    DISPATCH[tool] = handler
    for action, cls in (classes or {}).items():
        OP_CLASS[(tool, action)] = cls


DISPATCH: dict[str, Callable] = {}

# --- read dedupe + streak nudge --------------------------------------
# Small models re-ask identical questions (hub.search ×9, state.envs ×3,
# a dozen single nodes.get) — each duplicate re-executes AND re-injects
# the result body into every later prompt. A per-session memo answers
# repeats with a pointer instead. Read-class only; any mutate clears it.
# Time-varying ops (install_status, run history, recents) are never
# memoized — a "nothing changed" lie is worse than the extra call.

_DEDUPE_DBS = {"nodes", "hub", "skills", "memory", "knowledge", "graph"}
_DEDUPE_TOOLS = {"canvas_read", "file_op", "bio_fetch"}
_DEDUPE_INFLIGHT = "in-flight"
_DEDUPE_STATE_OPS = {"envs"}
_DEDUPE_NEVER = {("hub", "install_status"), ("state", "history"),
                 ("state", "recents"), ("state", "sessions")}
_READ_STREAK_NUDGE = 8


def _dedupe_ok(name: str, args: dict[str, Any], cls: str) -> bool:
    if cls != "read":
        return False
    if name in _DEDUPE_TOOLS:
        return True
    if name != "db_query":
        return False
    db = str(args.get("db") or "")
    op = str(args.get("operation") or "")
    if (db, op) in _DEDUPE_NEVER:
        return False
    return db in _DEDUPE_DBS or (db == "state" and op in _DEDUPE_STATE_OPS)


# --- discovery budget ------------------------------------------------
# The measured failure (14 sessions, 708 calls): the agent rediscovers
# the catalog and workspace for 30-60 calls before its first write —
# and nothing stopped it. MAX_STEPS is unlimited, reads are exempt from
# the doom guard, and the streak hint was a soft field that a
# `terminal_op run` or a todo update reset to zero. This counts ONLY
# rediscovery lookups (node/hub/skill catalogs, env state, canvas and
# directory listings); data acquisition — bio_fetch, web, file
# contents, graph/memory reads — is the work itself and never counts.
# Real progress (a successful write/build/run/ask) resets it.

_LOOKUP_DBS = {"nodes", "hub", "skills", "state"}
_LOOKUP_FILE_ACTIONS = {"ls", "tree", "stat", "glob", "find"}
_NOT_PROGRESS = {"terminal_op"}   # mutate-class, but `cat`/`ls` in practice


def _lookup_limit() -> tuple[int, int]:
    """(steer_at, stop_at) — SORCERY_AGENT_LOOKUP_LIMIT=0 disables.
    16 covers an orientation step, a contract step and slack; each
    successful progress call refills half, so a long staged build keeps
    looking things up as long as it keeps building."""
    import os
    try:
        stop = int(os.environ.get("SORCERY_AGENT_LOOKUP_LIMIT", "16"))
    except ValueError:
        stop = 16
    return (stop // 2, stop)


def _is_lookup(name: str, args: dict[str, Any], cls: str) -> bool:
    if cls != "read":
        return False
    if name == "canvas_read":
        return True
    if name == "file_op":
        return str(args.get("action") or "") in _LOOKUP_FILE_ACTIONS
    if name == "runbook_op":
        return str(args.get("action") or "") == "inventory"
    if name != "db_query":
        return False
    # status polls count too (they can't be deduped, but nine
    # install_status calls are still nine lookups)
    return str(args.get("db") or "") in _LOOKUP_DBS


def _is_progress(name: str, args: dict[str, Any], cls: str) -> bool:
    if cls == "read" or name in _NOT_PROGRESS:
        return False
    return not (name == "agent_op"
                and str(args.get("action") or "") == "todo")


def _brief_args(args: dict[str, Any]) -> str:
    """'nodes.get_many' / 'file_op.tree' style desc for same_as pointers."""
    db = str(args.get("db") or "")
    op = str(args.get("operation") or args.get("action")
             or args.get("op") or "")
    return f"{db}.{op}" if db and op else op


def dispatch(ctx: ToolContext, name: str, args: dict[str, Any]) -> dict[str, Any]:
    fn = DISPATCH.get(name)
    if fn is None:
        return err("unknown_tool",
                   f"no tool '{name}' — available: {sorted(DISPATCH)}")
    if not isinstance(args, dict):
        args = {}
    # providers stash unparseable argument blobs under _raw — tell the
    # model to resend rather than letting the tool complain about a
    # missing action it never saw
    if set(args) == {"_raw"}:
        return err(
            "bad_args",
            "tool arguments were not valid JSON — resend the call as a "
            "proper JSON object with the documented parameters")
    # models sometimes send payload as a bare string — handlers all
    # expect a dict; stash the raw value so a tool that accepts one
    # (notebook_op markdown) can still use it
    p = args.get("payload")
    if p is not None and not isinstance(p, dict):
        args = {**args, "payload": {}, "_payload_raw": p}

    # read dedupe + streak — lazy import: gate imports this module
    # (sub_action), so a top-level import would cycle
    from ..gate import call_class
    cls = call_class(name, args)
    ctx.call_count += 1

    if cls != "read":
        ctx.dedupe_memo.clear()
        # a terminal `cat` or a todo tick is not progress — it must not
        # launder the streak back to zero
        if _is_progress(name, args, cls):
            ctx.read_streak = 0
    else:
        ctx.read_streak += 1

    lookup = _is_lookup(name, args, cls)
    steer_at, stop_at = _lookup_limit()
    n_lookup = 0
    if lookup and stop_at:
        with ctx.dedupe_lock:
            if ctx.lookups >= stop_at:
                refused = ctx.lookups
            else:
                refused = 0
                ctx.lookups += 1
                n_lookup = ctx.lookups
        if refused:
            return err(
                "lookup_budget",
                f"{refused} catalog/workspace lookups and nothing "
                "built or answered since — this call did not run. You "
                "have enough: act on what is in context (write/build "
                "it), or reply to the user with what you found and "
                "what is still unknown. Lookups reopen after your "
                "next successful write.")

    key = None
    if _dedupe_ok(name, args, cls):
        key = f"{name}:{json.dumps(args, sort_keys=True, default=str)}"
        with ctx.dedupe_lock:
            hit = ctx.dedupe_memo.get(key)
            if hit is not None:
                return {"ok": True, "same_as": hit,
                        "note": "identical read already answered — the "
                                "earlier result is still valid; re-ask "
                                "only if a mutation could have changed it"}
            # reserve the slot before releasing the lock — a same-batch
            # twin racing through dispatch sees it and points here
            ctx.dedupe_memo[key] = _DEDUPE_INFLIGHT
    try:
        result = fn(ctx, args)
        if key is not None and isinstance(result, dict) \
                and result.get("ok"):
            with ctx.dedupe_lock:
                if len(ctx.dedupe_memo) > 60:
                    ctx.dedupe_memo.pop(next(iter(ctx.dedupe_memo)))
                ctx.dedupe_memo[key] = (
                    f"{name} {_brief_args(args)} (call #{ctx.call_count})")
        elif key is not None:
            # a failed call frees its slot — the model may retry with the
            # same args and must get a real answer, not a pointer
            with ctx.dedupe_lock:
                if ctx.dedupe_memo.get(key) == _DEDUPE_INFLIGHT:
                    del ctx.dedupe_memo[key]
        if stop_at and _is_progress(name, args, cls) \
                and isinstance(result, dict) and result.get("ok"):
            with ctx.dedupe_lock:   # refill, don't reset: one install
                ctx.lookups = max(0, ctx.lookups - stop_at // 2)
        # n_lookup is THIS call's ordinal — ctx.lookups races in a
        # parallel batch and would skip or double the boundary
        if n_lookup >= steer_at and (n_lookup - steer_at) % 2 == 0 \
                and isinstance(result, dict):
            result["hint"] = (
                f"{n_lookup} of {stop_at} lookups spent with nothing "
                "built since. Decide now from what you have — the next "
                "call should write/build, or reply. A real gap is one "
                "batched call, not another search.")
        if cls == "read" and isinstance(result, dict) \
                and ctx.read_streak % _READ_STREAK_NUDGE == 0:
            result.setdefault(
                "hint",
                f"{ctx.read_streak} read-only calls since the last "
                "change — if the answer is already in context, the "
                "next step is a build/write call or a reply")
        if name == "db_query" and args.get("db") == "nodes" \
                and args.get("operation") == "get" \
                and isinstance(result, dict):
            result.setdefault(
                "hint", "get_many returns this same spec for up to "
                        "12 ids in ONE call — batch contract fetches")
        return result
    except ToolError as e:
        return err(e.code, e.message)
    except PermissionError as e:
        return err("gated", str(e))
    except EtagMismatchError as e:
        return err(
            "etag_conflict",
            f"{e} — the file changed since you read it; canvas_read it "
            "again and resend the ops against the fresh state")
    except (KeyError, FileNotFoundError) as e:
        return err("not_found", str(e))
    except FileError as e:
        # typed file errors keep their meaning instead of collapsing
        # into op_failed — a missing file is not a tool crash
        code = {"NotFoundError": "not_found",
                "OutsideWorkspaceError": "bad_path",
                "AlreadyExistsError": "already_exists",
                "TooLargeError": "too_large",
                "IsDirectoryError": "bad_path",
                "NotADirectoryError": "bad_path",
                "DirectoryNotEmptyError": "bad_path",
                }.get(type(e).__name__, "op_failed")
        return err(code, str(e))
    except ValueError as e:
        return err("bad_args", str(e))
    except Exception as e:  # an op bug must surface as a typed error,
        # not a loop crash the agent can't see
        return err("op_failed", f"{type(e).__name__}: {e}")
