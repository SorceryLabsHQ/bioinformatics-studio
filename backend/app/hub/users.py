# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""User service — app users and their OS account binding.

os_users is the join row for the three identity layers
(AUTH_ADMIN_FOUNDATIONS §1): sorcery_id (future), app_username (auth +
audit actor), os_username/uid/gid/home (kernel identity, resolved via
pwd at bind time).
"""

from __future__ import annotations

import os
import re
import sqlite3
from typing import Any

try:
    import pwd  # Unix only
except ImportError:  # pragma: no cover - win32
    pwd = None  # type: ignore[assignment]

from ..core.security import hash_password, new_id, verify_password
from .store import HubStore

_USERNAME_RE = re.compile(r"^[a-zA-Z0-9_.@-]{1,64}$")


class UserError(Exception):
    def __init__(
        self, detail: str, status_code: int = 400, code: str | None = None
    ) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code
        self.code = code


def _row(r: Any) -> dict[str, Any]:
    d = dict(r)
    d.pop("password_hash", None)  # never leaves the service boundary
    d["is_admin"] = bool(d.get("is_admin"))
    d["is_active"] = bool(d.get("is_active"))
    return d


class UserService:
    def __init__(self, store: HubStore) -> None:
        self.store = store

    # -- queries -------------------------------------------------------------

    def count(self) -> int:
        return self.store.read_one("SELECT COUNT(*) AS n FROM os_users")["n"]

    def get(self, user_id: str) -> dict[str, Any] | None:
        row = self.store.read_one("SELECT * FROM os_users WHERE id = ?", (user_id,))
        return _row(row) if row else None

    def get_by_username(self, username: str) -> dict[str, Any] | None:
        row = self.store.read_one(
            "SELECT * FROM os_users WHERE app_username = ?", (username,)
        )
        return _row(row) if row else None

    def get_by_firebase_uid(self, firebase_uid: str) -> dict[str, Any] | None:
        row = self.store.read_one(
            "SELECT * FROM os_users WHERE firebase_uid = ?", (firebase_uid,)
        )
        return _row(row) if row else None

    def create_firebase(
        self,
        username: str,
        firebase_uid: str,
        *,
        is_admin: bool = False,
        auth_provider: str | None = None,
        admin_if_first: bool = False,
    ) -> dict[str, Any]:
        """Provision a local user backed by a Sorcery (Firebase) account.
        password_hash stays NULL — the account can never sign in with a
        local password (verify_credentials denies NULL hashes).
        auth_provider records the Firebase sign_in_provider so sweeps
        (labs liveness) can tell anonymous guests — who never have a
        Labs users/{uid} doc — from real Sorcery accounts.
        admin_if_first makes this user admin iff they are literally the
        first row — the count check runs inside the same write txn as
        the INSERT, so two concurrent first-logins can't both see 0."""
        if not _USERNAME_RE.match(username):
            raise UserError(
                "username must be 1-64 chars of [a-zA-Z0-9_.@-]"
            )
        user_id = new_id()

        def op(conn):
            nonlocal is_admin
            if admin_if_first and not is_admin:
                n = conn.execute(
                    "SELECT COUNT(*) AS n FROM os_users"
                ).fetchone()["n"]
                is_admin = n == 0
            conn.execute(
                """INSERT INTO os_users
                   (id, app_username, firebase_uid, is_admin, auth_provider)
                   VALUES (?, ?, ?, ?, ?)""",
                (user_id, username, firebase_uid, int(is_admin),
                 auth_provider),
            )

        try:
            self.store.txn(op)
        except sqlite3.IntegrityError:
            # tell the two unique constraints apart — a lost username
            # race is retryable (caller tries the next suffix); a uid
            # clash means the account already exists
            if self.get_by_username(username):
                raise UserError(
                    "username already exists", 409, code="username_taken"
                )
            raise UserError("account already linked", 409)
        return self.get(user_id)  # type: ignore[return-value]

    def list(self) -> list[dict[str, Any]]:
        return [
            _row(r)
            for r in self.store.read("SELECT * FROM os_users ORDER BY created_at")
        ]

    def admin_count(self) -> int:
        return self.store.read_one(
            "SELECT COUNT(*) AS n FROM os_users WHERE is_admin = 1 AND is_active = 1"
        )["n"]

    # -- auth internals --------------------------------------------------------

    # a real scrypt hash of nothing — unknown/inactive users pay the
    # same verify cost as real ones, so response time doesn't oracle
    # username existence
    _DUMMY_HASH = hash_password("not-a-real-password")

    def verify_credentials(self, username: str, password: str) -> dict[str, Any] | None:
        row = self.store.read_one(
            "SELECT * FROM os_users WHERE app_username = ?", (username,)
        )
        if not row or not row["is_active"]:
            verify_password(password, self._DUMMY_HASH)
            return None
        if not row["password_hash"]:
            verify_password(password, self._DUMMY_HASH)
            return None
        if not verify_password(password, row["password_hash"]):
            return None
        return _row(row)

    def set_password(self, user_id: str, password: str) -> None:
        if len(password) < 8:
            raise UserError("password must be at least 8 characters")
        self.store.write(
            "UPDATE os_users SET password_hash = ? WHERE id = ?",
            (hash_password(password), user_id),
        )

    def set_auth_provider(self, user_id: str, provider: str) -> None:
        self.store.write(
            "UPDATE os_users SET auth_provider = ? WHERE id = ?",
            (provider, user_id),
        )

    def touch_seen(self, user_id: str) -> None:
        self.store.write(
            "UPDATE os_users SET last_seen = datetime('now') WHERE id = ?",
            (user_id,),
        )

    # -- admin operations -------------------------------------------------------

    def create(
        self,
        username: str,
        password: str,
        *,
        is_admin: bool = False,
        display_os_user: str | None = None,
    ) -> dict[str, Any]:
        if not _USERNAME_RE.match(username):
            raise UserError(
                "username must be 1-64 chars of [a-zA-Z0-9_.@-]"
            )
        if len(password) < 8:
            raise UserError("password must be at least 8 characters")
        if self.get_by_username(username):
            raise UserError("username already exists", 409)
        user_id = new_id()
        try:
            self.store.write(
                """INSERT INTO os_users (id, app_username, password_hash, is_admin)
                   VALUES (?, ?, ?, ?)""",
                (user_id, username, hash_password(password), int(is_admin)),
            )
        except sqlite3.IntegrityError:
            raise UserError("username already exists", 409)
        if display_os_user:
            self.bind_os_account(user_id, display_os_user)
        return self.get(user_id)  # type: ignore[return-value]

    def delete(self, user_id: str) -> None:
        """Hard-delete the app user. Sessions/org+team memberships cascade
        (PRAGMA foreign_keys=ON). The bound OS account, if any, is NOT
        touched — that's the route's call (it may not be ours to delete)."""

        def op(conn) -> None:
            user = conn.execute(
                "SELECT is_admin, is_active FROM os_users WHERE id = ?",
                (user_id,),
            ).fetchone()
            if not user:
                raise UserError("user not found", 404)
            # the invariant is ≥1 ACTIVE admin — removing an already-inactive
            # admin can't reduce that count, so the guard must not fire. The
            # count runs in the same txn as the delete so two concurrent
            # removals can't both observe a second admin.
            if user["is_admin"] and user["is_active"]:
                n = conn.execute(
                    "SELECT COUNT(*) AS n FROM os_users"
                    " WHERE is_admin = 1 AND is_active = 1"
                ).fetchone()["n"]
                if n <= 1:
                    raise UserError("cannot delete the last admin", 409)
            conn.execute("DELETE FROM os_users WHERE id = ?", (user_id,))

        self.store.txn(op)

    def deactivate(self, user_id: str) -> dict[str, Any]:
        def op(conn) -> None:
            user = conn.execute(
                "SELECT is_admin, is_active FROM os_users WHERE id = ?",
                (user_id,),
            ).fetchone()
            if not user:
                raise UserError("user not found", 404)
            if user["is_admin"] and user["is_active"]:
                n = conn.execute(
                    "SELECT COUNT(*) AS n FROM os_users"
                    " WHERE is_admin = 1 AND is_active = 1"
                ).fetchone()["n"]
                if n <= 1:
                    raise UserError("cannot deactivate the last admin", 409)
            conn.execute(
                "UPDATE os_users SET is_active = 0 WHERE id = ?", (user_id,)
            )
            # deactivation kills live sessions immediately
            conn.execute(
                "UPDATE sessions_registry SET revoked = 1 WHERE user_id = ?",
                (user_id,),
            )

        self.store.txn(op)
        return self.get(user_id)  # type: ignore[return-value]

    def reactivate(self, user_id: str) -> dict[str, Any]:
        if not self.get(user_id):
            raise UserError("user not found", 404)
        self.store.write(
            "UPDATE os_users SET is_active = 1 WHERE id = ?", (user_id,)
        )
        return self.get(user_id)  # type: ignore[return-value]

    def set_admin(self, user_id: str, is_admin: bool) -> dict[str, Any]:
        def op(conn) -> None:
            user = conn.execute(
                "SELECT is_admin, is_active FROM os_users WHERE id = ?",
                (user_id,),
            ).fetchone()
            if not user:
                raise UserError("user not found", 404)
            if not is_admin and user["is_admin"] and user["is_active"]:
                n = conn.execute(
                    "SELECT COUNT(*) AS n FROM os_users"
                    " WHERE is_admin = 1 AND is_active = 1"
                ).fetchone()["n"]
                if n <= 1:
                    raise UserError("cannot demote the last admin", 409)
            conn.execute(
                "UPDATE os_users SET is_admin = ? WHERE id = ?",
                (int(is_admin), user_id),
            )

        self.store.txn(op)
        return self.get(user_id)  # type: ignore[return-value]

    # -- OS account binding ----------------------------------------------------

    def bind_os_account(self, user_id: str, os_username: str) -> dict[str, Any]:
        """Resolve a Linux account via pwd and record uid/gid/home on the
        app user. The kernel enforces from here on — we just record who
        the process will run as."""
        if pwd is None:
            raise UserError("OS account binding is not available on Windows", 501)
        try:
            pw = pwd.getpwnam(os_username)
        except KeyError:
            raise UserError(f"no such OS account: {os_username}", 404)
        if pw.pw_uid == 0:
            raise UserError("cannot bind the root OS account", 400)

        def op(conn) -> None:
            if not conn.execute(
                "SELECT 1 FROM os_users WHERE id = ?", (user_id,)
            ).fetchone():
                raise UserError("user not found", 404)
            clash = conn.execute(
                "SELECT id FROM os_users WHERE os_username = ? AND id != ?",
                (os_username, user_id),
            ).fetchone()
            if clash:
                raise UserError("OS account already bound to another user", 409)
            conn.execute(
                """UPDATE os_users SET os_username = ?, os_uid = ?, os_gid = ?,
                   home_dir = ? WHERE id = ?""",
                (os_username, pw.pw_uid, pw.pw_gid, pw.pw_dir, user_id),
            )

        try:
            self.store.txn(op)
        except sqlite3.IntegrityError:
            # os_username is UNIQUE — a loser of the bind race gets a
            # clean conflict instead of an unhandled 500
            raise UserError("OS account already bound to another user", 409)
        return self.get(user_id)  # type: ignore[return-value]

    def unbind_os_account(self, user_id: str) -> dict[str, Any]:
        if not self.get(user_id):
            raise UserError("user not found", 404)
        self.store.write(
            """UPDATE os_users SET os_username = NULL, os_uid = NULL,
               os_gid = NULL, home_dir = NULL, worker_socket = NULL,
               worker_pid = NULL WHERE id = ?""",
            (user_id,),
        )
        return self.get(user_id)  # type: ignore[return-value]

    # -- invites (problems/multi_user/TEAM_INVITES.md) --------------------------
    # Email-keyed pre-authorization: no token links — the provider-verified
    # email at first sign-in IS the proof. Lifecycle exactly once:
    # pending → consumed | revoked | expired.

    _EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

    @staticmethod
    def _norm_email(email: str) -> str:
        return (email or "").strip().lower()

    def create_invite(
        self,
        email: str,
        invited_by: str,
        *,
        is_admin: bool = False,
        org_id: str | None = None,
        role: str | None = None,
        team_ids: list[str] | None = None,
        note: str = "",
        days: int = 30,
    ) -> dict[str, Any]:
        import json as _json

        email = self._norm_email(email)
        if not self._EMAIL_RE.match(email):
            raise UserError("valid email required")
        if role is not None and role not in ("owner", "admin", "member"):
            raise UserError("role must be owner, admin or member")
        invite_id = new_id()
        try:
            self.store.write(
                """INSERT INTO invites
                   (id, email, role_preset, is_admin, org_id, team_ids,
                    note, invited_by, expires_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?,
                           datetime('now', ?))""",
                (
                    invite_id, email, role, int(is_admin), org_id,
                    _json.dumps(team_ids or []), note, invited_by,
                    f"+{days} days",
                ),
            )
        except sqlite3.IntegrityError:
            raise UserError(
                "a pending invite already exists for this email", 409)
        return self.get_invite(invite_id)  # type: ignore[return-value]

    def get_invite(self, invite_id: str) -> dict[str, Any] | None:
        row = self.store.read_one(
            "SELECT * FROM invites WHERE id = ?", (invite_id,))
        return dict(row) if row else None

    def list_invites(self) -> list[dict[str, Any]]:
        rows = [
            dict(r)
            for r in self.store.read(
                "SELECT * FROM invites ORDER BY created_at DESC")
        ]
        for r in rows:
            if r["consumed_at"]:
                r["state"] = "consumed"
            elif r["revoked_at"]:
                r["state"] = "revoked"
            else:
                live = self.store.read_one(
                    "SELECT datetime('now') < ? AS live", (r["expires_at"],))
                r["state"] = "pending" if live["live"] else "expired"
        return rows

    def revoke_invite(self, invite_id: str) -> dict[str, Any]:
        if not self.get_invite(invite_id):
            raise UserError("invite not found", 404)
        self.store.write(
            """UPDATE invites SET revoked_at = datetime('now')
               WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL""",
            (invite_id,),
        )
        return self.get_invite(invite_id)  # type: ignore[return-value]

    def claim_invites(
        self,
        user_id: str,
        email: str,
        *,
        provider: str | None,
        email_verified: bool | None,
    ) -> dict[str, Any] | None:
        """Consume a pending invite matching the sign-in's VERIFIED email.
        Returns the claimed invite (for audit) or None. Grant-only:
        never demotes an existing role — a higher existing org role wins,
        is_admin can only be set, never unset.

        Verified-email rule (the hijacking defense): the email must be
        verified by the provider. Firebase's email_verified covers Google
        and verified-password accounts; google.com sign_in_provider is
        verified by construction. GitHub tokens frequently carry
        email_verified:false — those never auto-claim."""
        email = self._norm_email(email)
        if not email:
            return None
        trusted = bool(email_verified) or provider == "google.com"
        if not trusted:
            return None
        inv = self.store.read_one(
            """SELECT * FROM invites
               WHERE email = ? AND consumed_at IS NULL AND revoked_at IS NULL
                 AND datetime('now') < expires_at""",
            (email,),
        )
        if inv is None:
            return None

        import json as _json

        def op(conn) -> bool:
            # conditional consume inside the same txn as the grants —
            # a lost race rolls the memberships back too, so the invite
            # is consumed exactly once with no double-grant
            cur = conn.execute(
                """UPDATE invites SET consumed_at = datetime('now'),
                       consumed_by = ?
                   WHERE id = ? AND consumed_at IS NULL
                     AND revoked_at IS NULL""",
                (user_id, inv["id"]),
            )
            if cur.rowcount != 1:
                return False
            if inv["is_admin"]:
                conn.execute(
                    "UPDATE os_users SET is_admin = 1 WHERE id = ?",
                    (user_id,),
                )
            if inv["org_id"] and inv["role_preset"]:
                existing = conn.execute(
                    """SELECT role FROM org_memberships
                       WHERE org_id = ? AND user_id = ?""",
                    (inv["org_id"], user_id),
                ).fetchone()
                if existing is None:
                    conn.execute(
                        """INSERT INTO org_memberships (org_id, user_id, role)
                           VALUES (?, ?, ?)""",
                        (inv["org_id"], user_id, inv["role_preset"]),
                    )
                # existing member: never downgrade — keep the higher role
            for team_id in _json.loads(inv["team_ids"] or "[]"):
                conn.execute(
                    """INSERT OR IGNORE INTO team_memberships (team_id, user_id)
                       VALUES (?, ?)""",
                    (team_id, user_id),
                )
            return True

        try:
            claimed = self.store.txn(op)
        except sqlite3.Error:
            return None
        return dict(inv) if claimed else None

    @staticmethod
    def current_os_identity() -> dict[str, Any]:
        """Who this worker is running as — recorded on every audit row."""
        getuid = getattr(os, "getuid", None)
        if getuid is None or pwd is None:
            return {
                "os_uid": None,
                "os_username": os.environ.get("USERNAME") or os.environ.get("USER"),
            }
        uid = getuid()
        try:
            return {"os_uid": uid, "os_username": pwd.getpwuid(uid).pw_name}
        except KeyError:
            return {"os_uid": uid, "os_username": None}
