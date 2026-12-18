# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Provider protocol — the only interface the agent loop knows.

A provider turn is an async stream of typed events:

    async for ev in provider.stream(messages, tools=...):
        ev.kind == "delta"     → ev.text: streamed text fragment
        ev.kind == "tool_call" → ev.call: complete ToolCall (name+args)
        ev.kind == "usage"     → ev.usage: {prompt_tokens, eval_tokens}
        ev.kind == "thinking"  → ev.text: reasoning fragments (models
                                 that stream thought separately)
        ev.kind == "error"     → ev.error: terminal; loop emits a
                                 readable assistant message, no crash
        ev.kind == "finish"    → ev.text: the stream's finish_reason
                                 ("stop", "length", ...) — lets the
                                 loop tell a cap-exhausted reply from
                                 an ordinary empty one

Tool calls arrive COMPLETE (not streamed incrementally) — models that
stream partial arguments still surface one event per finished call.
This keeps the loop's gate/dispatch path simple and deterministic.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Protocol


@dataclass
class ToolCall:
    """One function invocation the model asked for."""
    name: str
    args: dict[str, Any]
    id: str = ""


@dataclass
class StreamEvent:
    kind: str  # "delta" | "thinking" | "tool_call" | "usage" | "error"
               # | "finish"
    text: str = ""
    call: ToolCall | None = None
    usage: dict[str, int] = field(default_factory=dict)
    error: str = ""


@dataclass
class ModelInfo:
    name: str
    provider: str
    context_length: int | None = None
    supports_tools: bool = False
    supports_vision: bool = False
    parameter_size: str = ""
    family: str = ""
    # no per-call cost — local daemons and provider free tiers; the
    # model picker surfaces this so users can spot free options
    free: bool = False
    pricing: dict[str, Any] | None = None
    pricing_status: dict[str, Any] | None = None


class ChatProvider(Protocol):
    """What a model backend must implement."""

    name: str  # "ollama", "zai", ...

    async def stream(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        model: str = "",
        options: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        """One completion turn. `messages` is the canonical chat list
        ({role, content, tool_calls?, name?} — the same shape we persist
        in agent_messages, so history replays losslessly)."""
        ...

    async def list_models(self) -> list[ModelInfo]:
        """Models the daemon reports, with capability info where the
        backend exposes it."""
        ...

    def resolve(self, spec: str) -> str:
        """'ollama:qwen3:0.8b' -> 'qwen3:0.8b' — strip this provider's
        prefix; leave names belonging to other providers untouched
        (the provider router checks the prefix first)."""
        ...
