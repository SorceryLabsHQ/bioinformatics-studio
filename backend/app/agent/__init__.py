# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""app.agent — the agentic layer.

    prompts/    all model-facing text (.md/.json) — data, imported
    providers/  chat-model backends (ollama today); stream() protocol
    catalog/    the db_query store registry (nodes|runs|state|graph|
                memory|knowledge|bio)
    tools/      the consolidated dispatch surface + op classes
    gate.py     permission ladder, deny rules, grants — read per-call
    context.py  L0-L4 prompt composition (system+instructions+skills+
                session)
    loop.py     AgentRunner — turn loop, streaming, guardrails
                (step cap, doom steering on mutations, token budget)
    memory.py / knowledge.py / graph.py    the agent's knowledge stores
    skills.py   SKILL.md discovery        review.py   edit snapshots
    tasks.py    background tasks + subagent sessions
    compaction.py   context-window management (prune + collapse)
    retry.py    transient-failure retry
"""

import os
from pathlib import Path

from .loop import AgentRunner
from .providers import (
    GatewayProvider, ModelRegistry, OllamaProvider, VLLMProvider,
    ZaiProvider,
)
from .providers.gateway import KEY_REF as GATEWAY_KEY_REF
from .providers.zai import KEY_REF as ZAI_KEY_REF


def build_runner(secrets=None, data_dir=None) -> AgentRunner:
    """One runner per app process — providers + the live capability
    registry it consults per turn.

    `secrets` is the app's SecretService when present: providers
    resolve their key fetch-at-use ('gateway:api_key' key_ref) so a
    rotated key takes effect without a restart. Env
    (SORCERY_GW_API_KEY) is the deployment default when no secret is
    stored.

    Cloud chat inference routes through the billing gateway — direct
    ZaiProvider() calls bypass metering, so it stays commented out.
    OllamaProvider is direct too, but local inference costs nothing —
    it's the free plan's usable catalog. Re-enable zai to talk to that
    provider directly (unmetered)."""
    def _gw_key(uid: str | None = None) -> str | None:
        """Billing-identity key resolution — the turn's local user id
        picks 'gateway:api_key:u:<uid>' (minted at Firebase login).
        Tri-state: key string = bill that account; "" = the account is
        billing-linked (uid marker exists) but its mint failed → fail
        closed, never bill the deployment key's owner; None = plain
        local account → deployment-scope key."""
        if uid:
            try:
                return secrets.resolve(f"{GATEWAY_KEY_REF}:u:{uid}")
            except Exception:
                pass
            try:
                secrets.resolve(f"{GATEWAY_KEY_REF}_uid:u:{uid}")
                return ""
            except Exception:
                pass
        try:
            return secrets.resolve(GATEWAY_KEY_REF)
        except Exception:
            return None

    gateway = GatewayProvider(
        key_resolver=((lambda: _gw_key()) if secrets else None),
        user_key_resolver=(_gw_key if secrets else None),
    )
    # zai = ZaiProvider(
    #     key_resolver=(
    #         (lambda: secrets.resolve(ZAI_KEY_REF)) if secrets else None
    #     )
    # )
    # the local ollama daemon is opt-in (SORCERY_OLLAMA=1) — shipped
    # default is off: models come from the gateway catalog, and an
    # absent daemon's failed probes are noise, not a catalog
    from ..core import endpoints
    from ..core.config import feature_enabled

    providers = []
    if feature_enabled("gateway", default=True, env_var="SORCERY_GATEWAY"):
        providers.append(gateway)
    if feature_enabled("ollama", default=False, env_var="SORCERY_OLLAMA"):
        providers.append(OllamaProvider())
    # vllm is opt-in the same way — Settings → Integrations can also
    # hot-attach it on the live registry without a restart
    if feature_enabled("vllm", default=False, env_var="SORCERY_VLLM"):
        providers.append(VLLMProvider())
    registry = ModelRegistry(providers=providers)
    # off-path capture is opt-in (features.chat_capture / SORCERY_CAPTURE_CHAT)
    from .capture import ChatCapture
    capture = ChatCapture(
        endpoints.resolve().gateway_url or "",
        (_gw_key if secrets else None),
        Path(data_dir) if data_dir else Path("data"))
    return AgentRunner(registry, capture=capture)


__all__ = [
    "AgentRunner",
    "ModelRegistry",
    "GatewayProvider",
    "OllamaProvider",
    "VLLMProvider",
    "ZaiProvider",
    "build_runner",
]
