# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Policy routes — rule CRUD + the decide funnel.

Writes are role-gated (ORG_ADMIN: rows, not code):
  layer=deployment|product → deployment admin only
  layer=org                → org owner/admin of THAT org, or deployment admin

Reads: admin sees all rules; a user sees rules that could match them
(own subject set) — the UI needs them to render "disabled by org policy".

Every write emits a policy audit event — who relaxed the gate is itself
auditable.
"""

import json

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from ...core.policy import match
from ...deps import CurrentUser, audit_actor, require_auth
from ...hub.orgs import OrgError
from ...core.security import new_id

router = APIRouter(prefix="/api/policy", tags=["policy"])


class RuleBody(BaseModel):
    layer: str = Field(pattern="^(product|deployment|org)$")
    subject: str = Field(min_length=1, max_length=128)
    action: str = Field(min_length=1, max_length=128)
    resource: str = Field(default="*", max_length=256)
    effect: str = Field(pattern="^(allow|deny|ask)$")
    org_id: str | None = None
    condition: dict | None = None


class DecideBody(BaseModel):
    action: str
    resource: str = "*"
    context: dict | None = None
    actor: str | None = None  # admin override; default = caller


def _audit(request: Request, user: CurrentUser, **kw) -> None:
    request.app.state.audit.emit(
        actor_user_id=user.id,
        session_id=user.session_id,
        category="policy",
        **{**audit_actor(request), **kw},
    )


def _can_write_layer(
    request: Request, user: CurrentUser, layer: str, org_id: str | None
) -> None:
    if user.is_admin:
        return
    if layer == "org" and org_id:
        try:
            request.app.state.orgs.require_org_role(
                org_id, user.id, "admin", is_admin=False
            )
            return
        except OrgError as e:
            raise HTTPException(e.status_code, e.detail)
    raise HTTPException(403, f"cannot write {layer}-layer rules")


@router.get("/rules")
def list_rules(request: Request, user: CurrentUser = Depends(require_auth)):
    rules = request.app.state.policy.rules()
    if user.is_admin:
        return {"rules": rules}
    mine = request.app.state.policy.subjects_for(user.id)
    return {"rules": [r for r in rules if r["subject"] in mine or r["subject"] == "*"]}


@router.post("/rules")
def create_rule(
    body: RuleBody, request: Request, user: CurrentUser = Depends(require_auth)
):
    _can_write_layer(request, user, body.layer, body.org_id)
    if body.layer != "org" and body.org_id:
        raise HTTPException(400, "org_id only valid on org-layer rules")
    rule_id = new_id()
    request.app.state.hub.write(
        """INSERT INTO policy_rules
           (id, layer, org_id, subject, action, resource, effect, condition, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            rule_id,
            body.layer,
            body.org_id,
            body.subject,
            body.action,
            body.resource,
            body.effect,
            json.dumps(body.condition) if body.condition else None,
            user.id,
        ),
    )
    _audit(request, user, action="rule:create", resource=rule_id,
           detail={"layer": body.layer, "subject": body.subject,
                   "action": body.action, "resource": body.resource,
                   "effect": body.effect})
    rule = request.app.state.hub.read_one(
        "SELECT * FROM policy_rules WHERE id = ?", (rule_id,)
    )
    return {"rule": dict(rule)}


@router.delete("/rules/{rule_id}")
def delete_rule(
    rule_id: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    rule = request.app.state.hub.read_one(
        "SELECT * FROM policy_rules WHERE id = ?", (rule_id,)
    )
    if not rule:
        raise HTTPException(404, "rule not found")
    _can_write_layer(request, user, rule["layer"], rule["org_id"])
    request.app.state.hub.write("DELETE FROM policy_rules WHERE id = ?", (rule_id,))
    _audit(request, user, action="rule:delete", resource=rule_id,
           detail={"effect": rule["effect"], "action": rule["action"],
                   "subject": rule["subject"]})
    return {"ok": True}


@router.post("/decide")
def decide_route(
    body: DecideBody, request: Request, user: CurrentUser = Depends(require_auth)
):
    actor = user.id
    if body.actor and body.actor != user.id:
        if not user.is_admin:
            raise HTTPException(403, "admin required to decide for others")
        actor = body.actor
    decision = request.app.state.policy.decide(
        actor, body.action, body.resource, body.context
    )
    return {
        "decision": decision,
        "actor": actor,
        "action": body.action,
        "resource": body.resource,
    }
