"""Fire-and-forget mirror of agent routines to Sorcery Labs Firestore.

Local sqlite (agent_routines) is canonical. The mirror on Labs
(`agents/{uid}__{rid}` via the ingest-key /api/hub/agents surface) is
a backup — a user's agents survive a lost machine, and Labs can list
them. Only Firebase-linked users mirror; a local-only account has no
Labs identity to hang a doc on, so the sync silently skips. Failures
never block routine CRUD — a dead Labs means a stale mirror, nothing
more. Runs are NEVER mirrored: this is the agent definition only.
"""

from __future__ import annotations

import logging
import threading
from typing import Any

import httpx

from ..core import endpoints
from ..core.config import feature_enabled

log = logging.getLogger(__name__)

_TIMEOUT = httpx.Timeout(10.0, connect=3.0)


def _send(url: str, method: str, headers: dict[str, str],
          body: dict[str, Any] | None) -> None:
    """One ingest-key round-trip. Module-level so tests stub it."""
    with httpx.Client(timeout=_TIMEOUT) as c:
        r = c.request(method, url, headers=headers, json=body)
        if r.status_code >= 400:
            log.warning("labs agent mirror %s -> %s: %s",
                        method, url, r.status_code)


def _identity(state: Any, user_id: str) -> tuple[str | None, str | None]:
    try:
        row = state.users.get(user_id) or {}
    except Exception:
        return None, None
    return row.get("firebase_uid"), row.get("app_username")


def _push(state: Any, user_id: str, routine: dict[str, Any],
          op: str) -> None:
    """op: 'upsert' | 'delete'. All failure paths are swallowed — the
    mirror is a backup, never a blocker."""
    try:
        cfg = getattr(state, "config", None)
        if not feature_enabled(
            "labs_agent_mirror",
            default=False,
            config=cfg,
            env_var="SORCERY_LABS_AGENT_MIRROR",
        ):
            return
        ep = endpoints.resolve(cfg)
        base = ep.labs_api()
        headers = ep.auth_headers()
        if not base or not headers:
            return                      # ingest key / labs unconfigured
        uid, username = _identity(state, user_id)
        if not uid:
            return                      # local account — no Labs identity
        url = f"{base}/api/hub/agents"
        if op == "delete":
            rid = str(routine.get("id") or "")
            _send(f"{url}?uid={uid}&rid={rid}", "DELETE", headers, None)
        else:
            _send(url, "POST", headers, {
                "uid": uid,
                "username": username,
                "source": "sorcery-studio",
                "agent": routine,
            })
    except Exception as e:
        log.warning("labs agent mirror failed (%s): %s", op, e)


def mirror_fn(state: Any, user_id: str):
    """Returns fn(routine, op) suitable for routines.py's `mirror` arg —
    every call spawns a daemon thread so the request/turn path never
    waits on Labs. Sync callers (tests) invoke _push directly."""
    if state is None:
        return lambda routine, op: None

    def fn(routine: dict[str, Any], op: str) -> None:
        threading.Thread(
            target=_push, args=(state, user_id, routine, op),
            daemon=True).start()

    return fn
