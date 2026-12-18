# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Session service — issue / verify / revoke opaque bearer tokens.

The DB stores sha256(token) only. Expiry is checked at verify time;
revocation is a flag flip — a demoted/deactivated user's sessions die
immediately, not at expiry.
"""

from datetime import datetime, timedelta, timezone
from typing import Any

from ..core.security import new_id, new_token, token_digest
from .store import HubStore

SESSION_TTL_HOURS = 12


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%d %H:%M:%S")


class SessionService:
    def __init__(self, store: HubStore, bus: Any = None) -> None:
        self.store = store
        self.bus = bus

    def _notify_revoked(self, user_id: str) -> None:
        """Kick live /ws connections — revoked sessions must die on the
        wire too, not just on the next REST call."""
        if self.bus:
            self.bus.publish("session.revoked", {"user_id": user_id})

    def issue(
        self, user_id: str, *, ip: str | None = None,
        user_agent: str | None = None, device_fp: str = ""
    ) -> dict[str, Any]:
        self.prune()
        token = new_token()
        session_id = new_id()
        self.store.write(
            """INSERT INTO sessions_registry
               (id, user_id, token_hash, expires_at, ip, user_agent,
                device_fp)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (
                session_id,
                user_id,
                token_digest(token),
                _iso(_now() + timedelta(hours=SESSION_TTL_HOURS)),
                ip,
                user_agent,
                device_fp,
            ),
        )
        return {"session_id": session_id, "token": token}

    def verify(self, token: str) -> dict[str, Any] | None:
        """Token → {session_id, user, device_fp} or None. Single join;
        treats a revoked or expired row identically — no oracle on
        which failed."""
        row = self.store.read_one(
            """SELECT s.id AS session_id, s.expires_at, s.revoked,
                      s.device_fp,
                      u.id AS user_id, u.is_active
               FROM sessions_registry s
               JOIN os_users u ON u.id = s.user_id
               WHERE s.token_hash = ?""",
            (token_digest(token),),
        )
        if not row or row["revoked"] or not row["is_active"]:
            return None
        if row["expires_at"] < _iso(_now()):
            return None
        return {"session_id": row["session_id"], "user_id": row["user_id"],
                "device_fp": row["device_fp"] or ""}

    def revoke(self, session_id: str) -> bool:
        def rev(conn):
            cur = conn.execute(
                "UPDATE sessions_registry SET revoked = 1 WHERE id = ?",
                (session_id,),
            )
            return cur.rowcount

        n = self.store.txn(rev)
        if n:
            row = self.store.read_one(
                "SELECT user_id FROM sessions_registry WHERE id = ?", (session_id,)
            )
            if row:
                self._notify_revoked(row["user_id"])
        return n

    def revoke_token(self, token: str) -> None:
        row = self.store.read_one(
            "SELECT user_id FROM sessions_registry WHERE token_hash = ?",
            (token_digest(token),),
        )
        self.store.write(
            "UPDATE sessions_registry SET revoked = 1 WHERE token_hash = ?",
            (token_digest(token),),
        )
        if row:
            self._notify_revoked(row["user_id"])

    def revoke_all_for_user(self, user_id: str) -> int:
        def rev(conn):
            cur = conn.execute(
                "UPDATE sessions_registry SET revoked = 1 WHERE user_id = ? AND revoked = 0",
                (user_id,),
            )
            return cur.rowcount

        n = self.store.txn(rev)
        if n:
            self._notify_revoked(user_id)
        return n

    def prune(self) -> int:
        """GC dead session rows — revoked or expired rows serve no one.
        Called on issue() so the table can't grow forever."""
        def del_(conn):
            return conn.execute(
                """DELETE FROM sessions_registry
                   WHERE revoked = 1 OR expires_at < ?""",
                (_iso(_now()),),
            ).rowcount

        return self.store.txn(del_)

    def list_for_user(self, user_id: str) -> list[dict[str, Any]]:
        rows = self.store.read(
            """SELECT id, issued_at, expires_at, revoked, ip, user_agent
               FROM sessions_registry WHERE user_id = ? ORDER BY issued_at DESC""",
            (user_id,),
        )
        return [dict(r) for r in rows]
