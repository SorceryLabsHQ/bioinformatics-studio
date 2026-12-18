# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Sorcery Hub client — the registry's HTTP + token bridge.

One implementation behind two front doors:

  • `routes/hub/hub_router.py` — the `/api/hub/*` proxy the frontend
    calls (thin route functions over this client).
  • `agent/catalog/hub.py` — `db_query(db="hub")`, the agent's own
    registry surface. Same token attach, same refresh-retry, same base
    URL resolution, so an agent install and a UI install can never
    disagree about who the caller is.

Credential model (extension_hub/PLAN.md): the hub access/refresh pair
lives in SecretService keyed per user; the caller's browser never holds
it. Reads pass through anonymously when signed out, so public browse
works either way.

`state` here is the FastAPI `app.state` — passed directly by the agent
(a worker thread has no Request) and via `request.app.state` by routes.
"""

from __future__ import annotations

import time
from typing import Any

import httpx
from fastapi import HTTPException

from ..core import endpoints
from .secrets import SecretError

# Hub GETs (especially nodes?full=1 during install) can sit behind EFS
# publish work. Surfacing that as "hub unreachable: ReadTimeout" while
# /healthz is green was the recurring install failure — keep these high.
TIMEOUT = httpx.Timeout(120.0, connect=5.0)
PUBLISH_TIMEOUT = httpx.Timeout(180.0, connect=5.0)
# Install/download fetches pack detail + full node sources in one go.
INSTALL_TIMEOUT = httpx.Timeout(180.0, connect=5.0)

INSTALLED_KEY = "hub.installed"   # {pack_id: {version, installed_at, node_ids}}
USERNAME_KEY = "hub.username"

# The registry list walks every repo on disk — cache it per (query,
# viewer) so Browse mounts/searches don't pay a hub round-trip each
# time. Writes through `raw()` clear it; TTL is the backstop.
LIST_TTL_S = 120.0
_list_cache: dict[tuple, tuple[float, Any]] = {}


def _client(
    base_url: str, timeout: httpx.Timeout | None = None,
) -> httpx.AsyncClient:
    """Factory indirection — tests patch this to inject MockTransport
    without touching the global httpx class."""
    return httpx.AsyncClient(
        base_url=base_url, timeout=timeout or TIMEOUT)


def _access_key(uid: str) -> str:
    return f"hub.access.{uid}"


def _refresh_key(uid: str) -> str:
    return f"hub.refresh.{uid}"


class HubClient:
    """Per-user handle on the registry. Cheap to build — hold it for a
    turn, not for the process (the caller's tokens can be replaced
    mid-session by a sign-in)."""

    def __init__(self, state: Any, user_id: str) -> None:
        self.state = state
        self.user_id = user_id

    # -- config / storage ------------------------------------------------------

    def bases(self) -> list[str]:
        """Hub base URLs in try order. A configured hub_url (env/config)
        wins outright; otherwise the profile's registry is primary and
        the local sidecar is the fallback — tried only on transport
        failure, never on HTTP errors."""
        return endpoints.resolve(self.state.config).hub_candidates()

    def store(self) -> Any:
        return self.state.user_ctx.store_for(self.user_id)

    def secret(self, key: str) -> str | None:
        try:
            return self.state.secrets.resolve(key)
        except SecretError:
            return None

    def put_secret(self, key: str, value: str) -> None:
        self.state.secrets.put(
            key, value, scope="user", scope_id=self.user_id,
            created_by=self.user_id)

    def drop_secret(self, key: str) -> None:
        try:
            self.state.secrets.delete(key)
        except SecretError:
            pass

    # -- identity --------------------------------------------------------------

    @property
    def username(self) -> str | None:
        return self.store().get_setting(USERNAME_KEY)

    def store_tokens(self, tokens: dict, username: str) -> None:
        self.put_secret(_access_key(self.user_id), tokens["access_token"])
        self.put_secret(_refresh_key(self.user_id), tokens["refresh_token"])
        self.store().set_setting(USERNAME_KEY, username)

    def clear_tokens(self) -> None:
        self.drop_secret(_access_key(self.user_id))
        self.drop_secret(_refresh_key(self.user_id))
        self.store().set_setting(USERNAME_KEY, None)

    def access_token(self) -> str | None:
        return self.secret(_access_key(self.user_id))

    async def refresh(self) -> str | None:
        """Exchange the stored refresh token → new access token. None
        when no refresh token exists or the hub rejects it."""
        rt = self.secret(_refresh_key(self.user_id))
        if not rt:
            return None
        r = None
        for base in self.bases():
            try:
                async with _client(base) as c:
                    r = await c.post("/auth/refresh",
                                     json={"refresh_token": rt})
                break
            except httpx.HTTPError:
                continue
        if r is None or r.status_code != 200:
            return None
        pair = r.json()
        self.put_secret(_access_key(self.user_id), pair["access_token"])
        self.put_secret(_refresh_key(self.user_id), pair["refresh_token"])
        return pair["access_token"]

    # -- transport -------------------------------------------------------------

    async def raw(
        self,
        method: str,
        path: str,
        *,
        params: dict | None = None,
        json: Any = None,
        auth_required: bool = False,
        timeout: httpx.Timeout | None = None,
    ) -> httpx.Response:
        """One hub round-trip with token attach + single refresh-retry.

        Error mapping: hub JSON `detail` is preserved verbatim; transport
        failures surface as 502 so callers can tell "hub down" apart from
        "hub said no". Mutating calls default to PUBLISH_TIMEOUT — node
        pushes and tags can sit behind the EFS git queue for >60s."""
        token = self.access_token()
        if auth_required and not token:
            token = await self.refresh()
            if not token:
                raise HTTPException(401, "sign in to Sorcery Hub first")
        if timeout is None:
            timeout = (
                TIMEOUT if method.upper() == "GET" else PUBLISH_TIMEOUT)

        async def _do(tok: str | None) -> httpx.Response:
            headers = {"authorization": f"Bearer {tok}"} if tok else {}
            last_exc: httpx.HTTPError | None = None
            for base in self.bases():
                try:
                    async with _client(base, timeout=timeout) as c:
                        return await c.request(
                            method, path, params=params, json=json,
                            headers=headers)
                except httpx.HTTPError as e:
                    last_exc = e
            raise HTTPException(
                502, f"hub unreachable: {last_exc.__class__.__name__}")

        r = await _do(token)
        if r.status_code == 401 and token:
            fresh = await self.refresh()
            if fresh:
                r = await _do(fresh)
            if r.status_code == 401:
                self.clear_tokens()
        if r.status_code >= 400:
            try:
                detail = r.json().get("detail", f"hub error {r.status_code}")
            except Exception:
                detail = f"hub error {r.status_code}"
            raise HTTPException(r.status_code, detail)
        if method != "GET":
            # any successful write can change the browse list — new repo,
            # manifest/tags/visibility edits, publish/version bumps
            _list_cache.clear()
        return r

    async def call(self, method: str, path: str, **kw) -> Any:
        """The body as JSON (None for an empty response)."""
        r = await self.raw(method, path, **kw)
        return r.json() if r.content else None

    async def get(self, path: str, **kw) -> Any:
        return await self.call("GET", path, **kw)

    async def get_install(self, path: str, **kw) -> Any:
        """GET with INSTALL_TIMEOUT — pack detail / nodes?full=1."""
        kw.setdefault("timeout", INSTALL_TIMEOUT)
        return await self.call("GET", path, **kw)

    # -- cached browse list ----------------------------------------------------

    async def packages(
        self, q: str = "", tag: str = "", owner: str = "",
        limit: int = 50, offset: int = 0,
    ) -> dict:
        key = (q, tag, owner, limit, offset, self.username or "")
        now = time.monotonic()
        hit = _list_cache.get(key)
        if hit and hit[0] > now:
            return hit[1]
        body = await self.get("/v1/packages", params={
            "q": q, "tag": tag, "owner": owner,
            "limit": limit, "offset": offset}) or {}
        for k in [k for k, v in _list_cache.items() if v[0] <= now]:
            _list_cache.pop(k, None)
        _list_cache[key] = (now + LIST_TTL_S, body)
        return body

    # -- install records -------------------------------------------------------

    def installed(self) -> dict:
        return self.store().get_setting(INSTALLED_KEY) or {}

    def set_installed(self, records: dict) -> None:
        self.store().set_setting(INSTALLED_KEY, records)


def client(state: Any, user: Any) -> HubClient:
    """Build a client from either `app.state` or a FastAPI Request and
    anything carrying `.id` (CurrentUser or the agent's user-lite)."""
    app_state = getattr(getattr(state, "app", None), "state", state)
    return HubClient(app_state, user.id)
