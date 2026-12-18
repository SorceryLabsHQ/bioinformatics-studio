# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Policy funnel — the single decision point every gated action passes
through (POLICY_ENGINE.md, AUTH_ADMIN_FOUNDATIONS §4).

Resolution order:
  1. expand actor → subject set (user + teams + orgs + "*")
  2. collect matching rules (subject ∩, action glob, resource glob)
  3. any deny      → deny    (restrictions merge deny-wins)
  4. any ask       → ask
  5. any allow     → allow   (capabilities are grant-required)
  6. no match      → default posture for the action's namespace

Fail-closed: an evaluator error returns "deny", never "allow". A policy
bug must behave like a lockout, not an open door.

Rule rows come from hub.db policy_rules; the engine is a pure evaluator —
each decide() re-reads rules (cheap at this scale; a policy_version cache
is the documented optimization if profiling ever asks for it).
"""

import fnmatch
import json
import logging
from typing import Any, Literal

from ..hub.store import HubStore

log = logging.getLogger(__name__)

Decision = Literal["allow", "deny", "ask"]

# Namespaces that are default-deny absent an explicit grant — privileged
# by nature. Everything else defaults per _default_posture.
_PRIVILEGED = ("secret:", "policy:", "audit:", "admin:", "user:", "license:")

# Actions that always deserve a prompt when no rule says otherwise.
_ASK_DEFAULTS = ("delete", "publish", "hub:install", "device:operate")


def match(pattern: str, value: str) -> bool:
    """Glob-ish match: '*' any run of chars, '?' single char. Whole-string,
    case-sensitive — 'org:*' matches 'org:anthropic', '/data/**' matches
    '/data/a/b'."""
    return fnmatch.fnmatchcase(value, pattern)


def _condition_met(condition: str | None, context: dict[str, Any] | None, effect: str) -> bool:
    """Minimal predicate: every key in the JSON object must equal the same
    key in context. Fail-closed asymmetry — a deny rule with an
    unevaluable condition still denies; an allow/ask rule whose condition
    can't be proven grants nothing."""
    if condition is None:
        return True
    try:
        cond = json.loads(condition)
    except (json.JSONDecodeError, TypeError):
        return effect == "deny"
    if not isinstance(cond, dict):
        return effect == "deny"
    if context is None:
        return effect == "deny"
    return all(context.get(k) == v for k, v in cond.items())


def _default_posture(action: str) -> Decision:
    if action.startswith(_PRIVILEGED):
        return "deny"
    if action.startswith(_ASK_DEFAULTS):
        return "ask"
    return "allow"


class PolicyEngine:
    """Evaluates hub.db rules for an actor. `orgs` provides subject
    expansion; `audit` (optional) receives deny/ask/conditional-allow
    events — mundane allows are not events (POLICY_ENGINE §contract-2)."""

    def __init__(self, hub: HubStore, orgs: Any = None, audit: Any = None) -> None:
        self.hub = hub
        self.orgs = orgs
        self.audit = audit

    def subjects_for(self, actor: str) -> set[str]:
        if self.orgs is not None:
            return self.orgs.subjects_for(actor)
        return {f"user:{actor}", "*"}

    def rules(self) -> list[dict[str, Any]]:
        return [
            dict(r)
            for r in self.hub.read(
                "SELECT * FROM policy_rules ORDER BY created_at"
            )
        ]

    def matching(
        self,
        actor: str,
        action: str,
        resource: str,
        context: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        subjects = self.subjects_for(actor)
        hits = []
        for r in self.rules():
            # org-layer rules bind only that org's members — without this
            # an org admin could write subject:"*" rules that deny users
            # deployment-wide (privilege escalation across orgs)
            if r.get("org_id") and f"org:{r['org_id']}" not in subjects:
                continue
            if r["subject"] not in subjects:
                continue
            if not match(r["action"], action):
                continue
            if not match(r["resource"], resource):
                continue
            if not _condition_met(r.get("condition"), context, r["effect"]):
                continue
            hits.append(r)
        return hits

    def decide(
        self,
        actor: str,
        action: str,
        resource: str = "*",
        context: dict[str, Any] | None = None,
    ) -> Decision:
        try:
            hits = self.matching(actor, action, resource, context)
            effects = {r["effect"] for r in hits}
            if "deny" in effects:
                decision: Decision = "deny"
            elif "ask" in effects:
                decision = "ask"
            elif "allow" in effects:
                decision = "allow"
            else:
                decision = _default_posture(action)
            self._audit_decision(actor, action, resource, decision, hits)
            return decision
        except Exception:
            log.exception("policy decide failed: %s %s %s", actor, action, resource)
            return "deny"

    def explicit_deny(self, actor: str, action: str, resource: str) -> bool:
        """True only when a matching RULE denies — used for management
        actions that are already role-gated (secret:add, policy:write):
        silence doesn't restrict them, but an explicit deny still wins."""
        try:
            return any(
                r["effect"] == "deny"
                for r in self.matching(actor, action, resource)
            )
        except Exception:
            return True  # fail closed

    def _audit_decision(
        self,
        actor: str,
        action: str,
        resource: str,
        decision: Decision,
        hits: list[dict[str, Any]],
    ) -> None:
        """Sampling per POLICY_ENGINE §contract-2: denies, asks, and
        grant-dependent allows are events; mundane allows are not."""
        if self.audit is None:
            return
        interesting = decision != "allow" or bool(hits)
        if not interesting:
            return
        self.audit.emit(
            actor_user_id=actor,
            category="policy",
            action=f"decision:{decision}",
            resource=f"{action} {resource}",
            detail={"rules": [h["id"] for h in hits]},
            result="denied" if decision == "deny" else "ok",
        )


def decide(actor: str, action: str, resource: str) -> Decision:
    """Rules-free fallback — kept for call sites that haven't been wired
    to the engine yet. Default posture only."""
    return _default_posture(action)
