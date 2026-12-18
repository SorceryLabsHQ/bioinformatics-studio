# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Permission gate — the mode ladder enforced on every tool call.

Implements AGENT_CONTROL_PLANE §1: AgentFlags are read AT GATE TIME
(not baked into the prompt), so a mid-session mode change takes effect
on the next call. The class of each op comes from tools.OP_CLASS —
declared next to the op it classes — plus the catalog's per-operation
classes for db_query.

Decisions:
    allow — run it
    ask   — suspend; Pending(kind="permission") resolves on the
            user's answer via the asks endpoint. Rejections can carry
            a steering message ("no — use parquet") which becomes the
            tool result — denial is steering, not refusal.
    deny  — refuse outright (scribe on any mutate; agent-settable-key
            violations) — returns a typed error to the model

Grants: "always" on an ask records {permission, pattern} in flags and
settles matching pending asks — patterns ride the request, per the
opencode semantics the doc borrows.
"""

from __future__ import annotations

import asyncio
import fnmatch
import uuid
from dataclasses import dataclass
from typing import Any, Literal

from .catalog import op_class as catalog_op_class
from .tools import op_class, Pending
from .tools.base import sub_action

Decision = Literal["allow", "ask", "deny"]

MODE_ORDER = {"apprentice": 0, "adept": 1, "scribe": 2, "archmage": 3}


@dataclass
class GateResult:
    decision: Decision
    reason: str = ""
    # for ask — the scope an 'always' answer grants
    permission: str = ""
    patterns: list[str] | None = None


def call_class(name: str, args: dict[str, Any]) -> str:
    """The op's permission class. db_query delegates to the catalog —
    state.set is mutate while everything else there is read."""
    if name == "db_query":
        return catalog_op_class(
            str(args.get("db") or ""), str(args.get("operation") or ""))
    if name == "bio_fetch":
        # call(ingest=true) writes the knowledge graph — a mutate
        # hiding inside a read-classed action
        if str(args.get("action") or "") == "call" and args.get("ingest"):
            return "mutate"
        return "read"
    if name == "agent_op":
        # sub-actions live in payload — todo list and cron list are
        # reads; the rest mutate
        action = str(args.get("action") or "")
        payload = args.get("payload")
        sub = sub_action(payload)
        if action in ("todo", "cron") and sub == "list":
            return "read"
        if action == "routine":
            from .routines import ROUTINE_READ_OPS
            return "read" if sub in ROUTINE_READ_OPS else "mutate"
        return "mutate" if action in ("todo", "cron") \
            else op_class(name, action or "*")
    if name == "studio_control":
        action = str(args.get("action") or "*")
        if action == "call":
            # surface ops carry their class in payload.op — read-only
            # viewer ops (snapshot, describe, contacts…) don't ask
            from .tools.studio_ops import CALL_READ_OPS
            payload = args.get("payload")
            op = str(payload.get("op") or "") \
                if isinstance(payload, dict) else ""
            return "read" if op in CALL_READ_OPS else "mutate"
        return op_class(name, action)
    action = str(args.get("action") or args.get("scope") or "*")
    return op_class(name, action)


def _pattern_for(name: str, args: dict[str, Any]) -> list[str]:
    """The scope an 'always' answer would grant — concrete paths the
    request touches, per the borrowed semantics."""
    pats: list[str] = []
    for key in ("path", "ws", "session", "run", "target",
                "cmd", "command", "pack", "package", "env"):
        v = args.get(key)
        if v:
            pats.append(str(v))
    # models occasionally send payload as a bare string — a non-dict
    # payload means no nested patterns, not a crash. db_query carries
    # the same operation scope inside `params`.
    scopes = []
    for key in ("payload", "params"):
        v = args.get(key)
        scopes.append(v if isinstance(v, dict) else {})
    for scope in scopes:
        for key in ("src", "dst", "path", "node_id", "cmd", "command",
                    "pack", "package", "env"):
            if scope.get(key):
                pats.append(str(scope[key]))
    return pats or ["*"]


def _granted(flags: dict[str, Any], permission: str,
             patterns: list[str]) -> bool:
    """Wildcard match against persisted grants — any grant pattern
    covering ALL request patterns settles the ask."""
    grants = ((flags.get("allowlist") or {}).get(permission)) or []
    for want in patterns:
        if not any(fnmatch.fnmatchcase(want, str(g)) for g in grants):
            return False
    return True


def decide(flags: dict[str, Any], name: str,
           args: dict[str, Any]) -> GateResult:
    # providers coerce args to dict, but a gate crash kills the whole
    # turn — treat anything else as 'no args'
    if not isinstance(args, dict):
        args = {}
    mode = str(flags.get("permission_mode") or "adept")
    cls = call_class(name, args)
    if name == "db_query":
        # Catalog authority is per database+operation. The old action/
        # scope derivation collapsed every catalog mutation into
        # db_query:*, so one always-grant silently unlocked state,
        # memory, graph and hub-install writes forever.
        db = str(args.get("db") or "*")
        op = str(args.get("operation") or "*")
        perm = f"db_query:{db}.{op}"
    else:
        perm = f"{name}:{args.get('action') or args.get('scope') or '*'}"
    patterns = _pattern_for(name, args)

    # tool disabled in settings — a flat deny, no ask: the user
    # configured it off, the model gets a typed explanation
    if name in set(flags.get("disabled_tools") or []):
        return GateResult(
            "deny", f"tool '{name}' is disabled in agent settings")

    # named family toggles from the flags API — off means off
    if name == "db_query":
        if flags.get("db_queries_enabled") is False:
            return GateResult(
                "deny", "db_query is disabled in agent settings")
        if str(args.get("db")) == "memory" and \
                flags.get("memory_enabled") is False:
            return GateResult(
                "deny", "memory access is disabled in agent settings")
    if name == "web_op" and flags.get("web_enabled") is False:
        return GateResult(
            "deny", "web access is disabled in agent settings")
    if name == "bio_fetch" and flags.get("bio_enabled") is False:
        return GateResult(
            "deny", "bio database access is disabled in agent settings")

    # deny rules — "tool" or "tool:glob" matched against the request's
    # patterns; denies beat every mode including archmage (deny rules
    # are user policy, not mode semantics)
    for rule in flags.get("deny") or []:
        tool_pat, _, arg_pat = str(rule).partition(":")
        if not fnmatch.fnmatchcase(name, tool_pat):
            continue
        if not arg_pat or any(fnmatch.fnmatchcase(p, arg_pat)
                              for p in patterns):
            return GateResult(
                "deny", f"denied by rule '{rule}'")

    # invariant 6: undeclared = ASK, never ALLOW — and never DENY either
    # (denial is enforcement, unknown is ignorance — asks are how the
    # user stays in charge of ops the table doesn't know yet)
    if cls == "unknown":
        cls = "mutate"

    # archmage is autonomous — ask_user suspending the turn on human
    # input would hang a run nobody is watching; deny with a steer so
    # the model decides itself or states the need in its reply. Deny
    # rules above still win — an explicit ask_user deny stays denied.
    if name == "ask_user" and mode == "archmage":
        return GateResult(
            "deny",
            "autonomous mode — no one is watching asks; pick the best "
            "option yourself, or state what you need in your reply")

    # agent_op routine mutations are a HARD ask under every mode —
    # an autonomous turn must not rewrite the spec it runs under; in a
    # routine turn the loop maps this onto a durable approval row
    if name == "agent_op" and str(args.get("action") or "") == "routine":
        from .routines import is_routine_op_mutation
        if is_routine_op_mutation(args):
            return GateResult(
                "ask", "routine spec mutations always need a human",
                perm, patterns)

    if mode == "archmage":
        return GateResult("allow")

    if mode == "scribe":
        if cls == "read":
            return GateResult("allow")
        return GateResult(
            "deny",
            "scribe mode — plan only; propose the change, don't apply it")

    if mode == "apprentice":
        return GateResult("ask", "apprentice asks on every call",
                          perm, patterns)

    # adept — reads free, mutate/destructive ask (grants short-circuit)
    if cls == "read" or _granted(flags, perm, patterns):
        return GateResult("allow")
    return GateResult(
        "ask", f"{cls} op under adept mode", perm, patterns)


def grant(flags: dict[str, Any], store: Any, permission: str,
          pattern: str, owner: str | None = None) -> list[str]:
    """Persist an 'always' grant — merged into flags.allowlist under
    the store lock so concurrent PATCHes can't lose each other.

    Returns the request_ids of pending asks the grant auto-resolved, so
    the caller can sweep their cards on every client."""
    def add(current: dict[str, Any] | None) -> dict[str, Any]:
        f = dict(current or {})
        allow = dict(f.get("allowlist") or {})
        pats = list(allow.get(permission) or [])
        if pattern not in pats:
            pats.append(pattern)
        allow[permission] = pats
        f["allowlist"] = allow
        return f
    new_flags = store.update_setting_json("agent.flags", add)

    # 'always' settles matching pending asks — approving data/** flushes
    # queued asks it already covers (CONTROL_PLANE §1), no double-prompt
    resolved: list[str] = []
    for rid, p in list(ASKS._pending.items()):
        # one user's grant never settles another user's pending asks
        if p.owner != owner or p.kind != "permission" or p.future.done():
            continue
        if p.display.get("permission") != permission:
            continue
        pats = p.display.get("patterns") or ["*"]
        if _granted(new_flags if isinstance(new_flags, dict) else flags,
                    permission, [str(x) for x in pats]):
            if ASKS.resolve(rid, {"approved": True, "always": False,
                                  "message": "covered by an earlier always"}):
                resolved.append(rid)
    return resolved


# -- pending permission asks (loop-side plumbing) ------------------------------


class AskRegistry:
    """Futures for asks + permission waits, resolved by the asks
    endpoint. Keyed by request id; the loop awaits, the UI answers."""

    def __init__(self) -> None:
        self._pending: dict[str, Pending] = {}

    def open(self, pending: Pending) -> None:
        self._pending[pending.request_id] = pending

    def _get(self, request_id: str, owner: str | None) -> Pending | None:
        """Look up a pending ask — None when the caller supplies an
        owner that doesn't match the ask's (another user's ask is
        invisible, same as a missing one)."""
        p = self._pending.get(request_id)
        if p is None or (owner is not None and p.owner != owner):
            return None
        return p

    def resolve(self, request_id: str, value: Any,
                owner: str | None = None) -> bool:
        p = self._get(request_id, owner)
        if p is None or p.future.done():
            return False
        self._pending.pop(request_id, None)
        p.future.set_result(value)
        return True

    def reject(self, request_id: str, message: str = "",
               owner: str | None = None) -> bool:
        p = self._get(request_id, owner)
        if p is None or p.future.done():
            return False
        self._pending.pop(request_id, None)
        p.future.set_result({"approved": False, "message": message})
        # a 'no' means stop asking — sweep this session's other pending
        # asks (CONTROL_PLANE §1 reject semantics)
        sid = p.display.get("session_id")
        siblings = [
            rid for rid, q in self._pending.items()
            if q.display.get("session_id") == sid
        ] if sid else []
        self.sweep(siblings)
        return True

    def pending(self, owner: str | None = None) -> list[dict[str, Any]]:
        return [
            {"id": p.request_id, "kind": p.kind, **p.display}
            for p in self._pending.values()
            if not p.future.done()
            and (owner is None or p.owner == owner)
        ]

    def sweep(self, session_ask_ids: list[str] | None = None) -> int:
        """'No' to one ask means stop asking — a rejection sweeps other
        pending asks in the session (per the borrowed semantics)."""
        n = 0
        for rid, p in list(self._pending.items()):
            if session_ask_ids is None or rid in session_ask_ids:
                if not p.future.done():
                    p.future.set_result({"approved": False,
                                         "message": "superseded by rejection"})
                    n += 1
                self._pending.pop(rid, None)
        return n


ASKS = AskRegistry()


def new_permission_ask(call_name: str, args: dict[str, Any],
                       gate: GateResult) -> Pending:
    return Pending(
        kind="permission",
        request_id=f"perm-{uuid.uuid4().hex[:12]}",
        future=asyncio.get_running_loop().create_future(),
        display={
            "tool": call_name, "args": args,
            "permission": gate.permission,
            "patterns": gate.patterns,
            "reason": gate.reason,
        },
    )
