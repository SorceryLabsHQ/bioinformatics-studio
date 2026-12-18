# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Central endpoint configuration — every external service the app talks to.

Resolution order per field (highest wins):
  1. environment variable          (e.g. SORCERY_HUB_URL, ZAI_BASE_URL)
  2. config.json                   "endpoints": {"<field>": "..."} plus the
                                   legacy flat keys ("hub.url", "labs_url")
  3. profile default               from the SORCERY_ENV profile

Profiles (SORCERY_ENV env, or config.json "env"):
  production — real services. relay_url defaults to None on purpose: the
             production relay domain is deployment-owned (sorcery-infra
             envs), so enabling remote access without a configured relay
             fails loudly instead of silently dialing loopback.
  testing    — every default points at loopback (local hub sidecar :8091,
             Labs dev :3000, relay :9200, Ollama :11434). Aliases:
             test / dev / development / local. Auto-engages under pytest
             so unit tests can never dial production services by default.

Callers with app context should pass the shared Config (resolve(config));
standalone callers (agent tools, providers) call resolve() with no args,
which loads config.json itself. Nothing is cached — env vars and the
config file are read on every call, so tests can monkeypatch freely.
"""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass, field
from typing import Any

from .config import Config

PRODUCTION = "production"
TESTING = "testing"

_ALIASES = {
    "production": PRODUCTION, "prod": PRODUCTION,
    "testing": TESTING, "test": TESTING,
    "dev": TESTING, "development": TESTING, "local": TESTING,
}

# field -> profile defaults. Any field not listed defaults to None.
PROFILES: dict[str, dict[str, Any]] = {
    PRODUCTION: {
        "hub_url": "https://hub.sorcery-labs.com",
        "hub_local_url": "http://127.0.0.1:8091",
        "labs_url": "https://www.sorcery-labs.com",
        "labs_public_url": None,   # browser-facing; falls back to labs_url
        "labs_api_url": None,      # ingest-key /api/hub/*; falls back to labs
        "relay_url": None,
        "relay_public_url": None,  # device-facing (QR/link); falls back
        "ollama_url": "http://127.0.0.1:11434",
        "vllm_url": "http://127.0.0.1:8000",
        "zai_base_url": "https://api.z.ai/api/paas/v4",
        "gateway_url": None,   # production deploy sets it; no baked-in host
        "rune_url": None,      # runbook recommender — deployment-owned;
                               #  in prod the gateway proxies it, not a host
        "web_search_url": "https://duckduckgo.com/html/?q={q}",
        "pypi_url": "https://pypi.org",
        "cors_origins": ("http://localhost:5173",),
        "studio_port": 8899,
        "hub_ingest_url": None,   # derived from labs_api_url
        "hub_ingest_key": None,   # no credential ships in source
    },
    TESTING: {
        "hub_url": "http://127.0.0.1:8091",
        "hub_local_url": "http://127.0.0.1:8091",
        "labs_url": "http://localhost:3000",
        "labs_public_url": None,
        "labs_api_url": None,
        "relay_url": "ws://localhost:9200",
        "relay_public_url": None,
        "ollama_url": "http://127.0.0.1:11434",
        "vllm_url": "http://127.0.0.1:8000",
        "zai_base_url": "https://api.z.ai/api/paas/v4",
        "gateway_url": "http://127.0.0.1:9100",
        # null → derived as {gateway_url}/v1/rune (see resolve()). Never
        # hardcode :8300 here — Studio always goes through the gateway.
        "rune_url": None,
        "web_search_url": "https://duckduckgo.com/html/?q={q}",
        "pypi_url": "https://pypi.org",
        "cors_origins": ("http://localhost:5173",),
        "studio_port": 8899,
        "hub_ingest_url": None,
        "hub_ingest_key": None,
    },
}

# field -> env vars consulted in order
_ENV_VARS: dict[str, tuple[str, ...]] = {
    "hub_url": ("SORCERY_HUB_URL",),
    "hub_local_url": ("SORCERY_HUB_LOCAL_URL",),
    "hub_ingest_url": ("SORCERY_HUB_INGEST_URL",),
    "hub_ingest_key": ("SORCERY_INGEST_KEY",),
    "labs_url": ("SORCERY_LABS_URL",),
    "labs_public_url": ("SORCERY_LABS_PUBLIC_URL",),
    "labs_api_url": ("SORCERY_LABS_API_URL",),
    "relay_url": ("SORCERY_RELAY_URL",),
    "relay_public_url": ("SORCERY_RELAY_PUBLIC_URL",),
    "ollama_url": ("SORCERY_OLLAMA_URL", "OLLAMA_BASE_URL"),
    "vllm_url": ("SORCERY_VLLM_URL", "VLLM_BASE_URL"),
    "zai_base_url": ("SORCERY_ZAI_BASE_URL", "ZAI_BASE_URL"),
    "gateway_url": ("SORCERY_GATEWAY_URL", "SORCERY_GW_URL"),
    "rune_url": ("SORCERY_RUNE_URL",),
    "web_search_url": ("SORCERY_WEB_SEARCH_URL",),
    "pypi_url": ("SORCERY_PYPI_URL",),
    "cors_origins": ("SORCERY_CORS_ORIGINS",),
    "studio_port": ("SORCERY_PORT",),
}

# field -> legacy flat config.json keys honored before the profile default
_LEGACY_KEYS: dict[str, tuple[str, ...]] = {
    "hub_url": ("hub.url",),
    "labs_url": ("labs_url",),
}


@dataclass(frozen=True)
class Endpoints:
    env: str
    hub_url: str | None
    hub_local_url: str | None
    hub_ingest_url: str | None
    hub_ingest_key: str | None
    labs_url: str | None
    labs_public_url: str | None
    labs_api_url: str | None
    relay_url: str | None
    relay_public_url: str | None
    ollama_url: str
    vllm_url: str
    zai_base_url: str
    gateway_url: str | None
    rune_url: str | None
    web_search_url: str
    pypi_url: str
    cors_origins: tuple[str, ...]
    studio_port: int
    # names of fields resolved from env/config rather than the profile —
    # callers distinguish "operator set this" from "default"
    explicit: frozenset[str] = field(default_factory=frozenset)

    def hub_candidates(self) -> list[str]:
        """Hub base URLs in try order. An explicit hub_url (env/config)
        wins outright — an operator pinning the registry doesn't want a
        silent fallback to a second service. Otherwise the profile's
        local sidecar trails the primary as a transport-failure fallback."""
        if "hub_url" in self.explicit:
            return [self.hub_url] if self.hub_url else []
        out = [u for u in (self.hub_url, self.hub_local_url) if u]
        return list(dict.fromkeys(out))

    def labs_api(self) -> str | None:
        """Base for the ingest-key `/api/hub/*` surface — the skills
        catalog, runbook downloads and the knowledge-graph sync. Labs
        serves these; hub_url is the pack registry and would 404."""
        return self.labs_api_url or self.labs_url

    def hub_ingest(self) -> str | None:
        """Knowledge-graph ingest endpoint — explicit override, else
        derived from the Labs API base."""
        if self.hub_ingest_url:
            return self.hub_ingest_url
        base = self.labs_api()
        return f"{base}/api/hub/knowledge-graph" if base else None

    def auth_headers(self) -> dict[str, str]:
        """Hub ingest auth — empty dict when no key is configured. Never
        a baked-in credential: a missing key means 'don't send auth',
        not 'send a published one'."""
        return {"authorization": f"Bearer {self.hub_ingest_key}"} \
            if self.hub_ingest_key else {}


def _cget(config: Any, key: str) -> Any:
    """Dotted-key lookup — "hub.url" reads {"hub": {"url": ...}} — with
    a flat-key fallback so a literal "hub.url" key still works."""
    if config is None:
        return None

    def _get(c: Any, k: str) -> Any:
        if isinstance(c, dict):
            return c.get(k)
        return c.get(k) if hasattr(c, "get") else None

    if (flat := _get(config, key)) is not None:
        return flat
    cur: Any = config
    for part in key.split("."):
        cur = _get(cur, part)
        if cur is None:
            return None
    return cur


def env_name(config: Any = None) -> str:
    v = (os.environ.get("SORCERY_ENV") or "").strip().lower()
    if not v and config is not None:
        v = str(_cget(config, "env") or "").strip().lower()
    if not v and "pytest" in sys.modules:
        return TESTING
    # zero-config runs a dev box, not a deployment — production must be
    # opted into explicitly (release scripts set SORCERY_ENV=production)
    if not v:
        return TESTING
    try:
        return _ALIASES[v]
    except KeyError:
        raise ValueError(
            f"unknown SORCERY_ENV {v!r} — expected one of "
            f"{sorted(_ALIASES)}")


def resolve(config: Any = None) -> Endpoints:
    """Build the effective endpoint set. `config` is the shared Config
    (or a plain dict in tests); when omitted, config.json is loaded."""
    if config is None:
        config = Config()
    name = env_name(config)
    defaults = PROFILES[name]
    ep_map = _cget(config, "endpoints") or {}
    if not isinstance(ep_map, dict):
        ep_map = {}

    values: dict[str, Any] = {"env": name}
    explicit: set[str] = set()
    for field_name in PROFILES[name]:
        v = None
        provided = False
        for env_var in _ENV_VARS.get(field_name, ()):
            # blank env vars are unset (shells can't express null); a
            # non-empty value, even "null", is a provided value
            if env := os.environ.get(env_var):
                v = env
                provided = True
                break
        if not provided and field_name in ep_map:
            # key present — explicit null/"" is a deliberate DISABLE,
            # not 'use the profile default'
            v = ep_map[field_name]
            provided = True
        if not provided:
            for legacy in _LEGACY_KEYS.get(field_name, ()):
                if lv := _cget(config, legacy):
                    v = lv
                    provided = True
                    break
        if provided:
            explicit.add(field_name)
        else:
            v = defaults[field_name]
        values[field_name] = v

    # public (browser/device-facing) URLs default to the internal ones —
    # in a container mesh the internal name (sorcery-labs:3000) is
    # unreachable from a browser, so deployments set *_PUBLIC_URL to the
    # host-published address
    for internal, public in (("labs_url", "labs_public_url"),
                             ("relay_url", "relay_public_url")):
        if values[public] is None:
            values[public] = values[internal]

    # the ingest-key API surface (/api/hub/skills, /api/hub/runbook,
    # /api/hub/knowledge-graph) is served by the Labs app — NOT the
    # extension-hub pack registry that hub_url points at. Same host as
    # Labs unless a deployment splits the API onto its own origin.
    if values["labs_api_url"] is None:
        values["labs_api_url"] = values["labs_url"]

    # RUNE always rides llm-gateway when a gateway_url is known, unless
    # the operator explicitly set SORCERY_RUNE_URL (env — escape hatch
    # for offline RUNE smoke). Config-file rune_url=null derives from
    # gateway so changing gateway_url alone retargets RUNE.
    if values.get("gateway_url") and not os.environ.get("SORCERY_RUNE_URL"):
        values["rune_url"] = f"{str(values['gateway_url']).rstrip('/')}/v1/rune"
    elif values["rune_url"] is None and values.get("gateway_url"):
        values["rune_url"] = f"{str(values['gateway_url']).rstrip('/')}/v1/rune"


    # normalize shapes
    if isinstance(values["cors_origins"], str):
        values["cors_origins"] = tuple(
            o.strip() for o in values["cors_origins"].split(",") if o.strip())
    else:
        values["cors_origins"] = tuple(values["cors_origins"] or ())
    # SORCERY_PORT=0 means 'OS picks' — not a candidate port to dial
    try:
        port = int(values["studio_port"] or 0)
    except (TypeError, ValueError):
        port = 0
    values["studio_port"] = port or int(defaults["studio_port"])
    for url_field in ("hub_url", "hub_local_url", "labs_url",
                      "labs_public_url", "labs_api_url", "relay_url",
                      "relay_public_url", "ollama_url", "vllm_url",
                      "zai_base_url",
                      "gateway_url", "rune_url", "pypi_url", "hub_ingest_url"):
        v = values[url_field]
        if v is None:
            continue
        if not isinstance(v, str):
            raise ValueError(
                f"endpoints.{url_field} must be a URL string or null, "
                f"got {type(v).__name__}")
        # rune_url may include a path (/v1/rune) — only strip trailing slash
        values[url_field] = v.strip().rstrip("/") or None

    return Endpoints(explicit=frozenset(explicit), **values)


def profile_default(env: str, field_name: str) -> Any:
    """Raw profile default for one field — for callers that must compare
    against 'the other profile' (e.g. emulated firebase → testing labs)."""
    return PROFILES[_ALIASES[env]][field_name]
