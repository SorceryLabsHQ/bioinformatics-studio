# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Run routes — the workflow-run surface.

POST /api/runs            → cast a flow/runbook file into a run instance
GET  /api/runs            → the caller's runs
GET  /api/runs/{id}       → detail + event log (owner or admin)
POST /api/runs/{id}/start | finish | events — state transitions + log append
                            (owner or admin today; the orchestrator drives
                            these once it lands)

GET  /api/admin/runs      → all-users list lives on the admin router
"""

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from ...deps import CurrentUser, require_auth
from ...hub.runs import RunError

router = APIRouter(prefix="/api/runs", tags=["runs"])


class CreateRunBody(BaseModel):
    title: str = Field(min_length=1, max_length=256)
    source: str = Field(min_length=1, max_length=512)
    meta: dict[str, Any] | None = None


class FinishBody(BaseModel):
    status: str = "done"


class EventBody(BaseModel):
    level: str = "info"
    text: str = Field(min_length=1, max_length=8192)


def _svc(request: Request):
    return request.app.state.runs


def _audit(request: Request, user: CurrentUser, action: str, run: dict, result: str = "ok"):
    request.app.state.audit.emit(
        actor_user_id=user.id,
        session_id=user.session_id,
        category="run",
        action=action,
        resource=f"run:{run['id']}",
        detail={"source": run.get("source"), "title": run.get("title")},
        result=result,
    )


def _owned(request: Request, run_id: str, user: CurrentUser):
    try:
        return _svc(request).owned(run_id, user.id, user.is_admin)
    except RunError as e:
        raise HTTPException(e.status_code, e.detail)


@router.post("", status_code=201)
def create_run(
    body: CreateRunBody, request: Request, user: CurrentUser = Depends(require_auth)
):
    """Cast a source file into a run instance. Each create gets a fresh
    workdir under the user's run area — two instances of the same flow
    can never share mutable state."""
    try:
        run = _svc(request).create(
            user.id,
            body.title,
            body.source,
            os_username=user.os_username,
            meta=body.meta,
        )
    except RunError as e:
        raise HTTPException(e.status_code, e.detail)
    # per-run dir under the user's private area — the isolation boundary
    run_dir = request.app.state.user_ctx.user_dir(user.id) / "runs" / run["id"]
    _svc(request).set_workdir(run["id"], str(run_dir))
    run["workdir"] = str(run_dir)
    _audit(request, user, "trigger", run)
    return {"run": run}


@router.get("")
def list_runs(request: Request, user: CurrentUser = Depends(require_auth)):
    return {"runs": _svc(request).list(user.id)}


@router.get("/{run_id}")
def run_detail(
    run_id: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    run = _owned(request, run_id, user)
    return {"run": run, "events": _svc(request).events(run_id)}


@router.post("/{run_id}/start")
def start_run(
    run_id: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    _owned(request, run_id, user)
    try:
        run = _svc(request).start(run_id)
    except RunError as e:
        raise HTTPException(e.status_code, e.detail)
    _audit(request, user, "start", run)
    return {"run": run}


@router.post("/{run_id}/finish")
def finish_run(
    run_id: str,
    body: FinishBody,
    request: Request,
    user: CurrentUser = Depends(require_auth),
):
    _owned(request, run_id, user)
    try:
        run = _svc(request).finish(run_id, body.status)
    except RunError as e:
        raise HTTPException(e.status_code, e.detail)
    _audit(request, user, f"finish:{body.status}", run)
    return {"run": run}


@router.post("/{run_id}/events")
def append_event(
    run_id: str,
    body: EventBody,
    request: Request,
    user: CurrentUser = Depends(require_auth),
):
    _owned(request, run_id, user)
    return {"event": _svc(request).event(run_id, body.level, body.text)}
