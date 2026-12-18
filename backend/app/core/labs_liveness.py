# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Labs account liveness — logs out deleted accounts automatically.

Firebase-bound users keep a 12h local session even after their Labs
account is deleted (auth + entitlement live in Firestore; sessions are
opaque local tokens). A periodic sweep asks labs whether each bound
firebase_uid still has a users/{uid} doc; a definitive "gone" revokes
that user's sessions and deactivates the os_user — the next request is
401 and live WS sessions are kicked via session.revoked.

Fail-open by design: network errors, labs down, or a 5xx retry next
tick. Only an explicit {exists:false} acts — a blip never logs a live
user out. Skips entirely when the service key or firebase auth isn't
configured (local-auth deployments have nothing to check).
"""

import asyncio
import logging
import os
from typing import Any

from ..hub.functions_client import FunctionsClient

log = logging.getLogger(__name__)

INTERVAL_S = 900      # 15 min between sweeps
FIRST_DELAY_S = 30    # let the app settle before the first sweep


class LabsLiveness:
    def __init__(self, state: Any) -> None:
        self._state = state
        self._task: asyncio.Task | None = None

    def start(self) -> None:
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass

    async def _loop(self) -> None:
        await asyncio.sleep(FIRST_DELAY_S)
        while True:
            try:
                await self._sweep()
            except Exception:
                log.exception("labs liveness sweep failed — retrying next tick")
            await asyncio.sleep(INTERVAL_S)

    def _bound_users(self) -> list[tuple[str, str]]:
        """(os_user_id, firebase_uid) with a live session — only users
        who could still be logged in are worth the network call.
        auth_provider='anonymous' rows are guest accounts: they have a
        Firebase uid but deliberately NO Labs users/{uid} doc, so the
        exists probe would false-positive and deactivate them."""
        rows = self._state.hub.read(
            """SELECT DISTINCT u.id, u.firebase_uid
               FROM os_users u
               JOIN sessions_registry s ON s.user_id = u.id
               WHERE u.firebase_uid IS NOT NULL AND u.is_active = 1
                 AND (u.auth_provider IS NULL
                      OR u.auth_provider != 'anonymous')
                 AND s.revoked = 0 AND s.expires_at > datetime('now')""",
        )
        return [(r["id"], r["firebase_uid"]) for r in rows]

    async def _sweep(self) -> None:
        # SORCERY_LABS_LIVENESS=0 disables the sweep — dev meshes run
        # against ephemeral Firebase emulators whose Firestore wipes
        # would otherwise mass-deactivate every bound user.
        if os.environ.get("SORCERY_LABS_LIVENESS", "1") == "0":
            return
        key = os.environ.get("SORCERY_INGEST_KEY")
        if not key:
            return
        users = self._bound_users()
        if not users:
            return
        # server-to-server through the callable surface — functions are
        # the only door to shared Firestore; the old labs
        # /api/internal/account-exists route needed adminDb creds.
        fn = FunctionsClient.from_config(self._state.config)
        if fn is None:
            return
        for user_id, fb_uid in users:
            try:
                res = await asyncio.to_thread(
                    fn.call, "serviceAccountExists",
                    {"service_key": key, "uid": fb_uid},
                )
            except Exception:
                continue  # unreachable/denied — fail open, retry next tick
            if (res or {}).get("exists") is not False:
                continue
            log.warning(
                "labs account %s gone — revoking sessions for %s",
                fb_uid, user_id)
            try:
                self._state.sessions.revoke_all_for_user(user_id)
                self._state.users.deactivate(user_id)
            except Exception:
                log.exception("liveness revocation failed for %s", user_id)
