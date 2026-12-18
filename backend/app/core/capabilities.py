# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Host capability flags — one place that answers "can this box do X?".

Two tiers:

  probe(config)          — fast, synchronous, safe at startup. Platform,
                           binaries on PATH (+ conventional install
                           prefixes), importable python modules, resolved
                           service URLs, key-configured booleans, data
                           dir/filesystem facts. No network.
  probe_services(config) — async, network. Actually dials the configured
                           endpoints (ollama, hub, labs, firebase
                           emulator, relay) with a short timeout and
                           reports reachability. Used by
                           GET /api/system/capabilities?live=1.

Nothing here returns secrets — "zai.api_key" is a boolean, never the
key. Consumers should read `app.state.capabilities` (cached at boot)
rather than re-probing; call probe() again to refresh.
"""

from __future__ import annotations

import asyncio
import importlib.util
import os
import platform
import shutil
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from . import endpoints
from .config import Config

# binary -> argv that prints a version. Presence = PATH hit OR one of
# the conventional prefixes below; version is best-effort (3s cap,
# parallel) because a missing --version flag must not fail the probe.
_VERSION_ARGV: dict[str, list[str]] = {
    "python3": ["--version"],
    "python": ["--version"],     # managers.py falls back to it
    "bash": ["--version"],       # sys:script:bash node language
    "conda": ["--version"],
    "mamba": ["--version"],
    "uv": ["--version"],
    "Rscript": ["--version"],
    "node": ["--version"],
    "npm": ["--version"],
    "git": ["--version"],
    "docker": ["--version"],
    "tmux": ["-V"],
    "brew": ["--version"],
    "apt-get": ["--version"],
    "dpkg-query": ["--version"],
    "runuser": ["--version"],
    "sudo": ["--version"],
}

# conventional homes for tools that install outside PATH — mirrors the
# prefixes managers.find_conda_exes already trusts (kept small: isfile
# checks only, no recursion)
_CONDA_PREFIXES = (
    "~/miniconda3", "~/anaconda3", "~/miniforge3", "~/mambaforge",
    "~/.miniconda3", "/opt/conda", "/opt/anaconda3", "/opt/miniconda3",
    "/opt/homebrew/anaconda3", "/opt/homebrew/miniconda3",
    "/usr/local/anaconda3", "/usr/local/miniconda3",
    # Windows installs land under %USERPROFILE% or ProgramData
    "~/Miniconda3", "~/Anaconda3", "~/Miniforge3", "~/mambaforge",
    "/c/Users/*/Miniconda3", "/c/ProgramData/miniconda3",
    "/c/ProgramData/anaconda3",
)

# modules the app hard-depends on (or degrades without). find_spec is
# import-free — a broken install still reports present, which is fine
# for a capability flag.
_MODULES = (
    "fastapi", "uvicorn", "pydantic", "httpx", "websockets",
    "cryptography", "watchfiles", "psutil", "clodius",
)


def _find_tool(name: str) -> str | None:
    # Windows: accept name.exe as well (shutil.which often needs the ext)
    if found := shutil.which(name):
        return found
    if sys.platform == "win32" and not name.lower().endswith(".exe"):
        if found := shutil.which(name + ".exe"):
            return found
    if name in ("conda", "mamba"):
        for prefix in _CONDA_PREFIXES:
            root = Path(prefix).expanduser()
            for rel in ("bin", "Scripts", "condabin"):
                for candidate in (root / rel / name, root / rel / f"{name}.exe"):
                    if candidate.is_file():
                        return str(candidate)
    if name == "runuser" and os.access("/usr/sbin/runuser", os.X_OK):
        return "/usr/sbin/runuser"
    return None


def _version(path: str, argv: list[str]) -> str | None:
    try:
        r = subprocess.run([path, *argv], capture_output=True, timeout=3)
        line = (r.stdout or r.stderr).decode(errors="replace") \
            .splitlines()[0].strip()
        return line[:80] or None
    except (OSError, subprocess.TimeoutExpired, IndexError):
        return None


def _tools() -> dict[str, dict[str, Any]]:
    paths = {name: _find_tool(name) for name in _VERSION_ARGV}
    with ThreadPoolExecutor(max_workers=8) as pool:
        versions = {
            name: f
            for name, f in (
                (name, pool.submit(_version, paths[name], _VERSION_ARGV[name]))
                for name in paths if paths[name]
            )
        }
        return {
            name: {
                "present": paths[name] is not None,
                "path": paths[name],
                "version": (versions[name].result() if name in versions
                            else None),
            }
            for name in _VERSION_ARGV
        }


def _spec_present(m: str) -> bool:
    # find_spec raises ValueError for an already-imported module with
    # __spec__=None — the norm under Nuitka — so "imported" counts as
    # present before asking the finder
    if m in sys.modules:
        return True
    try:
        return importlib.util.find_spec(m) is not None
    except (ImportError, ValueError):
        return False


def _modules() -> dict[str, bool]:
    return {m: _spec_present(m) for m in _MODULES}


def _frontend_dir() -> str | None:
    """Same lookup order as __main__.serve: env > repo checkout's
    frontend/dist. Compiled-binary anchors are omitted — inside the
    running app `__file__` already sits next to the shipped frontend
    when Nuitka copies it."""
    if env := os.environ.get("SORCERY_FRONTEND_DIR"):
        return env if Path(env).is_dir() else None
    repo = Path(__file__).resolve().parents[3] / "frontend" / "dist"
    if (repo / "index.html").is_file():
        return str(repo)
    # compiled layout: <bindir>/frontend next to the binary
    exe_dir = Path(sys.argv[0]).resolve().parent
    cand = exe_dir / "frontend"
    if (cand / "index.html").is_file():
        return str(cand)
    return None


def probe(config: Any = None) -> dict[str, Any]:
    """Full static snapshot. Safe under pytest — no network, no writes."""
    if config is None:
        config = Config()
    ep = endpoints.resolve(config)
    data_dir = config.data_dir if isinstance(config, Config) else None
    return {
        "env": ep.env,
        "platform": {
            "os": platform.system().lower(),
            "arch": platform.machine(),
            "python": platform.python_version(),
            "desktop": bool(os.environ.get("SORCERY_DESKTOP")),
            "euid0": hasattr(os, "geteuid") and os.geteuid() == 0,
            "frozen": bool(getattr(sys, "frozen", False)),
        },
        "tools": _tools(),
        "modules": _modules(),
        "services": {
            "ollama": {"url": ep.ollama_url},
            "vllm": {"url": ep.vllm_url},
            "hub": {"candidates": ep.hub_candidates()},
            "labs": {"url": ep.labs_url},
            "labs_api": {
                "url": ep.labs_api(),
                "skills_catalog": (f"{ep.labs_api()}/api/hub/skills"
                                   if ep.labs_api() else None),
            },
            "relay": {
                "url": ep.relay_url,
                "configured": ep.relay_url is not None,
            },
            "zai": {
                "url": ep.zai_base_url,
                "api_key": bool(
                    os.environ.get("SORCERY_ZAI_API_KEY")
                    or os.environ.get("ZAI_API_KEY")),
            },
            "gateway": {
                "url": ep.gateway_url,
                "configured": ep.gateway_url is not None,
                "api_key": bool(
                    os.environ.get("SORCERY_GW_API_KEY")
                    or os.environ.get("SORCERY_GATEWAY_API_KEY")),
            },
            "web_search": {"url": ep.web_search_url},
            "pypi": {"url": ep.pypi_url},
            "firebase": {
                "auth_emulator": bool(
                    os.environ.get("SORCERY_FIREBASE_AUTH_EMULATOR_HOST")),
                "functions_emulator": bool(
                    os.environ.get("SORCERY_FUNCTIONS_EMULATOR_HOST")
                    or os.environ.get("SORCERY_FUNCTIONS_URL")),
                "project": bool(os.environ.get("SORCERY_FIREBASE_PROJECT")),
            },
            "hub_ingest": {
                "url": ep.hub_ingest(),
                "key_configured": ep.hub_ingest_key is not None,
            },
        },
        "files": {
            "data_dir": str(data_dir) if data_dir else None,
            "data_dir_writable": bool(
                data_dir and data_dir.exists()
                and os.access(data_dir, os.W_OK)) if data_dir else None,
            "config_file": str(config.path)
                if isinstance(config, Config) else None,
            "config_file_present": config.path.exists()
                if isinstance(config, Config) else None,
            "frontend_dir": _frontend_dir(),
        },
    }


async def _get(client: Any, url: str) -> bool:
    try:
        return (await client.get(url)).status_code < 500
    except Exception:
        return False


async def probe_services(config: Any = None,
                         timeout: float = 2.0) -> dict[str, Any]:
    """Live reachability for every configured service — parallel, so the
    whole probe costs ~`timeout` not N×timeout. Never raises."""
    import httpx

    ep = endpoints.resolve(config)
    checks: dict[str, Any] = {}
    async with httpx.AsyncClient(timeout=timeout) as client:
        if os.environ.get("SORCERY_OLLAMA") == "1":
            checks["ollama"] = _get(client, f"{ep.ollama_url}/")
        if os.environ.get("SORCERY_VLLM") == "1":
            checks["vllm"] = _get(client, f"{ep.vllm_url}/health")
        for i, base in enumerate(ep.hub_candidates()):
            checks[f"hub[{i}]"] = _get(client, f"{base}/healthz")
        if ep.labs_url:
            checks["labs"] = _get(client, f"{ep.labs_url}/")
        if ep.gateway_url:
            checks["gateway"] = _get(client, f"{ep.gateway_url}/health")
        if auth_emu := os.environ.get("SORCERY_FIREBASE_AUTH_EMULATOR_HOST"):
            checks["firebase_auth_emulator"] = _get(
                client, f"http://{auth_emu}/")
        # firestore/storage are no longer dialed directly — the functions
        # endpoint is the only firebase data surface
        if fn_url := os.environ.get("SORCERY_FUNCTIONS_URL"):
            checks["functions"] = _get(client, fn_url)
        elif fn_emu := os.environ.get("SORCERY_FUNCTIONS_EMULATOR_HOST"):
            checks["functions_emulator"] = _get(client, f"http://{fn_emu}/")
        results = await asyncio.gather(*checks.values(),
                                       return_exceptions=True)
    out = {name: (r is True) for name, r in zip(checks, results)}
    # relay speaks WS — a TCP connect is enough to prove the port is up
    if ep.relay_url and "://" in ep.relay_url:
        authority = ep.relay_url.partition("://")[2].split("/")[0]
        host, _, port_s = authority.partition(":")
        try:
            _, w = await asyncio.wait_for(
                asyncio.open_connection(
                    host, int(port_s) if port_s else 80), timeout)
            w.close()
            out["relay"] = True
        except Exception:
            out["relay"] = False
    return out
