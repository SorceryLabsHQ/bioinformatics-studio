# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

import asyncio
import os
import shutil
import sys
from pathlib import Path

import pytest

from app.core import capabilities
from app.core.config import Config


@pytest.fixture()
def config(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_CONFIG", str(tmp_path / "config.json"))
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    (tmp_path / "data").mkdir()
    return Config()


def test_probe_shape(config):
    d = capabilities.probe(config)
    assert d["env"] in ("production", "testing")
    assert d["platform"]["os"] == "darwin" or d["platform"]["os"] == "linux"
    assert set(d["tools"]) == set(capabilities._VERSION_ARGV)
    for t in d["tools"].values():
        assert set(t) == {"present", "path", "version"}
    assert set(d["modules"]) == set(capabilities._MODULES)
    for svc in ("ollama", "hub", "labs", "labs_api", "relay", "zai",
                "firebase", "hub_ingest", "web_search", "pypi"):
        assert svc in d["services"]
    assert d["files"]["data_dir"] == str(config.data_dir)
    assert d["files"]["data_dir_writable"] is True
    assert d["files"]["config_file"] == str(config.path)


def test_python3_present_is_self():
    # the probe runs inside a python — python3 must be detectable
    t = capabilities.probe()["tools"]["python3"]
    if shutil.which("python3"):
        assert t["present"] is True
        assert t["path"] == shutil.which("python3")
        assert t["version"]  # subprocess --version produced a line
    else:
        assert t["present"] is False


def test_find_tool_conventional_prefixes(tmp_path, monkeypatch):
    # conda off PATH but sitting in a known prefix is still detected
    bindir = tmp_path / "optconda" / "bin"
    bindir.mkdir(parents=True)
    conda = bindir / "conda"
    conda.write_text("#!/bin/sh\necho conda 25\n")
    conda.chmod(0o755)
    monkeypatch.setattr(capabilities, "_CONDA_PREFIXES", (str(tmp_path / "optconda"),))
    monkeypatch.setattr(shutil, "which", lambda n: None)
    assert capabilities._find_tool("conda") == str(conda)
    monkeypatch.delenv("PATH", raising=False)
    assert capabilities._find_tool("mamba") is None


def test_never_leaks_secrets(config, monkeypatch):
    monkeypatch.setenv("SORCERY_ZAI_API_KEY", "super-secret-key")
    monkeypatch.setenv("SORCERY_INGEST_KEY", "ingest-secret")
    import json
    blob = json.dumps(capabilities.probe(config))
    assert "super-secret-key" not in blob
    assert "ingest-secret" not in blob
    assert blob.count("api_key")  # the flag itself is there


def test_services_unconfigured_not_probed(config, monkeypatch):
    for v in ("SORCERY_FIREBASE_AUTH_EMULATOR_HOST",
              "SORCERY_FIRESTORE_EMULATOR_HOST",
              "SORCERY_FIREBASE_STORAGE_EMULATOR_HOST",
              "SORCERY_RELAY_URL"):
        monkeypatch.delenv(v, raising=False)
    config._data["endpoints"] = {"relay_url": None}
    out = asyncio.run(capabilities.probe_services(config, timeout=0.5))
    assert "relay" not in out
    assert "firebase_auth_emulator" not in out
    # every probed service resolved to a real bool, never an exception
    assert all(v is True or v is False for v in out.values())


def test_httpx_failure_is_false_not_exception(config, monkeypatch):
    # pointing ollama at a dead port must yield False, not raise
    monkeypatch.setenv("SORCERY_OLLAMA_URL", "http://127.0.0.1:1")
    out = asyncio.run(capabilities.probe_services(config, timeout=0.5))
    assert out["ollama"] is False
