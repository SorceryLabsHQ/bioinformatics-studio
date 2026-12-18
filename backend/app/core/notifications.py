# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Notification fan-in — the one helper producers call.

Commit-before-broadcast, same contract as everywhere else: the row
lands in the user's Store first, then `notification.upsert` rides the
bus so every live window merges it in place. `nid` is the update key —
a producer that wants "the run's notification" (not a stack of them)
picks a stable id like "run:<run_id>" and pushes updates to it.

Duck-typed on purpose: a store without notification methods (a test
double) just skips persistence; the bus event still fires.
"""

from __future__ import annotations

from typing import Any

UP = "notification.upsert"
DOWN = "notification.deleted"
RESET = "notifications.reset"


def push(
    store,
    bus,
    owner: str | None,
    *,
    kind: str,
    title: str,
    body: str | None = None,
    status: str = "info",
    progress: float | None = None,
    data: dict[str, Any] | None = None,
    nid: str | None = None,
) -> dict[str, Any] | None:
    add = getattr(store, "add_notification", None)
    row = add(kind, title, nid=nid, body=body, status=status,
              progress=progress, data=data) if add else None
    if bus is not None and row is not None:
        bus.publish(UP, row, owner=owner)
    return row


def update(store, bus, owner: str | None, nid: str, **fields: Any):
    upd = getattr(store, "update_notification", None)
    if upd is None:
        return None
    row = upd(nid, **fields)
    if bus is not None and row is not None:
        bus.publish(UP, row, owner=owner)
    return row


def drop(store, bus, owner: str | None, nid: str) -> bool:
    delete = getattr(store, "delete_notification", None)
    ok = bool(delete(nid)) if delete else False
    if ok and bus is not None:
        bus.publish(DOWN, {"id": nid}, owner=owner)
    return ok


def reset(store, bus, owner: str | None) -> int:
    clear = getattr(store, "clear_notifications", None)
    n = int(clear()) if clear else 0
    if bus is not None:
        bus.publish(RESET, {}, owner=owner)
    return n
