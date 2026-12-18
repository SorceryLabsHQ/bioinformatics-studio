# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""studio_control — IDE chrome commands.

The chrome lives in the frontend; the backend's job is the *bridge*:
suspend the tool call as a Pending, publish a `studio_command` event
on the bus with a request id, and the attached UI executes it through
the studio registry then POSTs the StudioResult back to
/api/agent/studio-result/{id}. The loop awaits the reply with a
timeout — the agent sees the real chrome state (or an honest
"no surface answered"), never a fabricated one.

`call` is the domain escape hatch: surfaces like the NGL viewer expose
their own op vocabulary (snapshot/rotate/contacts/…) as
payload={op, ...args}, dispatched to the surface's `call` handler.
"""

from __future__ import annotations

import uuid
from typing import Any

from .base import Pending, ToolContext, err, register

ACTIONS = {
    "list", "find", "state",
    "open", "focus", "toggle", "resize", "select",
    "move", "split", "close",
    "reveal", "highlight", "clear_marks",
    "stage",
    "call",
}

# `call` ops that only observe — they class as read for the permission
# gate and skip the adept-mode ask. Everything else under `call`
# (set_repr, export, site, camera moves, …) stays mutate.
CALL_READ_OPS = frozenset({
    "snapshot", "describe", "interactions", "network", "contacts",
    "select", "count_atoms",
})

# `call` ops whose reply needs a vision-capable model — the frontend
# renders pixels the model must be able to consume.
CALL_VISION_OPS = frozenset({"snapshot"})


class StudioCommands:
    """In-flight studio commands — the loop awaits rid → Future; the
    studio-result endpoint resolves it. Keyed by request id, scoped by
    owner like ASKS so one user's UI can't answer another's."""

    def __init__(self) -> None:
        self._pending: dict[str, Pending] = {}

    def open(self, p: Pending) -> None:
        self._pending[p.request_id] = p

    def drop(self, request_id: str) -> None:
        self._pending.pop(request_id, None)

    def resolve(self, request_id: str, result: Any,
                owner: str | None = None) -> bool:
        p = self._pending.get(request_id)
        if p is None or (owner is not None and p.owner != owner):
            return False
        if p.future is None or p.future.done():
            return False
        self._pending.pop(request_id, None)
        p.future.set_result(result)
        return True

    def pending(self, owner: str | None = None) -> list[dict[str, Any]]:
        return [
            {"id": p.request_id, **p.display}
            for p in self._pending.values()
            if p.future is not None and not p.future.done()
            and (owner is None or p.owner == owner)
        ]


STUDIO = StudioCommands()


def studio_control(ctx: ToolContext, args: dict[str, Any]) -> Any:
    action = str(args.get("action") or "")
    if action not in ACTIONS:
        return err("unknown_action",
                   f"studio_control action '{action}' — {sorted(ACTIONS)}")

    # vision-gated ops fail before the UI round-trip — no point having
    # the frontend render pixels a text-only model can't consume
    payload = args.get("payload")
    if action == "call" and isinstance(payload, dict) \
            and str(payload.get("op") or "") in CALL_VISION_OPS \
            and not getattr(ctx, "supports_vision", False):
        return err(
            "no_vision",
            f"call op '{payload.get('op')}' produces an image the active "
            "model can't see — this model is text-only. Use state, "
            "describe, interactions, or contacts to inspect the viewer "
            "as text instead.")

    # small models keep stuffing the target inside payload — lift it
    # out rather than bouncing on 'call needs a target'
    target = args.get("target")
    payload = dict(args.get("payload") or {})
    if target is None and isinstance(payload, dict):
        for key in ("target", "id", "surface", "node"):
            v = payload.get(key)
            if isinstance(v, str) and v.strip():
                target = v
                payload.pop(key)
                break

    # suspend the call — the UI's reply (or the loop's timeout) resolves
    # this future; the display payload IS the studio_command event body
    return Pending(
        kind="studio",
        request_id=f"sc-{uuid.uuid4().hex[:12]}",
        future=None,
        display={
            "session_id": ctx.session_id,
            "action": action,
            "target": target,
            "payload": payload,
        },
        owner=ctx.user_id,
    )


def resolve_studio(request_id: str, result: Any,
                   owner: str | None = None) -> bool:
    """Route entrypoint — POST /api/agent/studio-result/{id}."""
    return STUDIO.resolve(request_id, result, owner=owner)


register("studio_control", studio_control, {
    "list": "read", "find": "read", "state": "read",
    "open": "mutate", "focus": "read", "select": "read",
    "reveal": "read", "highlight": "read", "clear_marks": "read",
    "toggle": "mutate", "resize": "mutate", "move": "mutate",
    "split": "mutate", "close": "mutate", "stage": "mutate",
    # domain ops can write (set_repr, export) — class them mutate so
    # adept still asks; the always-grant covers the whole surface
    "call": "mutate",
    "*": "mutate",
})
