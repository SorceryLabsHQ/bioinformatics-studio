# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Secret service — encrypted at rest, grant-scoped use, audited fetches.

Three verbs, three gates (POLICY_ENGINE §5):
  secret:add   — who may store a secret at a scope
  secret:use   — who may inject it into a run/request (the grant)
  secret:view  — nobody, ever. APIs return key_ref + metadata only;
                 decrypt() exists solely for runtime injection paths.

Storage: Fernet (AES-128-CBC + HMAC) ciphertext in hub.db, keyed by a
master key at data_dir/hub.key (mode 0600, auto-generated). Plaintext
never touches the DB — invariant 9.

Use check composes grants AND policy: a secret_grants row gives,
policy can still take away (deny-wins).
"""

import os
import sqlite3
import stat
from pathlib import Path
from typing import Any

from cryptography.fernet import Fernet, InvalidToken

from .store import HubStore


class SecretError(Exception):
    def __init__(self, detail: str, status_code: int = 400) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code


def _public(row: Any) -> dict[str, Any]:
    d = dict(row)
    d.pop("ciphertext", None)
    return d


class SecretService:
    def __init__(self, store: HubStore, data_dir: Path) -> None:
        self.store = store
        self.key_path = data_dir / "hub.key"
        self._fernet = Fernet(self._load_or_create_key())

    def _load_or_create_key(self) -> bytes:
        if self.key_path.exists():
            return self.key_path.read_bytes().strip()
        key = Fernet.generate_key()
        self.key_path.write_bytes(key)
        os.chmod(self.key_path, stat.S_IRUSR | stat.S_IWUSR)
        return key

    # -- storage -----------------------------------------------------------------

    def put(
        self,
        key_ref: str,
        value: str,
        *,
        scope: str,
        scope_id: str | None,
        created_by: str,
    ) -> dict[str, Any]:
        if scope not in ("deployment", "org", "team", "user"):
            raise SecretError(f"invalid scope: {scope}")
        self.store.write(
            """INSERT INTO secrets (key_ref, scope, scope_id, ciphertext, created_by)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (key_ref) DO UPDATE SET
                   ciphertext = excluded.ciphertext,
                   scope = excluded.scope,
                   scope_id = excluded.scope_id,
                   updated_at = datetime('now')""",
            (
                key_ref,
                scope,
                scope_id,
                self._fernet.encrypt(value.encode()).decode(),
                created_by,
            ),
        )
        return self.get_meta(key_ref)  # type: ignore[return-value]

    def get_meta(self, key_ref: str) -> dict[str, Any] | None:
        row = self.store.read_one("SELECT * FROM secrets WHERE key_ref = ?", (key_ref,))
        return _public(row) if row else None

    def list_all(self, scope: str | None = None) -> list[dict[str, Any]]:
        if scope:
            rows = self.store.read(
                "SELECT * FROM secrets WHERE scope = ? ORDER BY key_ref", (scope,)
            )
        else:
            rows = self.store.read("SELECT * FROM secrets ORDER BY key_ref")
        return [_public(r) for r in rows]

    def delete(self, key_ref: str) -> None:
        def del_(conn):
            cur = conn.execute(
                "DELETE FROM secrets WHERE key_ref = ?", (key_ref,)
            )
            if cur.rowcount == 0:
                raise SecretError("secret not found", 404)

        self.store.txn(del_)

    # -- grants --------------------------------------------------------------------

    _SUBJECT_TABLE = {"user": "os_users", "team": "teams", "org": "orgs"}

    def grant(self, key_ref: str, subject: str, granted_by: str) -> None:
        if not self.get_meta(key_ref):
            raise SecretError("secret not found", 404)
        kind, _, sid = subject.partition(":")
        table = self._SUBJECT_TABLE.get(kind)
        if not table or not sid:
            raise SecretError("subject must be user:|team:|org:<id>")
        if not self.store.read_one(f"SELECT id FROM {table} WHERE id = ?", (sid,)):
            raise SecretError(f"{kind} not found: {sid}", 404)
        try:
            self.store.write(
                "INSERT INTO secret_grants (key_ref, subject, granted_by) VALUES (?, ?, ?)",
                (key_ref, subject, granted_by),
            )
        except sqlite3.IntegrityError:
            raise SecretError("grant already exists", 409)

    def revoke(self, key_ref: str, subject: str) -> None:
        def del_(conn):
            cur = conn.execute(
                "DELETE FROM secret_grants WHERE key_ref = ? AND subject = ?",
                (key_ref, subject),
            )
            if cur.rowcount == 0:
                raise SecretError("grant not found", 404)

        self.store.txn(del_)

    def grants_for(self, key_ref: str) -> list[dict[str, Any]]:
        return [
            dict(r)
            for r in self.store.read(
                "SELECT * FROM secret_grants WHERE key_ref = ? ORDER BY created_at",
                (key_ref,),
            )
        ]

    def usable_by(self, user_id: str, subjects: set[str]) -> list[dict[str, Any]]:
        """Secrets this user can actually use: a grant intersects their
        subject set (user/teams/orgs). Policy is checked at use-time in
        the route, not here — this is the read-side projection."""
        marks = ",".join("?" * len(subjects))
        rows = self.store.read(
            f"""SELECT s.* FROM secrets s
                JOIN secret_grants g ON g.key_ref = s.key_ref
                WHERE g.subject IN ({marks})
                GROUP BY s.key_ref ORDER BY s.key_ref""",
            tuple(subjects),
        )
        return [_public(r) for r in rows]

    # -- the one decrypt path --------------------------------------------------------

    def resolve(self, key_ref: str) -> str:
        """Runtime injection only — callers pass policy+grant checks first.
        Value exists in memory for the duration of the call only."""
        row = self.store.read_one(
            "SELECT ciphertext FROM secrets WHERE key_ref = ?", (key_ref,)
        )
        if not row:
            raise SecretError("secret not found", 404)
        try:
            return self._fernet.decrypt(row["ciphertext"].encode()).decode()
        except InvalidToken:
            raise SecretError("secret undecryptable (wrong master key?)", 500)
