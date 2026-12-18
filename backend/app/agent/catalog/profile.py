# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=profile — the user's working profile: standing RULES (the user's
own instructions, enforced) and observed HABITS (inferred, hints).
Shared by every chat of the user; see agent/profile.py."""

from __future__ import annotations

from typing import Any

from .. import profile as _p


def add_rule(ctx: Any, text: str = "", quote: str = "",
             scope_kind: str = "global", scope_value: str = "",
             param: str = "", value: Any = None,
             confirmed: bool = False) -> dict[str, Any]:
    return _p.add_rule(ctx.store, text, scope_kind=scope_kind,
                       scope_value=scope_value, param=param, value=value,
                       quote=quote, session_id=ctx.session_id,
                       confirmed=bool(confirmed))


def observe(ctx: Any, text: str = "", scope_kind: str = "global",
            scope_value: str = "") -> dict[str, Any]:
    return _p.observe(ctx.store, text, scope_kind=scope_kind,
                      scope_value=scope_value, session_id=ctx.session_id)


def promote(ctx: Any, id: str = "", quote: str = "") -> dict[str, Any]:
    return _p.promote(ctx.store, id, quote=quote,
                      session_id=ctx.session_id)


def list_op(ctx: Any, status: str | None = None,
            tier: str | None = None) -> list[dict[str, Any]]:
    return _p.list_items(ctx.store, status, tier)


def applicable(ctx: Any, tool: str = "", provider: str = "",
               graph_id: str = "", workspace: str = "",
               text: str = "") -> dict[str, Any]:
    return _p.applicable(ctx.store, tool=tool, provider=provider,
                         graph_id=graph_id, workspace=workspace, text=text)


def _status(action: str):
    def op(ctx: Any, id: str = "", confirmed: bool = False) -> dict[str, Any]:
        # rules are the USER's instructions — the agent never deletes or
        # disables a live one on its own say-so (the UI buttons call
        # set_status directly: that click is the user's confirmation)
        if action in ("delete", "disable") and not confirmed:
            row = next((r for r in _p.list_items(ctx.store, "active", "rule")
                        if r["id"] == id), None)
            if row:
                return {"done": False, "needs_confirmation": True,
                        "rule": row,
                        "hint": f"this is the user's live rule — ask_user "
                                f"before you {action} it. To REPLACE a "
                                "value use add_rule (it supersedes the "
                                "old one and keeps history)."}
        return _p.set_status(ctx.store, id, action)
    return op


OPS = {"add_rule": add_rule, "observe": observe, "promote": promote,
       "list": list_op, "applicable": applicable,
       "disable": _status("disable"), "enable": _status("enable"),
       "dismiss": _status("dismiss"), "delete": _status("delete")}
