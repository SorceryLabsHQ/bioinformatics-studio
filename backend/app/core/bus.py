# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Event bus — the broadcast half of commit-before-broadcast.

Routes write to the Store first, then publish(). Subscribers (the /ws
connection per window) receive a copy of every event; reconnects replay
from the store, never from this buffer — the bus is not a log.

publish() is safe to call from sync endpoints running in the FastAPI
threadpool: it hops to the uvicorn loop via call_soon_threadsafe.

Owner scoping: publish(..., owner=user_id) tags an event as belonging to
one user; the /ws pump drops owner-tagged events destined for someone
else. Events without an owner are broadcast (files.watch_started during
lifespan, etc. — keep those non-sensitive).
"""

import asyncio
import logging
from typing import Any

log = logging.getLogger(__name__)

# a subscriber this far behind is wedged — drop its oldest events rather
# than grow memory unboundedly (the client reconciles on ws.open anyway)
SUB_QUEUE_MAX = 1024


class EventBus:
    def __init__(self) -> None:
        self._subs: set[asyncio.Queue[dict[str, Any]]] = set()
        self._loop: asyncio.AbstractEventLoop | None = None

    def bind(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    @property
    def loop(self) -> asyncio.AbstractEventLoop | None:
        """The loop bound at startup. Threadpool callers (agent tool
        dispatch) hop coroutines back onto it with
        `run_coroutine_threadsafe` instead of spinning a second loop."""
        return self._loop

    def subscribe(self, maxsize: int = SUB_QUEUE_MAX
                  ) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=maxsize)
        self._subs.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        self._subs.discard(q)

    def has_subscribers(self) -> bool:
        """Tickers (stats broadcast etc.) gate on this — no sense sampling
        host metrics when no client is connected."""
        return bool(self._subs)

    def publish(self, type_: str, data: Any, owner: str | None = None) -> None:
        if self._loop is None:
            return
        event = {"type": type_, "data": data, "owner": owner}
        self._loop.call_soon_threadsafe(self._fanout, event)

    def _fanout(self, event: dict[str, Any]) -> None:
        for q in self._subs:
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                # bounded: drop the oldest queued event, keep newest —
                # a wedged subscriber loses fidelity, not the process
                try:
                    q.get_nowait()
                    q.put_nowait(event)
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass
