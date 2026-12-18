# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Request-level auth dependencies — the composition rules from
AUTH_ADMIN_FOUNDATIONS §9:

    require_auth  → valid session → CurrentUser
    require_admin → CurrentUser with is_admin
    org roles     → checked per-route against the target org

`Authorization: Bearer <token>` is the only credential channel for now;
cookie mode lands with the server-tier supervisor.
"""

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from fastapi import Depends, HTTPException, Request

from .core.desktop import desktop_mode


@dataclass
class CurrentUser:
    id: str
    username: str
    is_admin: bool
    session_id: str
    os_username: str | None = None
    home_dir: str | None = None

    @property
    def subject(self) -> str:
        return f"user:{self.id}"


def _bearer_token(request: Request) -> str | None:
    auth = request.headers.get("authorization", "")
    if auth.startswith("Bearer "):
        return auth[7:].strip() or None
    return None


def verify_token(request, token: str | None) -> dict | None:
    """Verify a session token presented OUTSIDE the Authorization header
    (query/path tokens for <img>/<a>/WebSocket channels). Applies the
    same pair-session device-fingerprint binding as require_auth — a
    leaked token-in-URL must not authenticate without the device key
    the tunnel stamps on proxied requests. Works for Request and
    WebSocket alike (both expose .app/.headers)."""
    if not token:
        return None
    verified = request.app.state.sessions.verify(token)
    if not verified:
        return None
    fp = verified.get("device_fp") or ""
    if fp and request.headers.get("x-remote-fp") != fp:
        return None
    return verified


def require_auth(request: Request) -> CurrentUser:
    token = _bearer_token(request)
    if not token:
        raise HTTPException(401, "authentication required")
    verified = request.app.state.sessions.verify(token)
    if not verified:
        raise HTTPException(401, "invalid or expired session")
    # pair-minted sessions are device-bound: the token only works over
    # a tunnel attached with the same key. The desktop peer stamps the
    # observed fp on every proxied request (client copies are stripped
    # at the peer) — no header or a mismatch means the credential left
    # the device it was issued to.
    fp = verified.get("device_fp") or ""
    if fp and request.headers.get("x-remote-fp") != fp:
        raise HTTPException(401, "invalid or expired session")
    user = request.app.state.users.get(verified["user_id"])
    if not user:
        raise HTTPException(401, "invalid or expired session")
    request.app.state.users.touch_seen(user["id"])
    return CurrentUser(
        id=user["id"],
        username=user["app_username"],
        is_admin=bool(user["is_admin"]),
        session_id=verified["session_id"],
        os_username=user.get("os_username"),
        home_dir=user.get("home_dir"),
    )


# -- per-user resource resolution ----------------------------------------------
#
# Everything user-shaped resolves through these: the user's own Store
# (settings/agent/profile/layout), their workspace registry, and their
# FileService. The global app.state.store is deployment-level only.


def user_store(request: Request, user: CurrentUser = Depends(require_auth)):
    return request.app.state.user_ctx.store_for(user.id)


def user_workspaces(request: Request, user: CurrentUser = Depends(require_auth)):
    return request.app.state.user_ctx.workspaces_for(user.id, user.home_dir)


def user_files(request: Request, user: CurrentUser = Depends(require_auth)):
    return request.app.state.user_ctx.files_for(user.id, user.home_dir)


def require_admin(user: CurrentUser = Depends(require_auth)) -> CurrentUser:
    if not user.is_admin:
        raise HTTPException(403, "admin required")
    return user


def user_workspace_root(request: Request, user: CurrentUser) -> Path:
    """The largest dir this user may register workspace roots under —
    their home dir when it exists, else their per-user workspace dir."""
    if user.home_dir and Path(user.home_dir).is_dir():
        return Path(user.home_dir)
    return request.app.state.user_ctx.workspace_dir(user.id)


def require_workspace_path(
    request: Request, user: CurrentUser, path: Path
) -> Path:
    """Server-tier confinement for anything that becomes a workspace
    root — workspace folders, routine watch/hook paths. On server tier
    it must sit inside the user's root; desktop mode has no privilege
    boundary to protect. Returns the resolved path."""
    path = path.expanduser().resolve()
    if not desktop_mode():
        root = user_workspace_root(request, user).resolve()
        if path != root and root not in path.parents:
            raise HTTPException(
                403,
                f"workspace roots must be inside {root} — ask an admin "
                "for a shared mount if you need host paths")
    return path


def audit_actor(request: Request) -> dict[str, Any]:
    """Best-effort actor info for audit rows on unauthenticated paths
    (e.g. failed logins) — never raises."""
    return {
        "source_ip": request.client.host if request.client else None,
        "user_agent": request.headers.get("user-agent"),
    }
