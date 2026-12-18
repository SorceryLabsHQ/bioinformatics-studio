# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=skills hub ops — the spells corpus is Labs' `/api/hub/*` surface
(Firestore behind it), NOT the extension-hub pack registry. These pin
the base URL and the failure messages the model actually reads."""

import json
import urllib.error
import urllib.request

import pytest

from app.agent.catalog import CatalogError, skills


class _Resp:
    def __init__(self, body: bytes):
        self._body = body

    def read(self) -> bytes:
        return self._body


@pytest.fixture(autouse=True)
def _allow_io(monkeypatch):
    monkeypatch.setattr(skills, "_no_io", lambda: False)
    skills._HUB_INDEX.update(at=0.0, ttl=0.0, rows=[], err=None)


@pytest.fixture(autouse=True)
def _labs(monkeypatch):
    monkeypatch.setenv("SORCERY_ENV", "testing")
    monkeypatch.setenv("SORCERY_LABS_URL", "http://labs.test")
    monkeypatch.delenv("SORCERY_LABS_API_URL", raising=False)


def test_hub_search_scores_the_cached_index(monkeypatch):
    seen = {}

    def fake(req, timeout=None):
        seen["url"] = req.full_url
        seen["auth"] = req.get_header("Authorization")
        return _Resp(json.dumps({"matches": [
            {"id": "alice__rna-qc", "slug": "rna-qc",
             "title": "RNA-seq QC", "excerpt": "qc gates for rna-seq",
             "tags": ["rna-seq"], "runbook_files": ["qc.runbook"]},
            {"id": "bob__docking", "slug": "docking",
             "title": "Docking", "excerpt": "ligand docking"}]}).encode())

    monkeypatch.setattr(urllib.request, "urlopen", fake)
    monkeypatch.setenv("SORCERY_INGEST_KEY", "k1")
    rows = skills._hub_search(None, "rna-seq", 5)
    assert seen["url"] == "http://labs.test/api/hub/skills?index=1"
    assert seen["auth"] == "Bearer k1"
    assert len(rows) == 1 and rows[0]["id"] == "alice__rna-qc"
    assert rows[0]["runbook"] is True


def test_index_merges_local_and_hub_once_per_ttl(ctx, monkeypatch):
    calls = []

    def fake(req, timeout=None):
        calls.append(req.full_url)
        return _Resp(json.dumps({"matches": [
            {"id": "alice__rna-qc", "slug": "rna-qc",
             "title": "RNA-seq QC", "excerpt": "qc",
             "runbook_files": ["qc.runbook"]}]}).encode())

    monkeypatch.setattr(urllib.request, "urlopen", fake)
    first = skills._index(ctx)
    second = skills._index(ctx)          # rides the TTL cache
    assert len(calls) == 1
    assert first["hub"] == 1
    assert first["local"] >= 3            # shipped suite skills
    assert "hub:alice/rna-qc*" in first["skills"]
    assert any(s.startswith("local:") for s in first["skills"])
    assert second["total"] == first["total"]


def test_index_degrades_to_local_when_labs_down(ctx, monkeypatch):
    def fake(req, timeout=None):
        raise OSError("connection refused")

    monkeypatch.setattr(urllib.request, "urlopen", fake)
    out = skills._index(ctx)
    assert out["local"] >= 3 and out["hub"] == 0
    assert "unavailable" in out["hub_note"]


def test_search_merges_both_sides(ctx, monkeypatch):
    def fake(req, timeout=None):
        return _Resp(json.dumps({"matches": [
            {"id": "alice__scrna-doublet", "slug": "scrna-doublet",
             "title": "scRNA doublet removal", "excerpt": "scrna qc",
             "tags": ["scrna"]}]}).encode())

    monkeypatch.setattr(urllib.request, "urlopen", fake)
    rows = skills._search(ctx, "scrna-seq analysis")
    srcs = {r["source"] for r in rows}
    assert "local" in srcs and "hub" in srcs


def test_hub_get_hydrates_a_spell(monkeypatch):
    seen = {}

    def fake(req, timeout=None):
        seen["url"] = req.full_url
        return _Resp(json.dumps(
            {"id": "alice__demo", "slug": "demo", "title": "Demo",
             "runbook_files": [{"name": "main.runbook"}]}).encode())

    monkeypatch.setattr(urllib.request, "urlopen", fake)
    out = skills._hub_get(None, "alice__demo")
    assert seen["url"] == (
        "http://labs.test/api/hub/skills?spell=alice__demo&full=1")
    assert out["runbook_files"] == [{"name": "main.runbook"}]


def test_missing_ingest_key_is_reported_not_swallowed(monkeypatch):
    def fake(req, timeout=None):
        raise urllib.error.HTTPError(req.full_url, 401, "Unauthorized", {}, None)

    monkeypatch.setattr(urllib.request, "urlopen", fake)
    monkeypatch.delenv("SORCERY_INGEST_KEY", raising=False)
    with pytest.raises(CatalogError) as e:
        skills._hub_search(None, "docking", 3)
    assert e.value.code == "unavailable"
    assert "SORCERY_INGEST_KEY" in e.value.message


def test_transport_failure_names_the_host(monkeypatch):
    def fake(req, timeout=None):
        raise OSError("connection refused")

    monkeypatch.setattr(urllib.request, "urlopen", fake)
    with pytest.raises(CatalogError) as e:
        skills._hub_search(None, "atac-seq")
    assert "http://labs.test" in e.value.message


def test_hub_runbook_downloads_from_labs(monkeypatch):
    urls = []

    def fake(url, timeout=None):
        urls.append(url)
        return _Resp(b'{"format": "sorcery-runbook", "nodes": []}')

    monkeypatch.setattr(urllib.request, "urlopen", fake)
    out = skills._hub_runbook(None, "demo", "alt.runbook")
    assert urls == [
        "http://labs.test/api/hub/runbook/demo?file=alt.runbook"]
    assert out["runbook"] == {"format": "sorcery-runbook", "nodes": []}


def test_hub_runbook_retries_bare_slug_on_404(monkeypatch):
    urls = []

    def fake(url, timeout=None):
        urls.append(url)
        if "__" in url:
            raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)
        return _Resp(b'{"nodes": [1]}')

    monkeypatch.setattr(urllib.request, "urlopen", fake)
    out = skills._hub_runbook(None, "alice__demo")
    assert urls == ["http://labs.test/api/hub/runbook/alice__demo",
                    "http://labs.test/api/hub/runbook/demo"]
    assert out["runbook"] == {"nodes": [1]}


def test_no_labs_endpoint_is_an_explicit_error(monkeypatch):
    class _NoLabs:
        def labs_api(self):
            return None

        def auth_headers(self):
            return {}

    monkeypatch.setattr(skills.endpoints, "resolve",
                        lambda config=None: _NoLabs())
    with pytest.raises(CatalogError) as e:
        skills._hub_search(None, "atac-seq")
    assert "SORCERY_LABS_URL" in e.value.message
