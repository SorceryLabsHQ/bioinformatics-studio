# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Settings routes — the StateService surface.

Sync `def` endpoints: FastAPI runs them on the threadpool, and Store's
thread-local connections + write lock make that safe. Frontend settings
persist here — no scattered localStorage-only truths.
"""

from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from ...core.store import Store
from ...deps import require_auth

router = APIRouter(prefix="/api/settings", tags=["settings"])

Scope = Literal["user", "workspace"]


def _store(request: Request) -> Store:
    user = require_auth(request)
    return request.app.state.user_ctx.store_for(user.id)


class SettingBody(BaseModel):
    value: Any
    scope: Scope = "user"


@router.get("")
def list_settings(request: Request, scope: Scope = "user") -> dict[str, Any]:
    return _store(request).get_settings(scope)


@router.get("/{key}")
def get_setting(request: Request, key: str, scope: Scope = "user") -> dict[str, Any]:
    return {"key": key, "scope": scope, "value": _store(request).get_setting(key, scope)}


@router.put("/{key}")
def put_setting(request: Request, key: str, body: SettingBody) -> dict[str, Any]:
    user = require_auth(request)
    request.app.state.user_ctx.store_for(user.id).set_setting(key, body.value, body.scope)
    # every live window of this user gets it — cross-window/cross-machine
    # settings sync rides the event bus, not localStorage races
    request.app.state.bus.publish(
        "settings.changed",
        {"key": key, "scope": body.scope, "value": body.value},
        owner=user.id,
    )
    return {"key": key, "scope": body.scope, "value": body.value}


@router.delete("/{key}")
def delete_setting(request: Request, key: str, scope: Scope = "user") -> dict[str, Any]:
    user = require_auth(request)
    if not request.app.state.user_ctx.store_for(user.id).delete_setting(key, scope):
        raise HTTPException(404, f"setting not found: {scope}:{key}")
    request.app.state.bus.publish(
        "settings.changed",
        {"key": key, "scope": scope, "value": None, "deleted": True},
        owner=user.id,
    )
    return {"deleted": key, "scope": scope}
