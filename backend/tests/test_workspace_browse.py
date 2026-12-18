# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Folder-picker endpoints: /api/workspaces/browse directory listing
and /api/workspaces/default re-seed."""

import pytest
from fastapi.testclient import TestClient
from _auth_util import login_as as _login


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    from app.main import app

    with TestClient(app) as c:
        user = c.app.state.users.create("root", "root-password-1", is_admin=True)
        r = _login(c, "root")
        assert r.status_code == 200, r.text
        c.headers["Authorization"] = f"Bearer {r.json()['token']}"
        c.user_root = c.app.state.user_ctx.workspace_dir(user["id"])
        c.user_root.mkdir(parents=True, exist_ok=True)
        yield c


def test_browse_lists_dirs_only_and_hides_dotdirs(client):
    (client.user_root / "proj").mkdir()
    (client.user_root / "proj" / "sub").mkdir()
    (client.user_root / ".hidden").mkdir()
    (client.user_root / "afile.txt").write_text("x")

    r = client.get("/api/workspaces/browse")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["path"] == str(client.user_root.resolve())
    names = [d["name"] for d in body["dirs"]]
    assert "proj" in names
    assert ".hidden" not in names          # dotdirs filtered by default
    assert "afile.txt" not in names        # files never list
    assert body["parent"] is not None

    r = client.get("/api/workspaces/browse", params={"path": str(client.user_root), "hidden": "1"})
    assert ".hidden" in [d["name"] for d in r.json()["dirs"]]


def test_browse_confined_to_user_root(client):
    # server-tier confinement: wandering outside the root is refused —
    # a free listing of the host filesystem is a fingerprinting leak
    r = client.get("/api/workspaces/browse", params={"path": "/"})
    assert r.status_code == 403

    r = client.get("/api/workspaces/browse", params={"path": str(client.user_root / "proj" / "nope")})
    assert r.status_code == 404


def test_default_endpoint_reseeds_after_removal(client):
    # first contact already seeded the root folder — remove everything,
    # then the recovery endpoint must bring it back
    for f in client.get("/api/workspaces").json():
        client.delete(f"/api/workspaces/{f['id']}")
    assert client.get("/api/workspaces").json() == []

    r = client.post("/api/workspaces/default")
    assert r.status_code == 200, r.text
    assert r.json()["missing"] is False
    assert r.json()["path"] == str(client.user_root.resolve())

    # and it is idempotent — a second ensure returns the same folder
    again = client.post("/api/workspaces/default").json()
    assert again["id"] == r.json()["id"]
    assert len(client.get("/api/workspaces").json()) == 1


def test_pick_folder_refuses_off_desktop(client):
    # server tier: the host's desktop is not the user's desktop — the
    # 501 contract is what tells the frontend to open its in-app picker
    r = client.post("/api/workspaces/pick-folder")
    assert r.status_code == 501


def test_pick_folder_desktop_cancel_and_path(client, monkeypatch):
    # desktop mode + a scripted picker: cancel maps to path=None, a
    # selection round-trips, a missing mechanism is still 501
    # the package __init__ re-exports the ROUTER under the module's
    # name — plain import binds the shadow, not the module
    import sys
    wr = sys.modules["app.routes.files.workspaces_router"]

    monkeypatch.setattr(wr, "desktop_mode", lambda: True)
    monkeypatch.setattr(wr, "_os_folder_picker", lambda: "")
    assert client.post("/api/workspaces/pick-folder").json() == {"path": None}

    monkeypatch.setattr(wr, "_os_folder_picker", lambda: "/tmp/proj")
    assert client.post("/api/workspaces/pick-folder").json() == {"path": "/tmp/proj"}

    monkeypatch.setattr(wr, "_os_folder_picker", lambda: None)
    assert client.post("/api/workspaces/pick-folder").status_code == 501
