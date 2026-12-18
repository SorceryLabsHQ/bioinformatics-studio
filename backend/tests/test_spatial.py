# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Spatial route tests — prepare metadata, store serving, path safety,
auth. The anndata conversion itself is subprocessed into a user env; no
anndata fixture needed here — we register a hand-made store dir to
exercise everything else, and cover the env-independent branches."""
import json
from pathlib import Path

import pytest

from app.routes import spatial


def _make_store(root: Path) -> Path:
    """A minimal zarr-shaped dir — a couple of json files + a chunk."""
    store = root / "store.zarr"
    (store / "obs").mkdir(parents=True)
    (store / ".zgroup").write_text('{"zarr_format": 2}')
    (store / "obs" / ".zarray").write_text("{}")
    (store / "obs" / "0").write_bytes(b"\x00" * 64)
    (root / "meta.json").write_text(json.dumps({"obs_count": 3}))
    return store


class _Sess:
    def verify(self, tok):
        return {"user_id": "u1"} if tok == "good" else None


class _Users:
    def get(self, uid):
        return {"id": uid} if uid == "u1" else None


class _App:
    def __init__(self):
        self.state = type("S", (), {})()
        self.state.sessions = _Sess()
        self.state.users = _Users()
        self.state.config = type("C", (), {})()


class _Req:
    def __init__(self, app):
        self.app = app


@pytest.fixture(autouse=True)
def caches():
    spatial._caches.clear()
    yield
    spatial._caches.clear()


def test_cache_key_stable(tmp_path):
    f = tmp_path / "a.h5ad"
    f.write_bytes(b"x")
    assert spatial._cache_key(f, "full") == spatial._cache_key(f, "full")
    assert spatial._cache_key(f, "full") != spatial._cache_key(f, "obs_only")


def test_cache_dir_workspace_sidecar(tmp_path):
    src = tmp_path / "d" / "a.h5ad"
    src.parent.mkdir()
    src.write_bytes(b"x")
    req = _Req(_App())
    root = spatial._cache_root(req, src)  # type: ignore[arg-type]
    assert (tmp_path / "d" / ".sorcery-cache" / "spatial").resolve() \
        == root.resolve()


def test_cache_dir_fallback_when_unwritable(tmp_path, monkeypatch):
    src = tmp_path / "d" / "a.h5ad"
    src.parent.mkdir()
    src.write_bytes(b"x")
    real_mkdir = Path.mkdir

    def blocked(self, *a, **k):
        if ".sorcery-cache" in str(self):
            raise OSError("read-only")
        return real_mkdir(self, *a, **k)

    monkeypatch.setattr(Path, "mkdir", blocked)
    req = _Req(_App())
    req.app.state.config.data_dir = str(tmp_path / "data")
    root = spatial._cache_root(req, src)  # type: ignore[arg-type]
    assert root == tmp_path / "data" / "spatial_cache"


def test_store_key_serves_and_rejects_traversal(tmp_path):
    cache = tmp_path / "c"
    _make_store(cache)
    spatial._caches["k1"] = cache
    req = _Req(_App())

    r = spatial.store_key(req, "good", "k1", "store.zarr/obs/.zarray")  # type: ignore[arg-type]
    assert Path(r.path).resolve() == (cache / "store.zarr"
                                    / "obs" / ".zarray").resolve()

    with pytest.raises(Exception) as ei:
        spatial.store_key(req, "bad", "k1", ".zgroup")  # type: ignore[arg-type]
    assert getattr(ei.value, "status_code", None) == 401

    with pytest.raises(Exception) as ei:
        spatial.store_key(req, "good", "k1", "store.zarr/../../meta.json")  # type: ignore[arg-type]
    assert getattr(ei.value, "status_code", None) == 404

    with pytest.raises(Exception) as ei:
        spatial.store_key(req, "good", "missing", ".zgroup")  # type: ignore[arg-type]
    assert getattr(ei.value, "status_code", None) == 404

    with pytest.raises(Exception) as ei:
        spatial.store_key(req, "good", "k1", "nope/.zarray")  # type: ignore[arg-type]
    assert getattr(ei.value, "status_code", None) == 404


def test_prepare_rejects_non_h5ad(tmp_path):
    from app.routes.spatial import prepare, PrepareBody
    import asyncio

    class Files:
        def resolve(self, folder, p):
            return tmp_path / p

    req = _Req(_App())
    req.app.state.user_ctx = type("U", (), {
        "files_for": lambda s, uid, home: Files()})()
    req.app.state.sessions = type("S", (), {"verify": lambda s, t: None})()

    # require_auth will fail → the route never reaches the file check.
    # Simpler: monkeypatch _files.
    bad = tmp_path / "x.txt"
    bad.write_text("x")

    def fake_files(_r):
        return Files()

    import app.routes.spatial as sp
    orig = sp._files
    sp._files = fake_files  # type: ignore[attr-defined]
    try:
        with pytest.raises(Exception) as ei:
            asyncio.run(prepare(req, PrepareBody(path="x.txt"), "ws"))
        assert getattr(ei.value, "status_code", None) == 415
    finally:
        sp._files = orig  # type: ignore[attr-defined]
