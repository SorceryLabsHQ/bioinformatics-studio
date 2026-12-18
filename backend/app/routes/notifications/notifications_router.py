# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Notification routes — the persisted feed the panel reads.

Sync `def` endpoints on the threadpool; the per-user Store serializes
writes. Every mutation publishes its own owner-scoped event so the
user's other windows merge it without a refetch.
"""

from fastapi import APIRouter, HTTPException, Request

from ...core import notifications as ntf
from ...deps import require_auth

router = APIRouter(prefix="/api/notifications", tags=["notifications"])


def _ctx(request: Request):
    user = require_auth(request)
    return (user, request.app.state.user_ctx.store_for(user.id),
            request.app.state.bus)


@router.get("")
def list_notifications(request: Request, limit: int = 200) -> dict:
    _, store, _ = _ctx(request)
    return {"items": store.list_notifications(limit),
            "unread": store.unread_count()}


@router.post("/{nid}/read")
def mark_read(request: Request, nid: str) -> dict:
    user, store, bus = _ctx(request)
    if store.get_notification(nid) is None:
        raise HTTPException(404, "notification not found")
    store.mark_notification_read(nid)
    row = store.get_notification(nid)
    bus.publish(ntf.UP, row, owner=user.id)
    return {"notification": row}


@router.post("/read-all")
def mark_all_read(request: Request) -> dict:
    user, store, bus = _ctx(request)
    n = store.mark_all_notifications_read()
    bus.publish(ntf.RESET, {}, owner=user.id)
    return {"marked": n}


@router.delete("/{nid}")
def delete_notification(request: Request, nid: str) -> dict:
    user, _, _ = _ctx(request)
    if not ntf.drop(request.app.state.user_ctx.store_for(user.id),
                  bus=request.app.state.bus, owner=user.id, nid=nid):
        raise HTTPException(404, "notification not found")
    return {"deleted": nid}


@router.post("/clear")
def clear(request: Request) -> dict:
    user, store, bus = _ctx(request)
    n = ntf.reset(store, bus, user.id)
    return {"cleared": n}
