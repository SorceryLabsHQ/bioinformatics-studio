# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Gateway provider — every chat model through the metering proxy.

The sorcery-gateway (:9100 dev) is the billing hot path: it reserves
credits, streams whichever upstream the model id routes to (zai/*,
ollama/*, or its OpenRouter-priced catalog), settles on real usage,
and captures conversations. From the loop's side it is one
OpenAI-compatible SSE endpoint — the wire shape matches z.ai's, so
this provider reuses zai's line parser verbatim.

Model specs: the registry prefixes provider names, so the picker
hands us 'gateway:zai/glm-5.3-flash'; resolve() strips 'gateway:'
and the gateway receives its own catalog id 'zai/glm-5.3-flash'.

Auth: Bearer sk-gw-* key — secrets key_ref 'gateway:api_key'
(fetch-at-use, rotatable) wins; SORCERY_GW_API_KEY /
SORCERY_GATEWAY_API_KEY env is the deployment default.

Correlation: options['_conversation_id'] / '_step_index' (set by the
loop per turn) become X-Conversation-Id / X-Step-Index headers so
gateway captures group by session rather than orphaned request blobs.
"""

from __future__ import annotations

import json
import logging
import os
import uuid
from typing import Any, AsyncIterator, Callable

import httpx

from ...core import endpoints
from .base import ModelInfo, StreamEvent
from .zai import (DEFAULT_TOOL_EFFORT, _EFFORT_MODELS, _EFFORTS,
                  _parse_line, _wire_message)

log = logging.getLogger(__name__)

KEY_REF = "gateway:api_key"   # secrets-service key_ref for a runtime key
CONNECT_TIMEOUT = 10.0
READ_TIMEOUT = 300.0          # agent turns are long; the loop's own
                              # step budget bounds the whole attempt
DEFAULT_MAX_TOKENS = 8192     # gateway clamps to the model's cap anyway

# option keys that ride out as headers, not body params
_HEADER_OPTS = {
    "_conversation_id": "x-conversation-id",
    "_run_id": "x-run-id",
    "_step_index": "x-step-index",
}

# provider knobs forwarded to the gateway body (it passes them through
# to the real upstream — ollama/zai)
_FORWARD_OPTS = (
    "think", "thinking", "reasoning_effort",
    "temperature", "top_p", "presence_penalty", "frequency_penalty",
    "stop", "seed", "tool_choice", "prompt_cache_key", "prompt_cache_options",
)


def _gateway_error(status: int, body: bytes) -> str:
    """Readable line out of a gateway error body. The gateway returns
    FastAPI {"detail": {"code", "message", "reset_at?"}} — the code is
    the flag the UI should surface ([weekly_limit], [provider_key_invalid]…)."""
    text = body[:400].decode("utf-8", "replace")
    if status in (401, 403):
        # unkeyed / unpaid / revoked key — the UI keys on this tag to
        # show the upgrade prompt instead of a bare error
        try:
            detail = json.loads(text).get("detail")
            if isinstance(detail, str) and detail:
                text = detail
        except Exception:
            pass
        return f"gateway {status} [gateway_auth] {text}"
    try:
        obj = json.loads(text)
        err = obj.get("detail") if isinstance(obj.get("detail"), dict) \
            else obj.get("error") if isinstance(obj.get("error"), dict) \
            else {}
        code, msg = err.get("code"), err.get("message")
        if code:
            suffix = (f" — resets {err['reset_at']}"
                      if err.get("reset_at") else "")
            return f"gateway {status} [{code}] {msg or text}{suffix}"
    except Exception:
        pass
    return f"gateway {status}: {text}"


class GatewayProvider:
    name = "gateway"

    def __init__(
        self,
        *,
        key_resolver: Callable[[], str | None] | None = None,
        user_key_resolver: Callable[[str], str | None] | None = None,
        base_url: str | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._transport = transport
        self._key_resolver = key_resolver
        self._user_key_resolver = user_key_resolver
        self.base_url = (
            base_url or endpoints.resolve().gateway_url or ""
        ).rstrip("/")
        # warm info cache — /v1/models rows, keyed by gateway id
        self._infos: dict[str, ModelInfo] = {}

    def resolve(self, spec: str) -> str:
        p = f"{self.name}:"
        if spec.startswith(p):
            return spec[len(p):]
        # 'zai:glm-5.3-flash' / 'ollama:qwen3:8b' — specs persisted from
        # when those providers were registered. With the gateway-only
        # registry they fall through to us; the catalog knows them by
        # their slash-form ids ('zai/glm-5.3-flash', 'ollama/qwen3:8b').
        # Same for a bare 'name:tag' — that shape is only ever an
        # ollama tag (registry._bare documents it), and its catalog id
        # is 'ollama/name:tag'.
        head, _, tail = spec.partition(":")
        if tail:
            return f"ollama/{spec}" if head not in ("zai", "ollama") \
                else f"{head}/{tail}"
        return spec

    def _api_key(self, uid: str | None = None) -> tuple[str, bool]:
        """Per-turn key selection → (key, linked_no_key). When the turn
        carries a local user id the user-scoped resolver gets first
        shot — tri-state answer: a key string = bill that account;
        "" = billing-linked account whose key mint failed → fail
        closed (linked_no_key=True → the caller tells the user to
        re-login, never silently bills another account); None = no
        opinion (plain local account) → deployment key → env default."""
        if uid and self._user_key_resolver:
            try:
                k = self._user_key_resolver(str(uid))
                if k is not None:
                    return k, k == ""
            except Exception as e:
                log.debug("gateway user key resolver failed: %s", e)
        if self._key_resolver:
            try:
                if k := self._key_resolver():
                    return k, False
            except Exception as e:
                log.debug("gateway key resolver failed: %s", e)
        return (
            os.environ.get("SORCERY_GW_API_KEY")
            or os.environ.get("SORCERY_GATEWAY_API_KEY")
            or ""
        ), False

    # -- completion -----------------------------------------------------

    async def stream(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        model: str = "",
        options: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        if not self.base_url:
            yield StreamEvent(
                kind="error",
                error="gateway url not configured — set "
                      "SORCERY_GATEWAY_URL or endpoints.gateway_url",
            )
            return
        opts = dict(options or {})
        uid = opts.pop("_user_id", None)
        key, linked_no_key = self._api_key(uid)
        if not key:
            yield StreamEvent(
                kind="error",
                error=(
                    "gateway [relogin_required] billing key not "
                    "provisioned for this account — sign out and back "
                    "in to refresh it"
                    if linked_no_key else
                    "gateway [gateway_auth] api key not configured — "
                    "set SORCERY_GW_API_KEY or add the "
                    f"'{KEY_REF}' secret"
                ),
            )
            return

        headers = {"Authorization": f"Bearer {key}"}
        for opt_key, header in _HEADER_OPTS.items():
            if v := opts.pop(opt_key, None):
                headers[header] = str(v)
        # one request id per call — a retried step is NEW inference and
        # bills again; a replayed request id is the 409 path
        headers["X-Request-Id"] = uuid.uuid4().hex

        body: dict[str, Any] = {
            "model": self.resolve(model),
            "messages": [_wire_message(m) for m in messages],
            "stream": True,
            "stream_options": {"include_usage": True},
            "max_tokens": int(opts.pop("max_tokens", 0)
                              or DEFAULT_MAX_TOKENS),
        }
        # reasoning + sampling knobs — the gateway forwards them to the
        # real upstream (think:false kills the hidden-reasoning stall
        # on local models; reasoning_effort tunes glm-5.3)
        for k in _FORWARD_OPTS:
            if k in opts:
                body[k] = opts[k]
        # ZaiProvider and OllamaProvider both pin 0.2; without this the
        # gateway sent no temperature at all and the upstream's default
        # applied — looser sampling, which shows up as drifting
        # tool-call argument names. A caller-supplied value still wins.
        body.setdefault("temperature", 0.2)
        # "default" is the settings UI's sentinel for unset — never a
        # wire value (ZaiProvider normalizes it the same way)
        if body.get("reasoning_effort") == "default":
            del body["reasoning_effort"]
        if any(m in str(body["model"]) for m in _EFFORT_MODELS):
            # the gateway path bypasses ZaiProvider's effort policy —
            # apply it upstream-side or always-reasoning models
            # (glm-5.3) burn every tool step on hidden chain-of-thought
            effort = body.pop("reasoning_effort", None)
            if effort is None and tools:
                effort = DEFAULT_TOOL_EFFORT
            if effort in _EFFORTS:
                body["reasoning_effort"] = effort
        if tools:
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
                async with client.stream(
                    "POST",
                    f"{self.base_url}/v1/chat/completions",
                    json=body, headers=headers,
                ) as resp:
                    if resp.status_code != 200:
                        yield StreamEvent(
                            kind="error",
                            error=_gateway_error(resp.status_code,
                                                 await resp.aread()),
                        )
                        return
                    async for line in resp.aiter_lines():
                        for ev in _parse_line(line, pending):
                            yield ev
        except httpx.ConnectError:
            yield StreamEvent(
                kind="error",
                error=f"gateway [gateway_unreachable] unreachable at "
                      f"{self.base_url}",
            )
        except httpx.TimeoutException:
            yield StreamEvent(
                kind="error",
                error=f"gateway [gateway_timeout] timed out after "
                      f"{READ_TIMEOUT:.0f}s",
            )
        except Exception as e:
            log.warning("gateway stream failed: %s", e)
            yield StreamEvent(
                kind="error", error=f"gateway [gateway_error] {e}")
        for ev in _flush(pending):
            yield ev

    # -- introspection ----------------------------------------------------

    async def list_models(self) -> list[ModelInfo]:
        """Everything the gateway sells — the picker shows exactly this
        set, so selection can never name a model the meter can't price."""
        key, _ = self._api_key()
        if not self.base_url or not key:
            return []
        try:
            async with httpx.AsyncClient(
                    timeout=10.0, transport=self._transport) as client:
                r = await client.get(
                    f"{self.base_url}/v1/models",
                    headers={"Authorization": f"Bearer {key}"},
                )
                if r.status_code != 200:
                    log.debug("gateway /v1/models → %s", r.status_code)
                    return []
        except Exception as e:
            log.debug("gateway list_models failed: %s", e)
            return []
        out = []
        for m in r.json().get("data", []):
            if not (mid := m.get("id")):
                continue
            mi = ModelInfo(
                name=mid,
                provider=self.name,
                context_length=m.get("context_length"),
                supports_tools=bool(m.get("supports_tools", True)),
                supports_vision=bool(m.get("supports_vision", False)),
                family=str(m.get("provider") or ""),
                free=False,  # metered by definition
                pricing=m.get("pricing"),
                pricing_status=r.json().get("pricing_status")
                if m.get("provider") == "openrouter" else None,
            )
            self._infos[mid] = mi
            out.append(mi)
        return out

    def info(self, spec: str) -> ModelInfo | None:
        """Sync capability lookup for registry.ensure() — the picker
        calls list_models() first, which warms _infos; a cold lookup
        (spec never listed) still gets sane agent defaults rather than
        the registry's no-tools stub."""
        gid = self.resolve(spec)
        return self._infos.get(gid) or ModelInfo(
            name=spec, provider=self.name,
            context_length=131_072, supports_tools=True)


def _flush(pending: dict[int, dict[str, str]]) -> list[StreamEvent]:
    from .zai import _flush_calls
    return _flush_calls(pending)
