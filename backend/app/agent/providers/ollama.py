# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Ollama provider — /api/chat streaming over plain httpx.

No langchain: the daemon speaks NDJSON; we map it straight onto
StreamEvent. One connection per turn, a short connect timeout and a
longer read timeout — a wedged daemon surfaces as an `error` event
the loop converts to a user-facing message, never a hung request.
"""

from __future__ import annotations

import json
import logging
from typing import Any, AsyncIterator

import httpx

from ...core import endpoints
from .base import ModelInfo, StreamEvent, ToolCall

log = logging.getLogger(__name__)

CONNECT_TIMEOUT = 5.0
READ_TIMEOUT = 120.0  # a local model on CPU can be slow between tokens

# the daemon's default num_ctx is 4096 — under any real agent turn
# ("request exceeds the available context size"). The loop passes the
# probed context_length explicitly; this floor covers the bounded
# one-shot callers (router, title, compile). A caller num_ctx wins.
DEFAULT_NUM_CTX = 32768

# name-based capability fallbacks for daemons too old to report a
# `capabilities` array — mirrors the heuristic the old codebase kept
_TOOL_CAPABLE_FAMILIES = {
    "qwen", "llama", "mistral", "mixtral", "command-r", "phi",
    "hermes", "granite", "gemma", "deepseek",
}


class OllamaProvider:
    name = "ollama"

    def __init__(
        self,
        base_url: str | None = None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.base_url = (
            base_url or endpoints.resolve().ollama_url
        ).rstrip("/")
        self._transport = transport

    def resolve(self, spec: str) -> str:
        return spec[len("ollama:"):] if spec.startswith("ollama:") else spec

    # -- completion -----------------------------------------------------

    async def stream(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        model: str = "",
        options: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        opts = dict(options or {})
        think = opts.pop("think", None)
        body: dict[str, Any] = {
            "model": self.resolve(model),
            "messages": [_wire_message(m) for m in messages],
            "stream": True,
            "options": {"temperature": 0.2, "num_ctx": DEFAULT_NUM_CTX,
                        **opts},
        }
        if think is not None:
            body["think"] = bool(think)  # top-level field, not an option —
            # disables reasoning on models that would burn the turn on it
        if tools:
            body["tools"] = tools

        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(
                    connect=CONNECT_TIMEOUT, read=READ_TIMEOUT,
                    write=30.0, pool=CONNECT_TIMEOUT,
                ),
                transport=self._transport,
            ) as client:
                async with client.stream(
                    "POST", f"{self.base_url}/api/chat", json=body
                ) as resp:
                    if resp.status_code != 200:
                        detail = (await resp.aread())[:400].decode(
                            "utf-8", "replace")
                        yield StreamEvent(
                            kind="error",
                            error=f"ollama {resp.status_code}: {detail}",
                        )
                        return
                    async for line in resp.aiter_lines():
                        for ev in _parse_line(line):
                            yield ev
        except httpx.ConnectError:
            yield StreamEvent(
                kind="error",
                error=f"ollama unreachable at {self.base_url} — "
                      "is the daemon running? (`ollama serve`)",
            )
        except httpx.TimeoutException:
            yield StreamEvent(
                kind="error",
                error=f"ollama timed out after {READ_TIMEOUT:.0f}s — "
                      "daemon busy or model too large for the host",
            )
        except Exception as e:  # a broken stream must not kill the loop
            log.warning("ollama stream failed: %s", e)
            yield StreamEvent(kind="error", error=f"ollama stream: {e}")

    # -- introspection ----------------------------------------------------

    async def list_models(self) -> list[ModelInfo]:
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                r = await client.get(f"{self.base_url}/api/tags")
                r.raise_for_status()
        except Exception as e:
            log.debug("ollama /api/tags failed: %s", e)
            return []
        out = []
        for m in r.json().get("models", []):
            out.append(_model_info(m))
        return out

    async def show(self, model: str) -> dict[str, Any]:
        """/api/show — context length, capabilities, details for one
        model. {} on any failure."""
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                r = await client.post(
                    f"{self.base_url}/api/show",
                    json={"name": self.resolve(model)},
                )
                if r.status_code == 200:
                    return r.json()
        except Exception:
            pass
        return {}

    async def healthy(self) -> bool:
        try:
            async with httpx.AsyncClient(timeout=1.5) as client:
                return (await client.get(f"{self.base_url}/")).status_code == 200
        except Exception:
            return False


def _wire_message(m: dict[str, Any]) -> dict[str, Any]:
    """Our persisted row → ollama wire shape. tool_calls arrive as the
    model produced them ({function:{name,arguments}}); role 'tool'
    rows carry the function name in `name`."""
    out: dict[str, Any] = {"role": m["role"], "content": m.get("content") or ""}
    if m.get("tool_calls"):
        out["tool_calls"] = m["tool_calls"]
    if m["role"] == "tool" and m.get("name"):
        out["name"] = m["name"]
    # vision: b64 images the loop pinned on a user row → ollama's
    # images field (accepted verbatim, ignored by non-vision models)
    if m.get("images"):
        out["images"] = m["images"]
    return out


def _parse_line(line: str) -> list[StreamEvent]:
    """One NDJSON line → zero or more events. A single chunk can carry
    several tool_calls, so this returns a list."""
    line = line.strip()
    if not line:
        return []
    try:
        chunk = json.loads(line)
    except json.JSONDecodeError:
        return [StreamEvent(
            kind="error", error=f"undecodable chunk: {line[:120]}")]

    if err := chunk.get("error"):
        return [StreamEvent(kind="error", error=str(err))]

    msg = chunk.get("message") or {}
    out: list[StreamEvent] = []
    for tc in msg.get("tool_calls") or []:
        fn = tc.get("function") or {}
        args = fn.get("arguments")
        # ollama emits arguments already-parsed on some versions, as a
        # JSON string on others — normalize to dict here, once
        if isinstance(args, str):
            try:
                args = json.loads(args) if args.strip() else {}
            except json.JSONDecodeError:
                args = {"_raw": args}
        out.append(StreamEvent(
            kind="tool_call",
            call=ToolCall(
                name=str(fn.get("name") or ""),
                args=args if isinstance(args, dict) else {},
                id=str(tc.get("id") or ""),
            ),
        ))
    if out:
        return out

    if chunk.get("done"):
        out = [StreamEvent(
            kind="usage",
            usage={
                "prompt_tokens": int(chunk.get("prompt_eval_count") or 0),
                "eval_tokens": int(chunk.get("eval_count") or 0),
                "eval_ms": int((chunk.get("eval_duration") or 0) / 1e6),
            },
        )]
        # done_reason rides the final frame — "length" means the model
        # hit num_predict/num_ctx mid-answer, which the loop treats as
        # cap-exhaustion rather than a retryable empty reply
        if reason := chunk.get("done_reason"):
            out.append(StreamEvent(kind="finish", text=str(reason)))
        return out
    events = []
    if think := msg.get("thinking"):
        # reasoning models stream thought separately — surface it as
        # its own kind so the UI can render it dimmed/collapsible
        # instead of polluting the answer text
        events.append(StreamEvent(kind="thinking", text=think))
    if text := msg.get("content"):
        events.append(StreamEvent(kind="delta", text=text))
    return events


def _model_info(m: dict[str, Any]) -> ModelInfo:
    name = m.get("name", "")
    details = m.get("details") or {}
    caps = set(m.get("capabilities") or [])
    family = (details.get("family") or "").lower()
    base = name.split(":")[0].lower()
    tools = "tools" in caps or any(f in family or f in base
                                  for f in _TOOL_CAPABLE_FAMILIES)
    return ModelInfo(
        name=name,
        provider="ollama",
        context_length=None,  # /api/tags doesn't report it — registry fills
        supports_tools=tools,
        supports_vision="vision" in caps,
        parameter_size=details.get("parameter_size", ""),
        family=family,
        free=True,  # local model — no per-call cost
    )
