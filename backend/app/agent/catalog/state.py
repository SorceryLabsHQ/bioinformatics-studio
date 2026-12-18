# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=state — application state the agent can read and lightly write.

Reads: settings, workspace folders, recents, chat sessions.
Writes: `set` — user-scope settings only, and only keys under an
allowlisted prefix so the agent can't rewrite auth/policy state from
a prompt. This is the only catalog db with a mutate-class op.
"""

from __future__ import annotations

from typing import Any

from . import CatalogError

# keys the agent may set — namespaced; anything else is deny-by-shape,
# not just gated. Extend deliberately.
SETTABLE_PREFIXES = ("agent.", "ui.", "canvas.")

# ...except these — agent.flags IS the permission system; letting the
# model set it is a self-grant (permission_mode: archmage → everything
# allowed). The flags API is the user's, not the tool's.
FORBIDDEN_KEYS = {"agent.flags", "agent.grants"}


def get(ctx: Any, key: str = "", default: Any = None) -> dict[str, Any]:
    if not key:
        return {"settings": ctx.store.get_settings(scope="user")}
    v = ctx.store.get_setting(key, scope="user")
    return {"key": key, "value": v if v is not None else default}


def set(ctx: Any, key: str = "", value: Any = None) -> dict[str, Any]:
    if key in FORBIDDEN_KEYS:
        raise PermissionError(
            f"key '{key}' holds permission state — not settable; "
            "the flags API owns it")
    if not key or not any(key.startswith(p) for p in SETTABLE_PREFIXES):
        raise PermissionError(
            f"key '{key}' is not agent-settable — "
            f"allowed prefixes: {SETTABLE_PREFIXES}")
    ctx.store.set_setting(key, value, scope="user")
    return {"key": key, "value": value}


def workspaces(ctx: Any) -> list[dict[str, Any]]:
    return [
        {"id": f.id, "name": f.name, "path": str(f.path),
         "missing": f.missing}
        for f in ctx.workspaces.list()
    ]


def recents(ctx: Any) -> list[dict[str, Any]]:
    v = ctx.store.get_setting("ui.recents", scope="user")
    return v if isinstance(v, list) else []


def sessions(ctx: Any) -> list[dict[str, Any]]:
    return ctx.store.list_agent_sessions()


def envs(ctx: Any) -> list[dict[str, Any]]:
    """Package-manager environments (conda/venv/system) — the ids
    `canvas_apply set_env` and the runbook env select consume."""
    from ..tools.base import ToolError
    from ..tools.pkg_env import list_envs
    try:
        return list_envs(ctx)
    except ToolError as e:
        raise CatalogError(e.code, e.message)


def history(ctx: Any, session_id: str = "",
            limit: int = 50) -> dict[str, Any]:
    """One chat session's transcript — this is where @chat("id")
    mentions resolve. Returns the newest `limit` messages in order;
    tool rows keep their JSON result content, trimmed per row."""
    if not session_id:
        raise CatalogError("bad_args", "history needs a session_id")
    sess = ctx.store.get_agent_session(session_id)
    if sess is None:
        raise CatalogError(
            "not_found",
            f"no chat session '{session_id}' — db=state op=sessions "
            "lists live ids")
    rows = ctx.store.list_agent_messages(session_id)
    tail = rows[-max(1, int(limit)):]
    msgs = []
    for m in tail:
        row: dict[str, Any] = {
            "role": m["role"],
            "content": str(m.get("content") or "")[:8000],
            "created_at": m.get("created_at"),
        }
        if m.get("tool_calls"):
            row["tool_calls"] = m["tool_calls"]
        if m.get("meta"):
            row["meta"] = m["meta"]
        msgs.append(row)
    return {
        "session": {
            "id": sess["id"], "title": sess.get("title"),
            "model": sess.get("model"),
            "forked_from": sess.get("forked_from"),
        },
        "count": len(rows),
        "shown": len(tail),
        "messages": msgs,
    }


OPS = {
    "get": get,
    "set": set,
    "workspaces": workspaces,
    "recents": recents,
    "sessions": sessions,
    "history": history,
    "envs": envs,
}
