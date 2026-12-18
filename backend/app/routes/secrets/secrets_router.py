# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Secret routes — storage, grants, audited use.

Values NEVER leave the runtime: no route returns plaintext. `resolve()`
exists for internal injection paths (orchestrator, env provisioner).
The /use endpoint exercises the real check — grant ∩ subjects AND
policy.decide — and emits the audit row a run would produce.

Manage rights by scope:
  deployment → is_admin
  org        → org owner/admin, or is_admin
  team       → owner/admin of the team's org, or is_admin
  user       → the owner themselves, or is_admin
"""

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from ...deps import CurrentUser, audit_actor, require_auth
from ...hub.orgs import OrgError
from ...hub.secrets import SecretError

router = APIRouter(prefix="/api/secrets", tags=["secrets"])


class SecretBody(BaseModel):
    key_ref: str = Field(min_length=1, max_length=128)
    value: str = Field(min_length=1, max_length=8192)
    scope: str = Field(pattern="^(deployment|org|team|user)$")
    scope_id: str | None = None


class GrantBody(BaseModel):
    subject: str = Field(min_length=1, max_length=128)


def _audit(request: Request, user: CurrentUser, **kw) -> None:
    request.app.state.audit.emit(
        actor_user_id=user.id,
        session_id=user.session_id,
        category="secret",
        **{**audit_actor(request), **kw},
    )


def _can_manage(request: Request, user: CurrentUser, scope: str, scope_id: str | None) -> None:
    if user.is_admin:
        return
    orgs = request.app.state.orgs
    try:
        if scope == "user":
            if scope_id in (None, user.id):
                return
            raise HTTPException(403, "cannot manage another user's secrets")
        if scope == "org" and scope_id:
            orgs.require_org_role(scope_id, user.id, "admin", is_admin=False)
            return
        if scope == "team" and scope_id:
            team = orgs.get_team(scope_id)
            if team:
                orgs.require_org_role(team["org_id"], user.id, "admin", is_admin=False)
                return
            raise HTTPException(404, "team not found")
        raise HTTPException(403, f"cannot manage {scope}-scope secrets")
    except OrgError as e:
        raise HTTPException(e.status_code, e.detail)


def _meta_or_404(request: Request, key_ref: str) -> dict:
    meta = request.app.state.secrets.get_meta(key_ref)
    if not meta:
        raise HTTPException(404, "secret not found")
    return meta


@router.get("")
def list_secrets(request: Request, user: CurrentUser = Depends(require_auth)):
    secrets = request.app.state.secrets
    if user.is_admin:
        return {"secrets": secrets.list_all()}
    subjects = request.app.state.policy.subjects_for(user.id)
    usable = {s["key_ref"]: s for s in secrets.usable_by(user.id, subjects)}
    own = {
        s["key_ref"]: s
        for s in secrets.list_all(scope="user")
        if s["scope_id"] in (None, user.id)
    }
    return {"secrets": list({**usable, **own}.values())}


@router.post("")
def put_secret(
    body: SecretBody, request: Request, user: CurrentUser = Depends(require_auth)
):
    if body.scope in ("org", "team") and not body.scope_id:
        raise HTTPException(400, f"scope_id required for {body.scope}-scope secrets")
    if body.scope == "deployment":
        scope_id = None
    else:
        scope_id = body.scope_id or user.id  # user scope defaults to self
    _can_manage(request, user, body.scope, scope_id)
    # key_ref is a global upsert key — an existing row stays governed
    # by ITS scope, or any user could adopt a deployment/org secret (or
    # another user's) by re-posting its key under their own scope
    existing = request.app.state.secrets.get_meta(body.key_ref)
    if existing:
        _can_manage(
            request, user, existing["scope"], existing.get("scope_id")
        )
    if request.app.state.policy.explicit_deny(
        user.id, "secret:add", body.key_ref
    ):
        _audit(request, user, action="secret:add", resource=body.key_ref,
               result="denied")
        raise HTTPException(403, "denied by policy")
    try:
        meta = request.app.state.secrets.put(
            body.key_ref,
            body.value,
            scope=body.scope,
            scope_id=scope_id,
            created_by=user.id,
        )
    except SecretError as e:
        raise HTTPException(e.status_code, e.detail)
    _audit(request, user, action="secret:add", resource=body.key_ref,
           detail={"scope": body.scope, "scope_id": scope_id})
    return {"secret": meta}


@router.get("/{key_ref:path}")
def get_secret_meta(
    key_ref: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    meta = _meta_or_404(request, key_ref)
    subjects = request.app.state.policy.subjects_for(user.id)
    granted = any(
        g["subject"] in subjects
        for g in request.app.state.secrets.grants_for(key_ref)
    )
    if not granted:
        # managers see grants; grant-holders see them; nobody else does
        _can_manage(request, user, meta["scope"], meta["scope_id"])
    grants = request.app.state.secrets.grants_for(key_ref)
    return {"secret": meta, "grants": grants}


@router.delete("/{key_ref:path}")
def delete_secret(
    key_ref: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    meta = _meta_or_404(request, key_ref)
    _can_manage(request, user, meta["scope"], meta["scope_id"])
    request.app.state.secrets.delete(key_ref)
    _audit(request, user, action="secret:delete", resource=key_ref)
    return {"ok": True}


@router.post("/{key_ref:path}/grants")
def grant(
    key_ref: str,
    body: GrantBody,
    request: Request,
    user: CurrentUser = Depends(require_auth),
):
    meta = _meta_or_404(request, key_ref)
    _can_manage(request, user, meta["scope"], meta["scope_id"])
    try:
        request.app.state.secrets.grant(key_ref, body.subject, user.id)
    except SecretError as e:
        raise HTTPException(e.status_code, e.detail)
    _audit(request, user, action="secret:grant", resource=key_ref,
           detail={"subject": body.subject})
    return {"grants": request.app.state.secrets.grants_for(key_ref)}


@router.delete("/{key_ref:path}/grants/{subject}")
def revoke(
    key_ref: str,
    subject: str,
    request: Request,
    user: CurrentUser = Depends(require_auth),
):
    meta = _meta_or_404(request, key_ref)
    _can_manage(request, user, meta["scope"], meta["scope_id"])
    try:
        request.app.state.secrets.revoke(key_ref, subject)
    except SecretError as e:
        raise HTTPException(e.status_code, e.detail)
    _audit(request, user, action="secret:revoke", resource=key_ref,
           detail={"subject": subject})
    return {"grants": request.app.state.secrets.grants_for(key_ref)}


@router.post("/{key_ref:path}/use")
def use_secret(
    key_ref: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    """The audited use-path: grant ∩ subject-set AND policy != deny.
    Returns ok + key_ref only — the value itself is resolved internally
    by runtimes that passed this same check."""
    meta = _meta_or_404(request, key_ref)
    subjects = request.app.state.policy.subjects_for(user.id)
    granted = any(
        g["subject"] in subjects
        for g in request.app.state.secrets.grants_for(key_ref)
    )
    # grant row = the capability; an explicit policy deny still wins
    denied = request.app.state.policy.explicit_deny(user.id, "secret:use", key_ref)
    if not granted or denied:
        _audit(request, user, action="secret:use", resource=key_ref,
               result="denied",
               detail={"granted": granted, "denied": denied})
        raise HTTPException(403, "no grant for this secret")
    _audit(request, user, action="secret:use", resource=key_ref)
    return {"ok": True, "key_ref": key_ref}
