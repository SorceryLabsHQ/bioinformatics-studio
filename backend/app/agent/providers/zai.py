# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Z.ai provider — GLM models over the OpenAI-compatible chat API.

POST {base}/chat/completions with stream:true → SSE `data:` lines map
onto the same StreamEvent contract the loop speaks:

  choices[].delta.content            → "delta"
  choices[].delta.reasoning_content  → "thinking" — Z.ai streams
                                       reasoning in this non-standard
                                       field (the old codebase needed
                                       a ChatOpenAI subclass just to
                                       capture it; plain httpx makes
                                       it one line)
  choices[].delta.tool_calls         → buffered per `index`, emitted
                                       as COMPLETE ToolCalls when the
                                       turn finishes — the loop never
                                       sees partial argument strings
  chunk.usage (include_usage)        → "usage"

Auth: Bearer key resolved PER CALL — a persisted secret (fetch-at-use,
secrets service can rotate under a running process) wins over env.
A missing key is an honest `error` event, never a silent empty stream.
"""

from __future__ import annotations

import json
import logging
import os
import re
from typing import Any, AsyncIterator, Callable

import httpx

from ...core import endpoints
from .base import ModelInfo, StreamEvent, ToolCall

log = logging.getLogger(__name__)

KEY_REF = "zai:api_key"   # secrets-service key_ref for a runtime-set key
CONNECT_TIMEOUT = 10.0
READ_TIMEOUT = 180.0      # hosted model; long turns are its normal case

# Model metadata the API doesn't report — context lengths + capability
# sets for the GLM family (public docs values; refresh on new releases).
_CONTEXT_LENGTHS: dict[str, int] = {
    "glm-5.2": 1_048_576,
    "glm-5.1": 1_048_576,
    "glm-5": 131_072,
    "glm-5-turbo": 131_072,
    "glm-4.7": 131_072,
    "glm-4.7-flash": 204_800,
    "glm-4.7-flashx": 131_072,
    "glm-4.6": 131_072,
    "glm-4.5": 131_072,
    "glm-4.5-flash": 131_072,
    "glm-4.5-air": 131_072,
}
_REASONING_CAPABLE = {
    "glm-5.2", "glm-5.1", "glm-5", "glm-4.7", "glm-4.7-flash",
    "glm-4.7-flashx", "glm-4.6", "glm-4.5", "glm-4.5-flash",
}
# /models omits the free-tier flash variants — inject so the picker
# shows them (they're real endpoints, just unlisted)
_EXTRA_MODEL_IDS = {"glm-4.7-flash", "glm-4.7-flashx", "glm-4.5-flash"}
# z.ai's zero-cost tier — note *flashx* is the paid faster variant
_FREE_MODEL_IDS = {"glm-4.5-flash", "glm-4.7-flash", "glm-4.6v-flash"}

# passthrough body params the API understands
_PASSTHROUGH = {"temperature", "top_p", "max_tokens"}

# glm-5.3+ ALWAYS reason — `thinking:{type:disabled}` is rejected (error
# 1210: "cannot be disabled; use low, high, or max"). Their knob is
# `reasoning_effort`. Tool steps default to `max` — deepest reasoning
# per step; SORCERY_ZAI_TOOL_EFFORT=low trades depth for latency.
# deepseek-v4.1 reasons unconditionally too — measured on the gateway:
# 8k reasoning chunks on a ~30k-token tool prompt with no reasoning
# param sent. claude-sonnet stays OUT of this list — its extended
# thinking is opt-in, and DEFAULT_TOOL_EFFORT would turn it on for
# every tool step (expensive).
_EFFORT_MODELS = ("glm-5.3", "deepseek")
_EFFORTS = ("low", "high", "max")
# agent default: "high" — deep thinking on every call without the
# runaway "max" chains that burned whole output budgets (measured:
# 8k+ reasoning chunks and a 8192-token cap exhaustion on a ~30k-token
# prompt). SORCERY_ZAI_TOOL_EFFORT=max brings the old default back.
DEFAULT_TOOL_EFFORT = (os.environ.get("SORCERY_ZAI_TOOL_EFFORT") or "high")


class ZaiProvider:
    name = "zai"

    def __init__(
        self,
        *,
        key_resolver: Callable[[], str | None] | None = None,
        base_url: str | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._transport = transport
        self._key_resolver = key_resolver
        self.base_url = (
            base_url or endpoints.resolve().zai_base_url
        ).rstrip("/")

    def resolve(self, spec: str) -> str:
        return spec[len("zai:"):] if spec.startswith("zai:") else spec

    def _api_key(self) -> str:
        """Runtime secret first (fresher intent, rotatable), env as the
        deployment default."""
        if self._key_resolver:
            try:
                if k := self._key_resolver():
                    return k
            except Exception as e:
                log.debug("zai key resolver failed: %s", e)
        return (
            os.environ.get("SORCERY_ZAI_API_KEY")
            or os.environ.get("ZAI_API_KEY")
            or ""
        )

    # -- completion -----------------------------------------------------

    async def stream(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        model: str = "",
        options: dict[str, Any] | None = None,
    ) -> AsyncIterator[StreamEvent]:
        key = self._api_key()
        if not key:
            yield StreamEvent(
                kind="error",
                error="z.ai api key not configured — set ZAI_API_KEY or "
                      f"add the '{KEY_REF}' secret",
            )
            return

        opts = dict(options or {})
        think = opts.pop("think", None)
        effort = opts.pop("reasoning_effort", None)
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
        if str(body["model"]).startswith(_EFFORT_MODELS):
            if effort == "default":
                effort = None  # flags store "default" — means unset
            if effort is None and tools:
                effort = DEFAULT_TOOL_EFFORT
            if effort in _EFFORTS:
                body["reasoning_effort"] = effort
            # never send `thinking` here — disabling is a hard 400
        elif think is not None:
            body["thinking"] = {"type": "enabled" if think else "disabled"}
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
                    f"{self.base_url}/chat/completions",
                    json=body,
                    headers={"Authorization": f"Bearer {key}"},
                ) as resp:
                    if resp.status_code != 200:
                        detail = (await resp.aread())[:400].decode(
                            "utf-8", "replace")
                        yield StreamEvent(
                            kind="error",
                            error=f"z.ai {resp.status_code}: {detail}",
                        )
                        return
                    async for line in resp.aiter_lines():
                        for ev in _parse_line(line, pending):
                            yield ev
        except httpx.ConnectError:
            yield StreamEvent(
                kind="error",
                error=f"z.ai unreachable at {self.base_url}",
            )
        except httpx.TimeoutException:
            yield StreamEvent(
                kind="error",
                error=f"z.ai timed out after {READ_TIMEOUT:.0f}s",
            )
        except Exception as e:  # a broken stream must not kill the loop
            log.warning("zai stream failed: %s", e)
            yield StreamEvent(kind="error", error=f"z.ai stream: {e}")
        # leftover buffered calls — a truncated stream still surfaces
        # them complete or not at all
        for ev in _flush_calls(pending):
            yield ev

    # -- introspection ----------------------------------------------------

    async def list_models(self) -> list[ModelInfo]:
        key = self._api_key()
        if not key:
            return []  # unconfigured — silent, the picker just skips zai
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                r = await client.get(
                    f"{self.base_url}/models",
                    headers={"Authorization": f"Bearer {key}"},
                )
                if r.status_code != 200:
                    log.debug("z.ai /models → %s", r.status_code)
                    return []
        except Exception as e:
            log.debug("zai list_models failed: %s", e)
            return []
        ids = {m.get("id", "") for m in r.json().get("data", [])}
        ids |= _EXTRA_MODEL_IDS
        return [self._info_for(i) for i in sorted(ids) if i]

    def info(self, spec: str) -> ModelInfo | None:
        """Static capability lookup for registry.ensure() — no probe
        needed, the family table is authoritative."""
        return self._info_for(self.resolve(spec))

    def _info_for(self, name: str) -> ModelInfo:
        return ModelInfo(
            name=name,
            provider="zai",
            context_length=_CONTEXT_LENGTHS.get(name, 131_072),
            # the whole GLM chat family is tool-capable; an unknown id
            # still reads as glm-* → capable
            supports_tools=name.startswith("glm-") or name in _CONTEXT_LENGTHS,
            supports_vision=False,
            family="glm",
            free=name in _FREE_MODEL_IDS,
        )


# -- wire conversion ----------------------------------------------------------


def _wire_message(m: dict[str, Any]) -> dict[str, Any]:
    """Our persisted row → OpenAI wire shape. Assistant tool_calls are
    stored as {id, type, function:{name, arguments:dict}} — the API
    wants arguments as a JSON STRING. Tool rows need tool_call_id to
    pair with the assistant's call."""
    if m["role"] == "tool":
        out: dict[str, Any] = {
            "role": "tool",
            "content": m.get("content") or "",
        }
        if m.get("tool_call_id"):
            out["tool_call_id"] = m["tool_call_id"]
        if m.get("name"):
            out["name"] = m["name"]
        return out
    out = {"role": m["role"], "content": m.get("content") or ""}
    if m.get("tool_calls"):
        out["tool_calls"] = [
            {
                "id": tc.get("id") or "",
                "type": "function",
                "function": {
                    "name": (tc.get("function") or {}).get("name") or "",
                    "arguments": _args_str(
                        (tc.get("function") or {}).get("arguments")
                    ),
                },
            }
            for tc in m["tool_calls"]
        ]
    return out


def _args_str(a: Any) -> str:
    return a if isinstance(a, str) else json.dumps(a or {})


# -- SSE parsing ----------------------------------------------------------------


def _parse_line(
    line: str, pending: dict[int, dict[str, str]]
) -> list[StreamEvent]:
    """One SSE line → events. Tool-call fragments accumulate into
    `pending` keyed by index; a finish_reason or [DONE] flushes them
    as complete calls."""
    line = line.strip()
    if not line:
        return []
    if line == "data: [DONE]":
        return _flush_calls(pending)
    if not line.startswith("data:"):
        return []  # event:/retry:/comments — not data
    try:
        chunk = json.loads(line[5:])
    except json.JSONDecodeError:
        return [StreamEvent(
            kind="error", error=f"undecodable chunk: {line[:120]}")]

    if err := chunk.get("error"):
        if isinstance(err, dict):
            err = err.get("message") or err.get("code") or err
        return [StreamEvent(kind="error", error=str(err))]
    out: list[StreamEvent] = []
    if usage := chunk.get("usage"):
        # z.ai's implicit context cache — automatic, no request flag;
        # hits bill at the reduced input rate and cut TTFT. Surfaced
        # as prompt_tokens_details.cached_tokens (a prompt_tokens
        # SUBSET); a miss reads 0, the field is absent on non-caching
        # models. DeepSeek-style deployments report the same count as
        # prompt_cache_hit_tokens — read both.
        details = usage.get("prompt_tokens_details") or {}
        out.append(StreamEvent(
            kind="usage",
            usage={
                "prompt_tokens": int(usage.get("prompt_tokens") or 0),
                "eval_tokens": int(usage.get("completion_tokens") or 0),
                # providers name the same hit count differently through
                # the OpenAI-compat envelope — z.ai/DeepSeek use
                # prompt_tokens_details.cached_tokens or
                # prompt_cache_hit_tokens; Anthropic-compat emits
                # cache_read_input_tokens; Gemini-compat
                # cached_content_token_count. Any one wins.
                "cached_tokens": int(
                    details.get("cached_tokens")
                    or usage.get("prompt_cache_hit_tokens")
                    or usage.get("cache_read_input_tokens")
                    or usage.get("cached_content_token_count") or 0),
                **({"cache_write_tokens": int(details.get("cache_write_tokens")
                     or usage.get("cache_creation_input_tokens") or 0)}
                   if "cache_write_tokens" in details or "cache_creation_input_tokens" in usage
                   else {}),
                # gateway-emitted terminal chunk — the request's settled
                # charge in millicredits; absent on direct z.ai/ollama
                **({"charged_mc": int(usage["charged_mc"])}
                   if usage.get("charged_mc") is not None else {}),
            },
        ))

    for ch in chunk.get("choices") or []:
        delta = ch.get("delta") or {}
        for tc in delta.get("tool_calls") or []:
            slot = pending.setdefault(
                int(tc.get("index") or 0),
                {"id": "", "name": "", "args": ""},
            )
            if tc.get("id") and not slot["id"]:
                # id arrives in the first fragment; some servers repeat
                # it — keep the first, don't concatenate
                slot["id"] = str(tc["id"])
            fn = tc.get("function") or {}
            if fn.get("name"):
                slot["name"] += str(fn["name"])
            if fn.get("arguments"):
                slot["args"] += str(fn["arguments"])
        # reasoning text rides three field names: z.ai native uses
        # reasoning_content; OpenRouter normalizes to `reasoning` (+ a
        # reasoning_details array — text fallback for providers that
        # emit only that). Missing `reasoning` was the gateway-OR
        # blind spot: the whole hidden-think phase streamed unseen.
        rc = delta.get("reasoning_content") or delta.get("reasoning")
        if not rc:
            rc = "".join(
                str(d.get("text") or "")
                for d in (delta.get("reasoning_details") or [])
                if isinstance(d, dict)
                and str(d.get("type") or "").startswith("reasoning"))
        if rc:
            out.append(StreamEvent(kind="thinking", text=str(rc)))
        if refusal := delta.get("refusal"):
            # a refusal IS the reply — surface it as content so it
            # persists and the user sees why, rather than an empty
            # reply that looks like a hiccup and earns blind nudges
            out.append(StreamEvent(kind="delta", text=str(refusal)))
        if text := delta.get("content"):
            out.append(StreamEvent(kind="delta", text=text))
        # finish_reason marks the turn's end — any buffered calls are
        # complete now. The reason itself rides along: "length" with an
        # empty buffer is cap-exhaustion (reasoning ate max_tokens),
        # which the loop must NOT treat as a retryable empty reply
        if ch.get("finish_reason"):
            if pending:
                out.extend(_flush_calls(pending))
            out.append(StreamEvent(
                kind="finish", text=str(ch["finish_reason"])))
    return out


# glm sometimes leaks its <arg_key>/<arg_value> serialization into the
# JSON arguments blob — '"payload":markdown</arg_key> <arg_value>## …}'
_LEAKED_PAIR = re.compile(
    r"([\w.-]+)\s*</arg_key>\s*<arg_value>([\s\S]*?)"
    r"(?=</arg_value>|[\w.-]+\s*</arg_key>\s*<arg_value>|\Z)")


def _salvage_args(raw: str) -> dict[str, Any]:
    """Rebuild arguments that mixed JSON with GLM's arg-key markers.

    Observed shape: {"action":"append","ws":"x","payload":
    markdown</arg_key> <arg_value>## story…} — the head is JSON up to
    the leaked pair, the pair's key becomes an object under whatever
    key preceded it, and the outer '}' trails the value. Returns _raw
    when the reconstruction still isn't JSON."""
    if "</arg_key>" not in raw:
        return {"_raw": raw}
    first = raw.find("</arg_key>")
    key_m = re.search(r"([\w.-]+)\s*$", raw[:first])
    if not key_m:
        return {"_raw": raw}
    head = raw[: key_m.start(1)]
    pairs = _LEAKED_PAIR.findall(raw[key_m.start(1):])
    if not pairs:
        return {"_raw": raw}
    # the last value absorbs the outer JSON's trailing closers — strip
    # the '}'s that were balancing the head's unclosed '{'
    last_key, last_val = pairs[-1]
    unclosed = head.count("{") - head.count("}")
    for _ in range(unclosed):
        last_val = re.sub(r"}\s*$", "", last_val)
    last_val = re.sub(r"</arg_value>\s*$", "", last_val)
    pairs[-1] = (last_key, last_val)
    inner = ",".join(f"{json.dumps(k)}:{json.dumps(v)}" for k, v in pairs)
    tail = head.rstrip()
    if tail.endswith(":"):
        patched = tail + "{" + inner + "}" + "}" * max(unclosed, 0)
    elif tail.endswith(("{", ",")):
        patched = tail + inner + "}" * max(unclosed, 0)
    else:
        patched = "{" + inner + "}"
    try:
        out = json.loads(patched)
    except json.JSONDecodeError:
        return {"_raw": raw}
    return out if isinstance(out, dict) else {"_raw": raw}


def _flush_calls(pending: dict[int, dict[str, str]]) -> list[StreamEvent]:
    """Buffered index slots → complete ToolCalls, in index order."""
    out: list[StreamEvent] = []
    for idx in sorted(pending):
        slot = pending.pop(idx)
        args: Any = slot["args"]
        try:
            args = json.loads(slot["args"]) if slot["args"].strip() else {}
        except json.JSONDecodeError:
            args = _salvage_args(slot["args"])
        if not isinstance(args, dict):
            args = {"_raw": slot["args"]}
        out.append(StreamEvent(
            kind="tool_call",
            call=ToolCall(
                name=slot["name"], args=args, id=slot["id"])))
    return out
