# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Collab channel — lightweight op broadcast for live editors.

The /ws stream is server→client only today (client→server dispatch is
a TODO in main.py). Live multi-user editing needs clients to publish
small ops that fan out to every other open window; REST POST →
bus.publish("slides.op") gives exactly that without a protocol.

Payload is validated for shape only — the channel is a dumb pipe; the
client's deck model owns semantics. Broadcast is unowned (all users see
all ops; the client filters by workspace path + sender id).
"""

from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from ..deps import require_auth

router = APIRouter(prefix="/api/collab", tags=["collab"])

MAX_OP_BYTES = 8 * 1024 * 1024  # decks carry image data-URIs; stays under the 32MB file-write cap


class Op(BaseModel):
    channel: str = Field(pattern="^[a-z][a-z0-9_.:-]{1,60}$")
    data: dict[str, Any]


@router.post("/publish")
async def publish(request: Request, op: Op) -> dict[str, bool]:
    user = require_auth(request)
    body = await request.body()
    if len(body) > MAX_OP_BYTES:
        raise HTTPException(413, "op too large")
    # server-set sender LAST — a client-controlled "from" key in
    # op.data must never override it (sender spoofing)
    request.app.state.bus.publish(
        f"collab.{op.channel}", {**op.data, "from": user.id}
    )
    return {"ok": True}
