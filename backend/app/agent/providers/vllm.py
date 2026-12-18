# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""vLLM provider — `vllm serve`'s OpenAI-compatible API.

Same wire shape as z.ai / the gateway: SSE `data:` lines, streamed
tool_call fragments buffered per index, `include_usage` on the tail
chunk. The zai line parser is reused verbatim — vLLM emits standard
choices[].delta chunks, so the only differences live here:

  * no auth by default — `--api-key` deployments can set
    SORCERY_VLLM_API_KEY / VLLM_API_KEY and it rides as Bearer
  * the configured URL is the server ROOT (`http://host:8000`); `/v1`
    is appended when missing, so an OpenAI-style base (`…/v1`) also
    works — handy when the "vllm" box is really another
    OpenAI-compatible server behind that port
  * the catalog is whatever the server was launched with — one row
    per `GET /v1/models` entry, always `free` (self-hosted inference
    has no per-call cost), context length from `max_model_len` when
    the server reports it
  * supports_tools is optimistic True until proven otherwise: vLLM
    serves tool calls when launched with `--enable-auto-tool-choice`;
    without it the server 400s, that turn is retried without tools,
    and the provider remembers for the rest of the process's life
"""

from __future__ import annotations

import logging
import os
import re
from typing import Any, AsyncIterator

import httpx

from ...core import endpoints
from .base import ModelInfo, StreamEvent
from .zai import _parse_line, _wire_message, _flush_calls

log = logging.getLogger(__name__)

CONNECT_TIMEOUT = 10.0
READ_TIMEOUT = 300.0   # a cold model load or a long CPU turn is slow

_PASSTHROUGH = {"temperature", "top_p", "max_tokens",
                "presence_penalty", "frequency_penalty", "seed", "stop"}

# serve-time tool support is invisible on /v1/models — the only honest
# probe is the 400 the server throws when tools arrive unannounced.
# Once seen, tools stop going out for the process's life: the degraded
# turn answers without them instead of every turn eating a 400.
_NO_TOOL_CHOICE = re.compile(
    r"auto.?tool.?choice|enable.auto.tool.choice|tool.call.parser", re.I)


def _api_base(base_url: str) -> str:
    """Server root → OpenAPI prefix. `…/v1` inputs stay as-is so a
    compat server mounted under a path keeps its mount point."""
    b = base_url.rstrip("/")
    return b if b.endswith("/v1") else f"{b}/v1"


class VLLMProvider:
    name = "vllm"

    def __init__(
        self,
        base_url: str | None = None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.base_url = (
            base_url or endpoints.resolve().vllm_url or ""
        ).rstrip("/")
        self._api = _api_base(self.base_url) if self.base_url else ""
        self._transport = transport
        # model id -> context length, filled by list_models so info()
        # stays sync (registry.ensure() calls it on the probe path)
        self._known_ctx: dict[str, int] = {}
        # flipped when a tools request 400s on missing tool-choice
        # support — see _NO_TOOL_CHOICE
        self._no_tools = False

    def resolve(self, spec: str) -> str:
        return spec[len("vllm:"):] if spec.startswith("vllm:") else spec

    def _headers(self) -> dict[str, str]:
        key = (os.environ.get("SORCERY_VLLM_API_KEY")
               or os.environ.get("VLLM_API_KEY") or "")
        return {"Authorization": f"Bearer {key}"} if key else {}

    # -- completion -----------------------------------------------------

    async def stream(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        model: str = "",
        options: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        if not self._api:
            yield StreamEvent(
                kind="error",
                error="vllm not configured — set its URL in "
                      "Settings → Integrations")
            return
        opts = dict(options or {})
        opts.pop("think", None)          # vLLM has no think switch —
        opts.pop("reasoning_effort", None)  # reasoning parsers are a
                                            # serve-time flag, not a
                                            # per-request body param
        body: dict[str, Any] = {
            "model": self.resolve(model),
            "messages": [_wire_message(m) for m in messages],
            "stream": True,
            "stream_options": {"include_usage": True},
            "temperature": 0.2,
        }
        for k in _PASSTHROUGH:
            if k in opts:
                body[k] = opts[k]
        if tools and not self._no_tools:
            body["tools"] = tools

        pending: dict[int, dict[str, str]] = {}
        try:
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(
                    connect=CONNECT_TIMEOUT, read=READ_TIMEOUT,
                    write=30.0, pool=CONNECT_TIMEOUT,
                ),
                transport=self._transport,
            ) as client:
                while True:
                    async with client.stream(
                        "POST",
                        f"{self._api}/chat/completions",
                        json=body,
                        headers=self._headers(),
                    ) as resp:
                        if resp.status_code != 200:
                            detail = (await resp.aread())[:400].decode(
                                "utf-8", "replace")
                            if (body.get("tools")
                                    and _NO_TOOL_CHOICE.search(detail)):
                                # launched without --enable-auto-tool-choice
                                # — degrade to a plain completion this turn
                                # and stop sending tools thereafter
                                log.info(
                                    "vllm at %s has no tool parser — "
                                    "continuing without tools",
                                    self.base_url)
                                body.pop("tools")
                                self._no_tools = True
                                continue
                            yield StreamEvent(
                                kind="error",
                                error=f"vllm {resp.status_code}: {detail}",
                            )
                            return
                        async for line in resp.aiter_lines():
                            for ev in _parse_line(line, pending):
                                yield ev
                        return
        except httpx.ConnectError:
            yield StreamEvent(
                kind="error",
                error=f"vllm unreachable at {self.base_url} — is the "
                      "server running? (`vllm serve <model>`)",
            )
        except httpx.TimeoutException:
            yield StreamEvent(
                kind="error",
                error=f"vllm timed out after {READ_TIMEOUT:.0f}s — "
                      "server busy or model too large for the host",
            )
        except Exception as e:  # a broken stream must not kill the loop
            log.warning("vllm stream failed: %s", e)
            yield StreamEvent(kind="error", error=f"vllm stream: {e}")
        for ev in _flush_calls(pending):
            yield ev

    # -- introspection ----------------------------------------------------

    async def list_models(self) -> list[ModelInfo]:
        if not self._api:
            return []
        try:
            async with httpx.AsyncClient(
                    timeout=10.0, transport=self._transport) as client:
                r = await client.get(
                    f"{self._api}/models", headers=self._headers())
                if r.status_code != 200:
                    log.debug("vllm /v1/models → %s", r.status_code)
                    return []
        except Exception as e:
            log.debug("vllm list_models failed: %s", e)
            return []
        out = []
        for m in r.json().get("data", []):
            name = m.get("id") or ""
            if not name:
                continue
            ctx = m.get("max_model_len")
            if isinstance(ctx, int) and ctx > 0:
                self._known_ctx[name] = ctx
            out.append(ModelInfo(
                name=name,
                provider="vllm",
                context_length=ctx if isinstance(ctx, int) else None,
                supports_tools=not self._no_tools,
                supports_vision=False,
                family="vllm",
                free=True,             # self-hosted — no per-call cost
            ))
        return out

    def info(self, spec: str) -> ModelInfo | None:
        """Static lookup for registry.ensure() — the serve list is the
        catalog, so anything armed resolves tool-capable; context comes
        from the last /v1/models sighting when we have one."""
        name = self.resolve(spec)
        return ModelInfo(
            name=name,
            provider="vllm",
            context_length=self._known_ctx.get(name),
            supports_tools=not self._no_tools,
            family="vllm",
            free=True,
        )

    async def healthy(self) -> bool:
        if not self._api:
            return False
        try:
            async with httpx.AsyncClient(
                    timeout=1.5, transport=self._transport) as client:
                if (await client.get(
                        f"{self._api}/models",
                        headers=self._headers())).status_code == 200:
                    return True
                # /v1/models may be off on exotic compat servers — the
                # engine's liveness probe is the fallback
                return (await client.get(
                    f"{self.base_url}/health")).status_code == 200
        except Exception:
            return False
