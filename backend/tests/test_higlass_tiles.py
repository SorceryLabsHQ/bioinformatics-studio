# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""HiGlass tile server — token-in-path auth (hglib fetches carry no
Authorization header), UID registry, and tileset_info/tiles round-trips
on a generated single-resolution .cool (clodius only handles multires,
so this exercises the local fallback path too)."""

import numpy as np
import pandas as pd
import pytest
from fastapi.testclient import TestClient
from _auth_util import login_as as _login


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    from app.main import app

    with TestClient(app) as c:
        c.app.state.users.create("root", "root-password-1", is_admin=True)
        r = _login(c, "root")
        assert r.status_code == 200, r.text
        c.token = r.json()["token"]
        yield c


@pytest.fixture()
def cool_file(tmp_path):
    import cooler

    path = tmp_path / "t.cool"
    n = 512
    bins = pd.DataFrame({
        "chrom": ["chr1"] * n,
        "start": np.arange(n) * 10000,
        "end": (np.arange(n) + 1) * 10000,
    })
    rng = np.random.default_rng(0)
    i, j = np.triu_indices(n)
    sel = rng.random(len(i)) < 0.05
    pixels = pd.DataFrame({
        "bin1_id": i[sel], "bin2_id": j[sel],
        "count": rng.integers(1, 10, int(sel.sum())),
    })
    cooler.create_cooler(str(path), bins, pixels)
    return path


def test_register_deterministic(cool_file):
    from app.routes.higlass import register_tileset, tileset_path

    uid = register_tileset(str(cool_file))
    assert uid.startswith("local_")
    assert register_tileset(str(cool_file)) == uid   # same path → same uid
    assert tileset_path(uid) == str(cool_file.resolve())
    assert tileset_path("bogus") is None


def test_tileset_info_and_tiles(client, cool_file):
    from app.routes.higlass import register_tileset

    uid = register_tileset(str(cool_file))
    base = f"/api/higlass/s/{client.token}"

    r = client.get(f"{base}/tileset_info", params={"d": uid})
    assert r.status_code == 200, r.text
    info = r.json()[uid]
    assert info["resolutions"] == [10000]
    assert info["max_zoom"] == 0
    assert info["max_width"] == 2560000
    assert info["chromsizes"].startswith("chr1\t")

    # 2D heatmap tile + 1D marginal tile
    r = client.get(f"{base}/tiles", params=[("d", f"{uid}.0.0.0")])
    assert r.status_code == 200, r.text
    tile = r.json()[f"{uid}.0.0.0"]
    assert tile["size"] == 256 and "dense" in tile

    r = client.get(f"{base}/tiles", params=[("d", f"{uid}.0.0")])
    assert r.status_code == 200, r.text
    tile = r.json()[f"{uid}.0.0"]
    assert tile["size"] == 256 and "dense" in tile

    # trailing-slash variants — hglib uses them
    r = client.get(f"{base}/tileset_info/", params={"d": uid})
    assert r.status_code == 200, r.text


def test_auth_and_lookup_failures(client, cool_file):
    from app.routes.higlass import register_tileset

    uid = register_tileset(str(cool_file))
    # no/invalid token → 401 (the path segment IS the credential)
    assert client.get(
        f"/api/higlass/s//tileset_info", params={"d": uid}
    ).status_code in (401, 404, 307)
    assert client.get(
        "/api/higlass/s/bogus/tileset_info", params={"d": uid}
    ).status_code == 401
    assert client.get(
        "/api/higlass/s/bogus/tiles", params={"d": f"{uid}.0.0.0"}
    ).status_code == 401
    # valid session, unknown uid → 404
    assert client.get(
        f"/api/higlass/s/{client.token}/tileset_info", params={"d": "nope"}
    ).status_code == 404
    # registered uid whose file vanished → 404
    missing = register_tileset(str(cool_file.parent / "gone.mcool"),
                               uid="gone")
    assert client.get(
        f"/api/higlass/s/{client.token}/tileset_info", params={"d": missing}
    ).status_code == 404
