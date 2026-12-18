# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Audit log — append-only, hash-chained (schema/hub.md audit_events).

event_hash = sha256(prev_hash + canonical_json(row-fields)). Any edited
or deleted row breaks every subsequent hash — verify() walks the chain
and reports the first bad seq. Application code gets emit/query/verify;
there is deliberately no update or delete path.

Emit must never slow or break a request path (POLICY_ENGINE): emit()
swallows nothing silently for tests — it returns the event or None and
logs the failure.
"""

import hashlib
import json
import logging
from typing import Any, Iterable

from ..hub.store import HubStore

log = logging.getLogger(__name__)

GENESIS = "0" * 64



def _canonical(event: dict[str, Any]) -> str:
    return json.dumps(event, sort_keys=True, separators=(",", ":"), default=str)


class AuditLog:
    def __init__(self, store: HubStore) -> None:
        self.store = store

    def emit(
        self,
        *,
        actor_user_id: str,
        category: str,
        action: str,
        resource: str | None = None,
        detail: dict[str, Any] | None = None,
        result: str = "ok",
        os_uid: int | None = None,
        os_username: str | None = None,
        session_id: str | None = None,
        source_ip: str | None = None,
        user_agent: str | None = None,
    ) -> dict[str, Any] | None:
        """Append one event. Returns the row, or None if the write failed
        (audit must never take down a request — but failures are logged)."""
        if user_agent:
            detail = {**(detail or {}), "user_agent": user_agent}
        def insert(conn):
            tail = conn.execute(
                "SELECT seq, event_hash FROM audit_events ORDER BY seq DESC LIMIT 1"
            ).fetchone()
            prev_hash = tail["event_hash"] if tail else GENESIS
            seq = (tail["seq"] + 1) if tail else 1
            body = {
                "seq": seq,
                "actor_user_id": actor_user_id,
                "os_uid": os_uid,
                "os_username": os_username,
                "session_id": session_id,
                "source_ip": source_ip,
                "category": category,
                "action": action,
                "resource": resource,
                "detail": detail,
                "result": result,
            }
            event_hash = hashlib.sha256(
                (prev_hash + _canonical(body)).encode()
            ).hexdigest()
            conn.execute(
                """INSERT INTO audit_events
                   (seq, actor_user_id, os_uid, os_username, session_id,
                    source_ip, category, action, resource, detail,
                    result, prev_hash, event_hash)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    seq,
                    actor_user_id,
                    os_uid,
                    os_username,
                    session_id,
                    source_ip,
                    category,
                    action,
                    resource,
                    _canonical(detail) if detail is not None else None,
                    result,
                    prev_hash,
                    event_hash,
                ),
            )
            return {**body, "event_hash": event_hash}

        try:
            return self.store.txn(insert)
        except Exception:
            log.exception("audit emit failed: %s:%s", category, action)
            return None

    def query(
        self,
        *,
        actor_user_id: str | None = None,
        category: str | None = None,
        result: str | None = None,
        limit: int = 200,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        sql = "SELECT * FROM audit_events WHERE 1=1"
        params: list[Any] = []
        if actor_user_id:
            sql += " AND actor_user_id = ?"
            params.append(actor_user_id)
        if category:
            sql += " AND category = ?"
            params.append(category)
        if result:
            sql += " AND result = ?"
            params.append(result)
        sql += " ORDER BY seq DESC LIMIT ? OFFSET ?"
        params += [min(limit, 1000), offset]
        return [self._decode(dict(r)) for r in self.store.read(sql, tuple(params))]

    def verify(self) -> dict[str, Any]:
        """Recompute the whole chain. Returns the first broken seq, or ok."""
        rows = self.store.read("SELECT * FROM audit_events ORDER BY seq")
        prev = GENESIS
        for r in rows:
            body = {
                "seq": r["seq"],
                "actor_user_id": r["actor_user_id"],
                "os_uid": r["os_uid"],
                "os_username": r["os_username"],
                "session_id": r["session_id"],
                "source_ip": r["source_ip"],
                "category": r["category"],
                "action": r["action"],
                "resource": r["resource"],
                "detail": json.loads(r["detail"]) if r["detail"] else None,
                "result": r["result"],
            }
            expected = hashlib.sha256(
                (prev + _canonical(body)).encode()
            ).hexdigest()
            if r["prev_hash"] != prev or r["event_hash"] != expected:
                return {"ok": False, "broken_at": r["seq"], "count": len(rows)}
            prev = r["event_hash"]
        return {"ok": True, "count": len(rows)}

    @staticmethod
    def _decode(row: dict[str, Any]) -> dict[str, Any]:
        if row.get("detail"):
            try:
                row["detail"] = json.loads(row["detail"])
            except (json.JSONDecodeError, TypeError):
                pass
        return row
