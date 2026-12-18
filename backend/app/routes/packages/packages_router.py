# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Package manager routes — env discovery, package list/search, and
mutation jobs (install/remove/create-env/remove-env) with streamed logs.

Read endpoints are sync-to-async: they await manager subprocesses. Every
route is auth-scoped; jobs are owner-scoped (you only ever see/cancel
your own). Env ids look like "conda:base" / "venv:proj" / "apt:system".
"""

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field

from ...deps import CurrentUser, require_auth
from ...packages.service import PackageError, PackageService

router = APIRouter(prefix="/api/packages", tags=["packages"])


def _svc(request: Request) -> PackageService:
    return request.app.state.packages


class CreateEnvBody(BaseModel):
    manager: str = Field(pattern="^(conda|venv)$")
    name: str = Field(min_length=1, max_length=64)
    python_version: str | None = Field(default=None, max_length=16)


class JobBody(BaseModel):
    action: str = Field(pattern="^(install|remove)$")
    packages: list[str] = Field(min_length=1, max_length=50)
    channel: str | None = Field(default=None, max_length=64)


@router.get("/managers")
def managers(request: Request, user: CurrentUser = Depends(require_auth)) -> dict:
    return {"managers": _svc(request).managers(user)}


@router.get("/envs")
async def envs(request: Request, user: CurrentUser = Depends(require_auth)) -> dict:
    return {"envs": await _svc(request).envs(user)}


@router.post("/envs", status_code=202)
async def create_env(
    body: CreateEnvBody,
    request: Request,
    user: CurrentUser = Depends(require_auth),
) -> dict:
    _require_admin_for_system_manager(f"{body.manager}:", user)
    try:
        job = await _svc(request).create_env(
            user, body.manager, body.name, body.python_version)
        return {"job": job.as_dict()}
    except PackageError as e:
        from fastapi import HTTPException
        raise HTTPException(e.status_code, e.detail)


@router.delete("/envs/{env_id}", status_code=202)
async def remove_env(
    env_id: str,
    request: Request,
    user: CurrentUser = Depends(require_auth),
) -> dict:
    from fastapi import HTTPException
    _require_admin_for_system_manager(env_id, user)
    try:
        job = await _svc(request).remove_env(user, env_id)
        return {"job": job.as_dict()}
    except PackageError as e:
        raise HTTPException(e.status_code, e.detail)


@router.get("/envs/{env_id}/installed")
async def installed(
    env_id: str,
    request: Request,
    user: CurrentUser = Depends(require_auth),
) -> dict:
    from fastapi import HTTPException
    try:
        return {"packages": await _svc(request).installed(env_id, user)}
    except PackageError as e:
        raise HTTPException(e.status_code, e.detail)


@router.get("/envs/{env_id}/search")
async def search(
    env_id: str,
    request: Request,
    q: str = Query(min_length=1, max_length=128),
    user: CurrentUser = Depends(require_auth),
) -> dict:
    from fastapi import HTTPException
    try:
        return {"packages": await _svc(request).search(env_id, user, q)}
    except PackageError as e:
        raise HTTPException(e.status_code, e.detail)


def _require_admin_for_system_manager(env_id: str, user: CurrentUser) -> None:
    """apt:/brew: env ids drive the HOST package manager — maintainer
    scripts run as root (or sudo -n) for apt and as the backend uid for
    brew, and removal can degrade the host. That power can't belong to
    every authenticated account: it is admin-only, same as any other
    host-administration surface."""
    from fastapi import HTTPException
    if env_id.startswith(("apt:", "brew:")) and not user.is_admin:
        raise HTTPException(
            403, "system package management requires an admin account")


@router.post("/envs/{env_id}/jobs", status_code=202)
async def submit_job(
    env_id: str,
    body: JobBody,
    request: Request,
    user: CurrentUser = Depends(require_auth),
) -> dict:
    from fastapi import HTTPException
    _require_admin_for_system_manager(env_id, user)
    try:
        job = await _svc(request).submit(
            user, env_id, body.action, body.packages, body.channel)
        return {"job": job.as_dict()}
    except PackageError as e:
        raise HTTPException(e.status_code, e.detail)


@router.get("/jobs")
def list_jobs(request: Request, user: CurrentUser = Depends(require_auth)) -> dict:
    return {"jobs": _svc(request).jobs.list_for(user.id)}


@router.get("/jobs/{job_id}")
def job_detail(
    job_id: str, request: Request, user: CurrentUser = Depends(require_auth)
) -> dict:
    from fastapi import HTTPException
    job = _svc(request).jobs.get(job_id, user.id)
    if job is None:
        raise HTTPException(404, "job not found")
    return {"job": job.as_dict(include_log=True)}


@router.delete("/jobs/{job_id}")
async def cancel_job(
    job_id: str, request: Request, user: CurrentUser = Depends(require_auth)
) -> dict:
    from fastapi import HTTPException
    job = _svc(request).jobs.get(job_id, user.id)
    if job is None:
        raise HTTPException(404, "job not found")
    return {"ok": True, "cancelled": await _svc(request).jobs.cancel(job)}
