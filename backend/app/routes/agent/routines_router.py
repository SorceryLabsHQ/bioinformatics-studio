# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Routines HTTP surface — CRUD + runs + approvals under /api/agent.

A routine is a declarative spec row; this router only validates and
persists — firing lives in RoutineScheduler. Create/patch register the
watch path as a WorkspaceFolder so WatcherService starts watching it;
the folder id lands in trigger_detail.folder_id.
"""

import uuid
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from ...agent import labs_sync, routines as R
from ...core.desktop import desktop_mode
from ...deps import (
    CurrentUser, require_auth, require_workspace_path,
    user_workspace_root,
)

router = APIRouter(prefix="/api/agent", tags=["agent-routines"])


class RoutineSpec(BaseModel):
    name: str
    description: str = ""
    instructions: str
    personality: str = ""               # optional tone/role for runs
    enabled: bool = True
    mode: str = "hitl"                    # hitl | auto
    model: str = ""
    trigger_kind: str = "manual"          # manual|schedule|watch|mention
    trigger_detail: dict[str, Any] = {}
    hooks: list[dict[str, Any]] = []
    cooldown_s: float = 60.0
    write_zone: list[str] = []
    max_fires_per_hour: int = 0           # 0 = server floor
    context: list[str] = []
    # the clarification conversation the agent was created on — seeds
    # its chat session so runs continue the same thread, not a new one
    chat_seed: list[dict[str, Any]] = []
    # agent-avatar seed; '' = default to the routine name at create
    avatar_seed: str = ""
    # True = every run mints its own chat session instead of appending
    # turns to the routine's one persistent tab
    fresh_chat: bool = False


class RoutinePatch(BaseModel):
    name: str | None = None
    description: str | None = None
    instructions: str | None = None
    personality: str | None = None
    enabled: bool | None = None
    mode: str | None = None
    model: str | None = None
    trigger_kind: str | None = None
    trigger_detail: dict[str, Any] | None = None
    hooks: list[dict[str, Any]] | None = None
    cooldown_s: float | None = None
    write_zone: list[str] | None = None
    max_fires_per_hour: int | None = None
    context: list[str] | None = None
    avatar_seed: str | None = None
    fresh_chat: bool | None = None


class ApprovalResolve(BaseModel):
    approved: bool


class CompileReq(BaseModel):
    instructions: str
    model: str = ""                     # "" = chat default
    tz: str = ""
    # the clarification chat after the description: [{role, text}]
    transcript: list[dict[str, Any]] = []
    # the spec decided so far — the model edits it rather than redoing it
    current: dict[str, Any] | None = None


def _store(request: Request):
    user = require_auth(request)
    return request.app.state.user_ctx.store_for(user.id)


def _sched(request: Request):
    return getattr(request.app.state, "routine_scheduler", None)


def _register_watch_paths(request: Request, user: CurrentUser,
                          routine: dict) -> None:
    """Every path a routine watches must be a workspace folder — the
    WatcherService only watches registered roots, and confining to the
    user's folder registry keeps watch paths inside their file realm."""
    paths: set[str] = set()
    if routine["trigger_kind"] == "watch" and \
            routine["trigger_detail"].get("path"):
        paths.add(routine["trigger_detail"]["path"])
    for h in routine["hooks"]:
        if h.get("kind") == "file_created" and h.get("path"):
            paths.add(h["path"])
    if not paths:
        return
    mgr = request.app.state.user_ctx.workspaces_for(user.id, user.home_dir)
    for p in sorted(paths):
        # same confinement the workspaces route enforces — a watch path
        # that becomes a workspace folder would otherwise open the whole
        # host filesystem to the caller's file routes
        require_workspace_path(request, user, Path(p))
        try:
            folder = mgr.add(Path(p), name=Path(p).name or p)
            request.app.state.watcher.watch(folder, owner=user.id)
        except Exception:
            raise HTTPException(
                400, f"cannot register watch path {p!r} as a workspace "
                "folder")


def _confine(request: Request, user: CurrentUser) -> str | None:
    """The root routine paths must stay inside on server tier — watch
    dirs, hook paths, write zones and context reads all cross the
    user's file realm, so on a shared instance they get the same
    confinement as workspace folders. Desktop: no boundary to protect."""
    return None if desktop_mode() else str(
        user_workspace_root(request, user))


def _workspace_snapshot(request: Request, user: CurrentUser) -> str:
    """Registered workspace folders + top-level entries — the compile
    model resolves "this folder"/"my samples" against REAL names, not
    guesses. Capped so a huge dir can't blow the prompt budget."""
    import os
    try:
        mgr = request.app.state.user_ctx.workspaces_for(
            user.id, user.home_dir)
    except Exception:
        return ""
    lines: list[str] = []
    budget = 4000
    for f in mgr.list():
        if sum(len(x) for x in lines) > budget:
            break
        try:
            entries = sorted(os.listdir(f.path))[:40]
        except OSError:
            entries = []
        lines.append(f"{f.path}/")
        lines.extend(f"  {e}" for e in entries)
    return "\n".join(lines)


def _capabilities_snapshot(request: Request, user: CurrentUser,
                           model: str) -> str:
    """The agent's REAL capability surface so the compile model can
    judge whether the task is even doable — the model's own support,
    tool names + one-line descriptions (user's flags applied), what is
    turned OFF, the queryable databases, and the write/approval
    constraints a run lives under."""
    from ...agent.tools import tool_schemas
    try:
        store = request.app.state.user_ctx.store_for(user.id)
        flags = store.get_setting("agent.flags", scope="user")
    except Exception:
        return ""
    flags = dict(flags) if isinstance(flags, dict) else {}
    # routines can't ask a human — ask_user is dead weight there
    flags["permission_mode"] = "archmage"
    out: list[str] = []
    # a task needing vision or tool calls must not compile clean on a
    # model without them
    try:
        mi = request.app.state.agent_runner.registry.info(model)
    except Exception:
        mi = None
    if mi is not None:
        out.append(f"model: {model} — tool calls: "
                   f"{'yes' if mi.supports_tools else 'NO'}; vision: "
                   f"{'yes' if mi.supports_vision else 'no'}")
    else:
        out.append(f"model: {model} — capabilities unknown to the "
                   "registry")
    enabled = tool_schemas(flags)
    all_names = {str((t.get("function") or {}).get("name") or "")
                 for t in tool_schemas({})}
    out.append("tools a run can call:")
    size = 0
    for t in enabled:
        fn = t.get("function") or {}
        name = str(fn.get("name") or "")
        if not name:
            continue
        desc = str(fn.get("description") or "").strip().split("\n", 1)[0]
        line = f"- {name}: {desc[:160]}"
        out.append(line)
        size += len(line)
        if size > 3000:
            break
    disabled = sorted(all_names - {
        str((t.get("function") or {}).get("name") or "")
        for t in enabled})
    if disabled:
        out.append("tools turned OFF: " + ", ".join(disabled))
    # the closed DB catalog — 'check my experiments' is only possible
    # if a db for it exists
    try:
        from ...agent.catalog import REGISTRY
        out.append("queryable databases (db_query): " + ", ".join(
            f"{db} ({len(reg['ops'])} ops)"
            for db, reg in sorted(REGISTRY.items())))
    except Exception:
        pass
    out.append("constraints: routines are unattended but not "
               "everything-allowed — reads run freely; in auto mode "
               "only non-destructive workspace-file writes provably "
               "inside write_zone run unattended; shell commands, "
               "runbook execution, installs, state/settings writes, "
               "deletes and routine-spec changes open a durable "
               "approval for the owner; ask_user never reaches a "
               "person in a background run.")
    return "\n".join(out)


@router.post("/routines/compile")
async def compile_routine_ep(request: Request, body: CompileReq) -> dict:
    """One-shot model call: free text -> spec proposal + clarification
    questions. The proposal is NEVER persisted — create/patch re-
    validate, so a hallucinated spec can't smuggle through."""
    user = require_auth(request)
    if not body.instructions.strip():
        raise HTTPException(400, "instructions required")
    from ...agent.loop import _default_model
    from ...agent.compile import compile_routine, CompileError
    store = request.app.state.user_ctx.store_for(user.id)
    model = (body.model
             or store.get_setting("agent.model", scope="user")
             or _default_model())
    registry = request.app.state.agent_runner.registry
    workspace = _workspace_snapshot(request, user)
    capabilities = _capabilities_snapshot(request, user, model)
    try:
        return await compile_routine(
            registry, body.instructions, model, body.tz, workspace,
            transcript=body.transcript, current=body.current,
            capabilities=capabilities)
    except CompileError as e:
        raise HTTPException(502, f"compile failed: {e}") from e


@router.get("/routines")
def list_routines(request: Request) -> dict:
    store = _store(request)
    return {"routines": R.list_routines(store)}


@router.post("/routines", status_code=201)
def create_routine(request: Request, body: RoutineSpec) -> dict:
    user = require_auth(request)
    store = request.app.state.user_ctx.store_for(user.id)
    try:
        routine = R.create_routine(
            store, body.model_dump(),
            base_dir=str(request.app.state.user_ctx.workspace_dir(
                user.id, user.home_dir)),
            confine=_confine(request, user))
    except ValueError as e:
        raise HTTPException(422, str(e))
    try:
        _register_watch_paths(request, user, routine)
    except HTTPException:
        # the client is told this failed — it must not have happened
        R.delete_routine(store, routine["id"])
        raise
    if body.chat_seed:
        # the agent's chat IS the conversation it was created on —
        # runs append to it and the user keeps chatting in the same
        # thread
        sid = R.ensure_chat_session(store, routine, body.chat_seed)
        routine = R.get_routine(store, routine["id"]) or routine
        sess = store.get_agent_session(sid)
        if sess:
            request.app.state.bus.publish(
                "agent.session", sess, owner=user.id)
    request.app.state.bus.publish(
        "agent.routine", {"op": "created", "routine": routine},
        owner=user.id)
    labs_sync.mirror_fn(request.app.state, user.id)(routine, "upsert")
    return {"routine": routine}


@router.get("/routines/{rid}")
def get_routine(request: Request, rid: str) -> dict:
    routine = R.get_routine(_store(request), rid)
    if routine is None:
        raise HTTPException(404, "routine not found")
    return {"routine": routine,
            "pending_approvals": R.pending_approvals(
                _store(request), rid)}


@router.patch("/routines/{rid}")
def patch_routine(request: Request, rid: str, body: RoutinePatch) -> dict:
    user = require_auth(request)
    store = request.app.state.user_ctx.store_for(user.id)
    before = R.get_routine(store, rid)
    try:
        routine = R.patch_routine(
            store, rid, body.model_dump(exclude_unset=True),
            base_dir=str(request.app.state.user_ctx.workspace_dir(
                user.id, user.home_dir)),
            confine=_confine(request, user))
    except ValueError as e:
        raise HTTPException(422, str(e))
    if routine is None:
        raise HTTPException(404, "routine not found")
    try:
        _register_watch_paths(request, user, routine)
    except HTTPException:
        if before is not None:       # undo — the edit did not happen
            R.patch_routine(store, rid, R._snapshot(before))
        raise
    request.app.state.bus.publish(
        "agent.routine", {"op": "updated", "routine": routine},
        owner=user.id)
    labs_sync.mirror_fn(request.app.state, user.id)(routine, "upsert")
    return {"routine": routine}


@router.delete("/routines/{rid}")
def delete_routine(request: Request, rid: str) -> dict:
    user = require_auth(request)
    store = _store(request)
    routine = R.get_routine(store, rid)
    if routine is None:
        raise HTTPException(404, "routine not found")
    if routine.get("builtin"):
        raise HTTPException(
            409, "built-in agents can't be deleted")
    # a turn still streaming would keep burning model calls into a
    # session that's about to vanish
    for run in R.list_runs(store, rid, limit=10):
        if run["status"] in R.ACTIVE_RUN_STATUSES and \
                run.get("session_id"):
            request.app.state.agent_runner.stop_turn(run["session_id"])
    sid = routine.get("chat_session_id")
    if not R.delete_routine(store, rid):
        raise HTTPException(404, "routine not found")
    if sid:
        # the tab strip drops the session live on this event
        request.app.state.bus.publish(
            "agent.session_deleted", {"id": sid}, owner=user.id)
    request.app.state.bus.publish(
        "agent.routine", {"op": "deleted", "id": rid},
        owner=user.id)
    labs_sync.mirror_fn(request.app.state, user.id)({"id": rid}, "delete")
    return {"deleted": rid}


@router.post("/routines/{rid}/run")
def run_routine(request: Request, rid: str) -> dict:
    user = require_auth(request)
    store = request.app.state.user_ctx.store_for(user.id)
    routine = R.get_routine(store, rid)
    if routine is None:
        raise HTTPException(404, "routine not found")
    sched = _sched(request)
    if sched is None:
        raise HTTPException(503, "routine scheduler unavailable")
    run, reason = sched.fire_ex(user.id, routine, "manual",
                                f"manual:{uuid.uuid4().hex[:8]}",
                                {"trigger": "user"})
    if run is None:
        status, msg = {
            "disabled": (409, "this agent is paused — turn it on first"),
            "paused": (409, "all agents are paused — resume them in "
                            "Settings → Agents"),
            "fire_cap": (429, "hourly run cap reached for this agent "
                              "(fire cap) — try again later"),
            "overlap": (409, "a previous run is still active"),
        }.get(reason or "", (409, "could not start a run"))
        raise HTTPException(status, msg)
    return {"run": run}


@router.post("/routines/{rid}/cancel")
def cancel_run(request: Request, rid: str) -> dict:
    user = require_auth(request)
    store = request.app.state.user_ctx.store_for(user.id)
    routine = R.get_routine(store, rid)
    if routine is None:
        raise HTTPException(404, "routine not found")
    active = [r for r in R.list_runs(store, rid, limit=10)
              if r["status"] in R.ACTIVE_RUN_STATUSES]
    cancelled = []
    for run in active:
        if run.get("session_id"):
            request.app.state.agent_runner.stop_turn(run["session_id"])
        R._settle(store, run["id"], "cancelled", error="cancelled by user")
        R.expire_run_approvals(store, run["id"])
        cancelled.append(run["id"])
    return {"cancelled": cancelled}


@router.get("/routines/{rid}/runs")
def list_runs(request: Request, rid: str, limit: int = 50) -> dict:
    store = _store(request)
    if R.get_routine(store, rid) is None:
        raise HTTPException(404, "routine not found")
    return {"runs": R.list_runs(store, rid, limit=min(limit, 200))}


@router.get("/routines/{rid}/versions")
def list_versions(request: Request, rid: str) -> dict:
    store = _store(request)
    if R.get_routine(store, rid) is None:
        raise HTTPException(404, "routine not found")
    return {"versions": R.list_versions(store, rid)}


@router.post("/routines/{rid}/restore/{version}")
def restore_version(request: Request, rid: str, version: int) -> dict:
    store = _store(request)
    routine = R.restore_version(store, rid, version)
    if routine is None:
        raise HTTPException(404, "version not found")
    uid = require_auth(request).id
    request.app.state.bus.publish(
        "agent.routine", {"op": "restored", "routine": routine},
        owner=uid)
    labs_sync.mirror_fn(request.app.state, uid)(routine, "upsert")
    return {"routine": routine}


# -- approvals --------------------------------------------------------

@router.get("/approvals")
def pending_approvals(request: Request) -> dict:
    return {"approvals": R.pending_approvals(_store(request))}


@router.post("/approvals/{raid}/resolve")
def resolve_approval(request: Request, raid: str,
                     body: ApprovalResolve) -> dict:
    user = require_auth(request)
    sched = _sched(request)
    if sched is None:
        raise HTTPException(503, "routine scheduler unavailable")
    row = sched.resolve_approval(user.id, raid, body.approved)
    if row is None:
        raise HTTPException(404, "approval not found or already resolved")
    request.app.state.bus.publish(
        "agent.routine_approval", {"approval": row}, owner=user.id)
    return {"approval": row}
