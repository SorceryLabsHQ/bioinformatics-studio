# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Org/team service — the policy engine's domain layer.

subjects_for(user_id) expands a user into every subject a rule can
match: their own `user:<id>`, every `team:<id>` they belong to, every
`org:<id>` they belong to, and `*`. Policy and secret grants both
consume this — one expansion path, no divergent RBAC logic.

Roles: owner > admin > member. Last-owner guard prevents self-lockout
(ORG_ADMIN §constraints).
"""

import sqlite3
from typing import Any

from ..core.security import new_id
from .store import HubStore

ROLES = ("owner", "admin", "member")


class OrgError(Exception):
    def __init__(self, detail: str, status_code: int = 400) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code


def _role_rank(role: str) -> int:
    return {"member": 0, "admin": 1, "owner": 2}.get(role, -1)


class OrgService:
    def __init__(self, store: HubStore) -> None:
        self.store = store

    # -- subject expansion (policy + secrets consume this) ----------------------

    def subjects_for(self, user_id: str) -> set[str]:
        subs = {f"user:{user_id}", "*"}
        for r in self.store.read(
            "SELECT team_id FROM team_memberships WHERE user_id = ?", (user_id,)
        ):
            subs.add(f"team:{r['team_id']}")
        for r in self.store.read(
            "SELECT org_id FROM org_memberships WHERE user_id = ?", (user_id,)
        ):
            subs.add(f"org:{r['org_id']}")
        return subs

    def role_in(self, org_id: str, user_id: str) -> str | None:
        row = self.store.read_one(
            "SELECT role FROM org_memberships WHERE org_id = ? AND user_id = ?",
            (org_id, user_id),
        )
        return row["role"] if row else None

    def require_org_role(
        self, org_id: str, user_id: str, minimum: str, *, is_admin: bool
    ) -> None:
        """Org-scoped authorization: deployment admins pass; otherwise the
        caller needs >= `minimum` role in THIS org."""
        if is_admin:
            return
        role = self.role_in(org_id, user_id)
        if role is None or _role_rank(role) < _role_rank(minimum):
            raise OrgError(f"requires org role >= {minimum}", 403)

    # -- orgs ------------------------------------------------------------------

    def create_org(self, name: str, owner_id: str) -> dict[str, Any]:
        if not name.strip():
            raise OrgError("name required")
        org_id = new_id()
        try:
            self.store.write("INSERT INTO orgs (id, name) VALUES (?, ?)", (org_id, name))
        except sqlite3.IntegrityError:
            raise OrgError("org name already exists", 409)
        self.store.write(
            "INSERT INTO org_memberships (org_id, user_id, role) VALUES (?, ?, 'owner')",
            (org_id, owner_id),
        )
        return self.get_org(org_id)  # type: ignore[return-value]

    def get_org(self, org_id: str) -> dict[str, Any] | None:
        row = self.store.read_one("SELECT * FROM orgs WHERE id = ?", (org_id,))
        return dict(row) if row else None

    def list_orgs(self) -> list[dict[str, Any]]:
        return [dict(r) for r in self.store.read("SELECT * FROM orgs ORDER BY name")]

    def orgs_for_user(self, user_id: str) -> list[dict[str, Any]]:
        return [
            dict(r)
            for r in self.store.read(
                """SELECT o.*, m.role FROM orgs o
                   JOIN org_memberships m ON m.org_id = o.id
                   WHERE m.user_id = ? ORDER BY o.name""",
                (user_id,),
            )
        ]

    # -- org membership ---------------------------------------------------------

    def list_members(self, org_id: str) -> list[dict[str, Any]]:
        return [
            dict(r)
            for r in self.store.read(
                """SELECT m.org_id, m.user_id, m.role, m.created_at,
                          u.app_username, u.is_active
                   FROM org_memberships m
                   JOIN os_users u ON u.id = m.user_id
                   WHERE m.org_id = ? ORDER BY m.created_at""",
                (org_id,),
            )
        ]

    def add_member(self, org_id: str, user_id: str, role: str = "member") -> None:
        if role not in ROLES:
            raise OrgError(f"invalid role: {role}")
        if not self.get_org(org_id):
            raise OrgError("org not found", 404)
        if self.role_in(org_id, user_id):
            raise OrgError("already a member", 409)
        self.store.write(
            "INSERT INTO org_memberships (org_id, user_id, role) VALUES (?, ?, ?)",
            (org_id, user_id, role),
        )

    def set_member_role(
        self, org_id: str, user_id: str, role: str, *, allow_last_owner: bool = False
    ) -> None:
        if role not in ROLES:
            raise OrgError(f"invalid role: {role}")
        current = self.role_in(org_id, user_id)
        if current is None:
            raise OrgError("not a member", 404)
        if (
            current == "owner"
            and role != "owner"
            and self._owner_count(org_id) <= 1
            and not allow_last_owner
        ):
            raise OrgError(
                "cannot demote the last owner — promote another member "
                "to owner first (orgs may have several owners)", 409
            )
        self.store.write(
            "UPDATE org_memberships SET role = ? WHERE org_id = ? AND user_id = ?",
            (role, org_id, user_id),
        )

    def remove_member(
        self, org_id: str, user_id: str, *, allow_last_owner: bool = False
    ) -> None:
        if self.role_in(org_id, user_id) is None:
            raise OrgError("not a member", 404)
        if (
            self.role_in(org_id, user_id) == "owner"
            and self._owner_count(org_id) <= 1
            and not allow_last_owner
        ):
            raise OrgError(
                "cannot remove the last owner — promote another member "
                "to owner first (orgs may have several owners)", 409
            )
        self.store.write(
            "DELETE FROM org_memberships WHERE org_id = ? AND user_id = ?",
            (org_id, user_id),
        )

    def _owner_count(self, org_id: str) -> int:
        # count ACTIVE owners only — an org whose remaining "owner" is a
        # deactivated account is effectively ownerless; the guard must
        # not let removals strand it that way (nor block on a dead owner)
        return self.store.read_one(
            """SELECT COUNT(*) AS n FROM org_memberships m
               JOIN os_users u ON u.id = m.user_id
               WHERE m.org_id = ? AND m.role = 'owner' AND u.is_active = 1""",
            (org_id,),
        )["n"]

    # -- teams ------------------------------------------------------------------

    def create_team(self, org_id: str, name: str) -> dict[str, Any]:
        if not self.get_org(org_id):
            raise OrgError("org not found", 404)
        if not name.strip():
            raise OrgError("name required")
        team_id = new_id()
        try:
            self.store.write(
                "INSERT INTO teams (id, org_id, name) VALUES (?, ?, ?)",
                (team_id, org_id, name),
            )
        except sqlite3.IntegrityError:
            raise OrgError("team name already exists in org", 409)
        return self.get_team(team_id)  # type: ignore[return-value]

    def get_team(self, team_id: str) -> dict[str, Any] | None:
        row = self.store.read_one("SELECT * FROM teams WHERE id = ?", (team_id,))
        return dict(row) if row else None

    def list_teams(self, org_id: str) -> list[dict[str, Any]]:
        return [
            dict(r)
            for r in self.store.read(
                "SELECT * FROM teams WHERE org_id = ? ORDER BY name", (org_id,)
            )
        ]

    def list_team_members(self, team_id: str) -> list[dict[str, Any]]:
        return [
            dict(r)
            for r in self.store.read(
                """SELECT t.team_id, t.user_id, t.created_at, u.app_username
                   FROM team_memberships t
                   JOIN os_users u ON u.id = t.user_id
                   WHERE t.team_id = ? ORDER BY t.created_at""",
                (team_id,),
            )
        ]

    def add_team_member(self, team_id: str, user_id: str) -> None:
        team = self.get_team(team_id)
        if not team:
            raise OrgError("team not found", 404)
        if self.role_in(team["org_id"], user_id) is None:
            raise OrgError("user is not a member of the org", 409)
        try:
            self.store.write(
                "INSERT INTO team_memberships (team_id, user_id) VALUES (?, ?)",
                (team_id, user_id),
            )
        except sqlite3.IntegrityError:
            raise OrgError("already in team", 409)

    def remove_team_member(self, team_id: str, user_id: str) -> None:
        def del_(conn):
            cur = conn.execute(
                "DELETE FROM team_memberships WHERE team_id = ? AND user_id = ?",
                (team_id, user_id),
            )
            if cur.rowcount == 0:
                raise OrgError("not in team", 404)

        self.store.txn(del_)

    def delete_org(self, org_id: str) -> None:
        """Memberships, teams (and their memberships), and org-layer policy
        rules all cascade. Owner-only at the route layer."""
        def del_(conn):
            cur = conn.execute("DELETE FROM orgs WHERE id = ?", (org_id,))
            if cur.rowcount == 0:
                raise OrgError("org not found", 404)

        self.store.txn(del_)

    def delete_team(self, team_id: str) -> None:
        def del_(conn):
            cur = conn.execute(
                "DELETE FROM teams WHERE id = ?", (team_id,)
            )
            if cur.rowcount == 0:
                raise OrgError("team not found", 404)

        self.store.txn(del_)
