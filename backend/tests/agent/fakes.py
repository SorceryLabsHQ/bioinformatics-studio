# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Test doubles — a scripted provider and a recording bus."""

import asyncio
import threading
import time

from app.agent.providers.base import StreamEvent, ToolCall


class CollectBus:
    """Synchronous EventBus stand-in — captures (type, data)."""

    def __init__(self) -> None:
        self.events: list[tuple[float, str, dict]] = []
        self._cv = threading.Condition()

    def publish(self, type_: str, data: dict, owner: str | None = None) -> None:
        _ = owner
        with self._cv:
            self.events.append((time.monotonic(), type_, data))
            self._cv.notify_all()

    def of_type(self, type_: str) -> list[dict]:
        return [d for _, t, d in self.events if t == type_]


class FakeProvider:
    """Scripts stream events per call — each list is one turn's events.
    Repeats the last script forever if more turns arrive."""

    name = "ollama"

    def __init__(self, scripts):
        self.scripts = scripts
        self.calls = 0
        self.seen_messages = []

    async def stream(self, messages, *, tools=None, model="", options=None):
        self.calls += 1
        self.seen_messages.append(messages)
        script = self.scripts[min(self.calls - 1, len(self.scripts) - 1)]
        for ev in script:
            yield ev

    async def list_models(self):
        return []

    def resolve(self, spec):
        return spec

    @staticmethod
    def text(s):
        return StreamEvent(kind="delta", text=s)

    @staticmethod
    def call(name, **args):
        return StreamEvent(
            kind="tool_call",
            call=ToolCall(name=name, args=args, id="c1"))

    @staticmethod
    def done(**usage):
        return StreamEvent(kind="usage", usage=usage or {"eval_tokens": 1})

    @staticmethod
    def error(msg):
        return StreamEvent(kind="error", error=msg)


def run(coro):
    return asyncio.run(coro)
