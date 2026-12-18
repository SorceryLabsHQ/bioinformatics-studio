# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Model registry — live capability/context cache over providers.

Inspired by the old model_registry.py (fetch /api/show per model,
cache with TTL, graceful fallback) but provider-agnostic: the loop
asks "what can this spec do?" and never hardcodes limits. Compaction
and the tool-call decision read `context_length` / `supports_tools`
from here — a model that can't call tools gets a no-tools prompt
rather than a silently degraded loop.
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any

from .base import ChatProvider, ModelInfo

log = logging.getLogger(__name__)

DEFAULT_CONTEXT_LIMIT = 32768
CACHE_TTL = 600.0   # 10 min — model set changes slowly, probes are cheap
STUB_TTL = 30.0     # probe FAILED → stub row; re-probe soon so a daemon
                    # recovering mid-session doesn't stay tools-off for
                    # 10 minutes


class ModelRegistry:
    def __init__(self, providers: list[ChatProvider]) -> None:
        self.providers = {p.name: p for p in providers}
        # spec -> (ModelInfo, ts)
        self._cache: dict[str, tuple[ModelInfo, float]] = {}
        # emitted spec -> provider, refreshed by list_models — ollama
        # tags carry real colons ('qwen3.5:4b'), so the prefix check
        # alone can't tell one from a 'zai:' spec; the listing can
        self._listed: dict[str, str] = {}
        self._lock = asyncio.Lock()

    # -- provider routing -------------------------------------------------

    def add_provider(self, prov: ChatProvider) -> None:
        """Hot-swap a provider in (Settings → Integrations toggles at
        runtime; a same-name provider instance is replaced wholesale —
        a URL change is just a new instance)."""
        self.providers[prov.name] = prov

    def remove_provider(self, name: str) -> None:
        """Detach a provider AND drop its listing attributions — a spec
        the catalog once credited to it must not keep routing there."""
        self.providers.pop(name, None)
        self._listed = {
            k: v for k, v in self._listed.items() if v != name}

    def provider_for(self, spec: str) -> ChatProvider:
        """'zai:glm-5' routes on the prefix; a spec the last catalog
        listing attributed to a provider routes there; the rest fall
        to the metered gateway, then ollama for pre-gateway configs."""
        if ":" in spec:
            prefix = spec.split(":", 1)[0]
            if prefix in self.providers:
                return self.providers[prefix]
        if listed := self._listed.get(spec):
            return self.providers[listed]
        fallback = self.providers.get("gateway") \
            or self.providers.get("ollama")
        if fallback is None:
            raise KeyError(f"no provider can serve '{spec}'")
        return fallback

    # -- model catalog -----------------------------------------------------

    async def list_models(self) -> list[dict[str, Any]]:
        """All models across providers — merges live lists, annotates
        with cached capability rows."""
        out: list[dict[str, Any]] = []
        for name, prov in self.providers.items():
            try:
                models = await prov.list_models()
            except Exception as e:
                log.debug("%s list_models failed: %s", name, e)
                continue
            for mi in models:
                cached = self._get(mi.name)
                ctx = (cached.context_length if cached else None) \
                    or mi.context_length
                spec = f"{name}:{mi.name}" if name != "ollama" else mi.name
                self._listed[spec] = name
                out.append({
                    "name": spec,
                    "provider": name,
                    "context_length": ctx,
                    "supports_tools": mi.supports_tools,
                    "supports_vision": mi.supports_vision,
                    "parameter_size": mi.parameter_size,
                    "family": mi.family,
                    "free": mi.free,
                    "pricing": mi.pricing,
                    "pricing_status": mi.pricing_status,
                })
        return sorted(out, key=lambda m: m["name"])

    # -- capability lookups -------------------------------------------------

    def info(self, spec: str) -> ModelInfo | None:
        return self._get(spec)

    def context_limit(self, spec: str) -> int:
        mi = self._get(spec)
        return mi.context_length or DEFAULT_CONTEXT_LIMIT if mi else \
            DEFAULT_CONTEXT_LIMIT

    def supports_tools(self, spec: str) -> bool:
        mi = self._get(spec)
        return bool(mi and mi.supports_tools)

    def supports_vision(self, spec: str) -> bool:
        mi = self._get(spec)
        return bool(mi and mi.supports_vision)

    async def ensure(self, spec: str) -> ModelInfo | None:
        """Sync callers use the cache; the first caller per model fills
        it via /api/show (ollama) — never blocks the loop longer than
        the probe timeout."""
        if mi := self._get(spec):
            return mi
        async with self._lock:
            if mi := self._get(spec):  # raced filler won
                return mi
            prov = self.provider_for(spec)
            info = None
            if hasattr(prov, "show"):  # providers with a detail probe
                info = await self._fill_ollama(prov, spec)
            elif hasattr(prov, "info"):  # providers with a static
                # capability table (zai) — no probe needed
                info = prov.info(spec)  # type: ignore[attr-defined]
            if info is None:
                # daemon unreachable — cache briefly, NOT for CACHE_TTL,
                # so recovery is fast and supports_tools doesn't stay
                # pessimistically False for 10 minutes
                info = ModelInfo(
                    name=spec, provider=prov.name,
                    context_length=DEFAULT_CONTEXT_LIMIT,
                )
                info.family = "__stub__"
            self._cache[spec] = (info, time.monotonic())
            return info

    def _bare(self, spec: str) -> str:
        """'provider:model' → 'model' only when the prefix is a real
        provider — 'qwen3:8b' is an ollama NAME:TAG spec, and stripping
        it to '8b' would match every 8b model in the cache."""
        head, _, tail = spec.partition(":")
        return tail if head in self.providers else spec

    def _get(self, spec: str) -> ModelInfo | None:
        hit = self._cache.get(spec)
        if not hit:
            # 'zai:glm-5' may match a cached bare 'glm-5' (or the
            # reverse) — provider-prefix-aware, never tag-matching
            bare = self._bare(spec)
            hit = next(
                ((mi, ts) for k, (mi, ts) in self._cache.items()
                 if self._bare(k) == bare or k == spec),
                None,
            )
            if not hit:
                return None
        mi, ts = hit
        ttl = STUB_TTL if mi.family == "__stub__" else CACHE_TTL
        return mi if (time.monotonic() - ts) < ttl else None

    async def _fill_ollama(self, prov, spec: str) -> ModelInfo | None:
        show = await prov.show(spec)  # type: ignore[attr-defined]
        if not show:
            return None
        details = show.get("details") or {}
        model_info = show.get("model_info") or {}
        ctx = next(
            (v for k, v in model_info.items() if "context_length" in k.lower()),
            None,
        )
        caps = set(show.get("capabilities") or [])
        return ModelInfo(
            name=spec,
            provider="ollama",
            context_length=ctx,
            supports_tools="tools" in caps,
            supports_vision="vision" in caps,
            parameter_size=details.get("parameter_size", ""),
            family=details.get("family", ""),
            free=True,  # ollama = local, always free
        )
