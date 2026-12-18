# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Audit routes — query + chain verification.

- GET /api/audit          → admin: everyone's events; filtered
- GET /api/audit/me       → any user: own events only
- GET /api/audit/verify   → admin: recompute the hash chain

Admin visibility is itself policy-gated through require_admin +
the audit events it generates; a user can only ever read their own
trail (audit:read:self is granted by default posture).
"""

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel

from ...deps import CurrentUser, audit_actor, require_admin, require_auth

router = APIRouter(prefix="/api/audit", tags=["audit"])


@router.get("")
def query(
    request: Request,
    admin: CurrentUser = Depends(require_admin),
    actor: str | None = Query(default=None),
    category: str | None = Query(default=None),
    result: str | None = Query(default=None),
    limit: int = Query(default=200, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
):
    events = request.app.state.audit.query(
        actor_user_id=actor, category=category, result=result,
        limit=limit, offset=offset,
    )
    return {"events": events}


@router.get("/me")
def my_events(
    request: Request,
    user: CurrentUser = Depends(require_auth),
    category: str | None = Query(default=None),
    limit: int = Query(default=200, ge=1, le=1000),
):
    events = request.app.state.audit.query(
        actor_user_id=user.id, category=category, limit=limit
    )
    return {"events": events}


@router.get("/verify")
def verify_chain(request: Request, admin: CurrentUser = Depends(require_admin)):
    result = request.app.state.audit.verify()
    request.app.state.audit.emit(
        actor_user_id=admin.id,
        session_id=admin.session_id,
        category="audit",
        action="verify",
        detail=result,
        result="ok" if result["ok"] else "error",
        **audit_actor(request),
    )
    return result
