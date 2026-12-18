# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Integrations routes — connect the local model services the
workspace can talk to.

Settings → Integrations is the surface; this is the wiring. Each
integration is a named external service (an Ollama daemon, a vLLM
server) with three knobs:

  url      — where the service lives (endpoints.<name>_url in
             config.json; env vars still win per endpoints.resolve)
  enabled  — whether the agent registry carries its provider
             (features.<name> in config.json)
  reachable / models — a live probe, so the UI can show connected
             state and what's installed

Toggling one writes config.json AND hot-swaps the live registry — a
connected provider's models reach the chat picker on the next
catalog refresh, no restart needed. Env-pinned flags report
env_override so the UI can say why a toggle didn't stick.
"""

from __future__ import annotations

import os
from typing import Any, Callable

import httpx
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from ...agent.providers.ollama import OllamaProvider
from ...agent.providers.vllm import VLLMProvider
from ...core import endpoints
from ...core.config import Config, feature_enabled
from ...deps import require_auth

router = APIRouter(prefix="/api/integrations", tags=["integrations"])

# id → (endpoint field, feature env var, default url, blurb, provider ctor)
_SPECS: dict[str, tuple[str, str, str, str, Callable[..., Any]]] = {
    "ollama": (
        "ollama_url", "SORCERY_OLLAMA", "http://127.0.0.1:11434",
        "Local models via the Ollama daemon.",
        OllamaProvider,
    ),
    "vllm": (
        "vllm_url", "SORCERY_VLLM", "http://127.0.0.1:8000",
        "Self-hosted OpenAI-compatible inference (vllm serve).",
        VLLMProvider,
    ),
}

PROBE_TIMEOUT = 2.5


async def _probe(integration_id: str, url: str) -> dict[str, Any]:
    """Reachability + installed-model names. Never raises — a dead
    service is a normal state, not a request failure."""
    out: dict[str, Any] = {"reachable": False, "models": []}
    if not url:
        return out
    try:
        async with httpx.AsyncClient(timeout=PROBE_TIMEOUT) as client:
            if integration_id == "ollama":
                if (await client.get(f"{url}/")).status_code != 200:
                    return out
                try:
                    r = await client.get(f"{url}/api/tags")
                    # /api/tags carries no context length — num_ctx is a
                    # per-model launch param, not a list field
                    names = sorted(
                        m.get("name", "")
                        for m in r.json().get("models", [])
                        if m.get("name"))
                    out["models"] = [
                        {"name": n, "context_length": None}
                        for n in names]
                except Exception:
                    pass
            else:
                api = url.rstrip("/")
                api = api if api.endswith("/v1") else f"{api}/v1"
                r = await client.get(f"{api}/models")
                if r.status_code != 200:
                    out["error"] = f"HTTP {r.status_code}"
                    return out
                models = [
                    {"name": m.get("id", ""),
                     "context_length": m.get("max_model_len")}
                    for m in r.json().get("data", [])
                    if m.get("id")]
                models.sort(key=lambda m: m["name"])
                out["models"] = models
            out["reachable"] = True
    except Exception:
        pass
    return out


def _row(request: Request, integration_id: str,
         probe: dict[str, Any]) -> dict[str, Any]:
    field, env_var, default_url, blurb, _ = _SPECS[integration_id]
    cfg = request.app.state.config
    ep = endpoints.resolve(cfg)
    return {
        "id": integration_id,
        "label": {"ollama": "Ollama", "vllm": "vLLM"}[integration_id],
        "blurb": blurb,
        "url": getattr(ep, field),
        "default_url": default_url,
        "enabled": feature_enabled(
            integration_id, default=False, env_var=env_var, config=cfg),
        "env_override": env_var in os.environ,
        **probe,
    }


@router.get("")
async def list_integrations(request: Request) -> dict[str, Any]:
    require_auth(request)
    ep = endpoints.resolve(request.app.state.config)
    rows = []
    for integration_id, (field, *_rest) in _SPECS.items():
        probe = await _probe(integration_id, getattr(ep, field) or "")
        rows.append(_row(request, integration_id, probe))
    return {"integrations": rows}


class IntegrationBody(BaseModel):
    url: str | None = None
    enabled: bool | None = None


@router.put("/{integration_id}")
async def update_integration(
    request: Request, integration_id: str, body: IntegrationBody,
) -> dict[str, Any]:
    require_auth(request)
    spec = _SPECS.get(integration_id)
    if spec is None:
        raise HTTPException(404, f"unknown integration: {integration_id}")
    field, env_var, _default, _blurb, ctor = spec
    cfg: Config = request.app.state.config

    url = body.url.strip() if body.url else None
    if url is not None:
        if url and not url.startswith(("http://", "https://")):
            raise HTTPException(422, "url must be a full http(s) URL")
        # empty string = back to the profile default — stored null is a
        # deliberate "no URL", not 'unset key'
        cfg.patch_nested("endpoints", field, url or None)

    if body.enabled is not None:
        cfg.patch_nested("features", integration_id, body.enabled)

    # hot-swap the live registry — the provider instance carries the
    # URL it was built with, so a url change rebuilds it either way
    registry = request.app.state.agent_runner.registry
    if body.enabled is False:
        registry.remove_provider(integration_id)
    elif body.enabled is True or (url is not None and feature_enabled(
            integration_id, default=False, env_var=env_var, config=cfg)):
        resolved = endpoints.resolve(cfg)
        registry.add_provider(ctor(base_url=getattr(resolved, field)))

    probe = await _probe(
        integration_id,
        getattr(endpoints.resolve(cfg), field) or "")
    return _row(request, integration_id, probe)
