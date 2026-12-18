# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""endpoints resolution — profile defaults, env override, config.json,
explicitness tracking, and candidate lists."""

import os

import pytest

from app.core import endpoints


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    for var in (
        "SORCERY_ENV", "SORCERY_HUB_URL", "SORCERY_HUB_LOCAL_URL",
        "SORCERY_HUB_INGEST_URL", "SORCERY_INGEST_KEY", "SORCERY_LABS_URL",
        "SORCERY_LABS_API_URL",
        "SORCERY_RELAY_URL", "SORCERY_OLLAMA_URL", "OLLAMA_BASE_URL",
        "SORCERY_ZAI_BASE_URL", "ZAI_BASE_URL", "SORCERY_WEB_SEARCH_URL",
        "SORCERY_PYPI_URL", "SORCERY_CORS_ORIGINS", "SORCERY_PORT",
    ):
        monkeypatch.delenv(var, raising=False)


def test_under_pytest_defaults_to_testing():
    ep = endpoints.resolve({})
    assert ep.env == "testing"
    assert ep.hub_url == "http://127.0.0.1:8091"
    assert ep.labs_url == "http://localhost:3000"
    assert ep.relay_url == "ws://localhost:9200"
    assert ep.ollama_url == "http://127.0.0.1:11434"


def test_production_profile():
    monkeypatch = pytest.MonkeyPatch.context()
    with monkeypatch as m:
        m.setenv("SORCERY_ENV", "production")
        ep = endpoints.resolve({})
    assert ep.env == "production"
    assert ep.hub_url == "https://hub.sorcery-labs.com"
    assert ep.labs_url == "https://www.sorcery-labs.com"
    # no baked-in relay or credential in production
    assert ep.relay_url is None
    assert ep.hub_ingest_key is None
    assert ep.auth_headers() == {}


def test_env_var_beats_config_and_profile(monkeypatch):
    monkeypatch.setenv("SORCERY_HUB_URL", "https://hub.example.test/")
    ep = endpoints.resolve({"endpoints": {"hub_url": "http://ignored"}})
    assert ep.hub_url == "https://hub.example.test"  # trailing slash stripped
    assert "hub_url" in ep.explicit


def test_config_map_and_legacy_keys():
    ep = endpoints.resolve({"endpoints": {"relay_url": "wss://r.test"}})
    assert ep.relay_url == "wss://r.test"
    ep = endpoints.resolve({"labs_url": "https://labs.legacy.test"})
    assert ep.labs_url == "https://labs.legacy.test"
    assert "labs_url" in ep.explicit


def test_config_env_selects_profile():
    ep = endpoints.resolve({"env": "production"})
    assert ep.env == "production"
    ep = endpoints.resolve({"env": "dev"})
    assert ep.env == "testing"


def test_unknown_env_raises(monkeypatch):
    monkeypatch.setenv("SORCERY_ENV", "staging-ish")
    with pytest.raises(ValueError, match="SORCERY_ENV"):
        endpoints.resolve({})


def test_hub_candidates():
    # profile default → primary + local sidecar fallback
    with pytest.MonkeyPatch.context() as m:
        m.setenv("SORCERY_ENV", "production")
        ep = endpoints.resolve({})
        assert ep.hub_candidates() == [
            "https://hub.sorcery-labs.com", "http://127.0.0.1:8091"]
    # explicit hub_url wins outright — no silent fallback
    ep = endpoints.resolve({"endpoints": {"hub_url": "https://only.hub"}})
    assert ep.hub_candidates() == ["https://only.hub"]
    # testing: hub_url == hub_local_url → deduped
    ep = endpoints.resolve({})
    assert ep.hub_candidates() == ["http://127.0.0.1:8091"]


def test_hub_ingest_derivation_and_key(monkeypatch):
    # the ingest-key surface lives on Labs, not the pack registry
    ep = endpoints.resolve({})
    assert ep.hub_ingest() == "http://localhost:3000/api/hub/knowledge-graph"
    ep = endpoints.resolve(
        {"endpoints": {"hub_ingest_url": "https://ingest.test/x",
                       "hub_ingest_key": "k1"}})
    assert ep.hub_ingest() == "https://ingest.test/x"
    assert ep.auth_headers() == {"authorization": "Bearer k1"}
    monkeypatch.setenv("SORCERY_INGEST_KEY", "envkey")
    ep = endpoints.resolve({})
    assert ep.auth_headers() == {"authorization": "Bearer envkey"}


def test_labs_api_base_defaults_to_labs_not_hub(monkeypatch):
    ep = endpoints.resolve({})
    assert ep.labs_api() == "http://localhost:3000"
    assert ep.labs_api() != ep.hub_url
    with pytest.MonkeyPatch.context() as m:
        m.setenv("SORCERY_ENV", "production")
        ep = endpoints.resolve({})
        assert ep.labs_api() == "https://www.sorcery-labs.com"
        assert ep.hub_ingest() == (
            "https://www.sorcery-labs.com/api/hub/knowledge-graph")


def test_labs_api_base_can_split_from_labs_url(monkeypatch):
    monkeypatch.setenv("SORCERY_LABS_API_URL", "https://api.labs.test/")
    ep = endpoints.resolve({"endpoints": {"labs_url": "https://labs.test"}})
    assert ep.labs_api() == "https://api.labs.test"   # trailing slash stripped
    assert ep.labs_url == "https://labs.test"
    monkeypatch.delenv("SORCERY_LABS_API_URL")
    ep = endpoints.resolve({"endpoints": {"labs_api_url": "https://cfg.test"}})
    assert ep.labs_api() == "https://cfg.test"
    assert "labs_api_url" in ep.explicit


def test_cors_origins_env_csv(monkeypatch):
    monkeypatch.setenv("SORCERY_CORS_ORIGINS", "http://a.test, http://b.test ")
    ep = endpoints.resolve({})
    assert ep.cors_origins == ("http://a.test", "http://b.test")


def test_studio_port_zero_means_ephemeral(monkeypatch):
    monkeypatch.setenv("SORCERY_PORT", "0")
    assert endpoints.resolve({}).studio_port == 8899
    monkeypatch.setenv("SORCERY_PORT", "1234")
    assert endpoints.resolve({}).studio_port == 1234

def test_zip_stream_skips_symlink_escape(tmp_path):
    """P4 regression: a symlink inside a zipped folder must not embed
    the outside target's bytes, and a dangling link must not abort
    the stream."""
    import io, zipfile
    from app.routes.files.files_router import _zip_stream
    root = tmp_path / "ws"
    root.mkdir()
    (root / "real.txt").write_text("real-bytes")
    outside = tmp_path / "secret.txt"
    outside.write_text("secret-outside-bytes")
    (root / "escape.txt").symlink_to(outside)
    (root / "dangling.txt").symlink_to(tmp_path / "does-not-exist")
    (root / "dirlink").symlink_to(tmp_path)

    blob = b"".join(_zip_stream(root))
    zf = zipfile.ZipFile(io.BytesIO(blob))
    names = zf.namelist()
    assert "ws/real.txt" in names
    assert zf.read("ws/real.txt") == b"real-bytes"
    # no member carries the outside target's bytes under any name
    assert all(b"secret-outside-bytes" not in zf.read(n) for n in names)
    assert not any("escape" in n or "dangling" in n or "dirlink" in n
                   for n in names)

def test_spatial_interpreter_demoted(monkeypatch):
    """P2 regression: conversion interpreters come from user-controlled
    env paths — they must never execute as the backend uid when the
    user is OS-bound."""
    from types import SimpleNamespace as NS
    from app.routes import spatial as sp

    calls = []
    def fake_demote(argv, runas, cwd=None):
        calls.append((list(argv), runas, cwd))
        return list(argv)
    monkeypatch.setattr(sp, "demote_exec", fake_demote)

    user = NS(os_username="bounduser")
    out = sp._demoted(["/evil/env/bin/python", "-c", "x"], user, cwd="/work")
    assert calls and calls[0][1] == "bounduser"
    assert calls[0][0][0] == "/evil/env/bin/python"
    assert calls[0][2] == "/work"

    # unbound (desktop) user — nothing to drop, argv passes through
    user2 = NS(os_username=None)
    assert sp._demoted(["/x", "-c", "y"], user2) == ["/x", "-c", "y"]
    # demotion failure propagates — never falls back to privileged exec
    def boom(argv, runas, cwd=None):
        raise PermissionError("no demotion path")
    monkeypatch.setattr(sp, "demote_exec", boom)
    try:
        sp._demoted(["/x"], user)
        raise AssertionError("should have raised")
    except PermissionError:
        pass
