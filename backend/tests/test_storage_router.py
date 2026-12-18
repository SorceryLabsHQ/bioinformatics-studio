# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Storage info — the Databases panel must enumerate every SQLite
file the app owns: deployment db.sqlite + hub.db at the root, each
user's store under users/<uid>/ (scoped to their username), and
nothing from inside workspaces (a .sqlite in a workspace is the
user's data, not an app database)."""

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
        c.headers["Authorization"] = f"Bearer {r.json()['token']}"
        yield c


def _paths(client):
    return client.get("/api/storage").json()["databases"]


def test_lists_deployment_and_hub_dbs(client):
    dbs = _paths(client)
    names = {(d["rel"], d["scope"]) for d in dbs}
    assert ("db.sqlite", "app") in names
    assert ("hub.db", "app") in names
    # wal/shm sidecars ride along once a store has written
    assert all(d["size_bytes"] > 0 for d in dbs)


def test_user_store_scoped_to_username(client):
    # user stores are lazy — any per-user endpoint materializes them
    assert client.get("/api/agent/routines").status_code == 200
    dbs = _paths(client)
    user_dbs = [d for d in dbs if d["scope"] == "user:root"]
    assert user_dbs, "per-user db.sqlite missing from listing"
    assert any(d["name"] == "db.sqlite" for d in user_dbs)
    assert all(d["rel"].startswith("users/") for d in user_dbs)


def test_workspace_sqlite_is_not_listed(client, tmp_path):
    """A .sqlite inside the user's workspace is their data — the app
    database scan must not reach into it."""
    import os
    assert client.get("/api/agent/routines").status_code == 200
    data_dir = os.environ["SORCERY_DATA_DIR"]
    ws = None
    for d in _paths(client):
        if d["scope"].startswith("user:"):
            ws = os.path.join(os.path.dirname(d["path"]), "workspace")
            break
    assert ws, "no user store yet"
    os.makedirs(ws, exist_ok=True)
    open(os.path.join(ws, "mydata.sqlite"), "w").close()
    paths = {d["path"] for d in _paths(client)}
    assert not any("/workspace/" in p for p in paths)


def test_unopened_user_db_not_listed(client, tmp_path):
    """Databases listed = live stores only. A db.sqlite that exists on
    disk for a user whose store was never materialized this boot must
    not appear — the panel shows what's in use, not what exists."""
    import os, sqlite3
    data_dir = os.environ["SORCERY_DATA_DIR"]
    ghost = os.path.join(data_dir, "users", "deadbeefghost")
    os.makedirs(ghost)
    sqlite3.connect(os.path.join(ghost, "db.sqlite")).close()
    paths = {d["path"] for d in _paths(client)}
    assert not any("deadbeefghost" in p for p in paths)


def test_user_stores_scoped_to_caller(client):
    """Multi-user server: user A's listing must never carry user B's
    db paths or username — only deployment/hub dbs are shared."""
    users = client.app.state.users
    users.create("alice", "alice-password-1")
    alice = TestClient(client.app)
    r = _login(alice, "alice")
    alice.headers["Authorization"] = f"Bearer {r.json()['token']}"

    # materialize BOTH stores, then read storage as each user
    alice.get("/api/agent/routines")
    client.get("/api/agent/routines")

    root_dbs = _paths(client)
    alice_dbs = [d for d in alice.get("/api/storage").json()["databases"]]

    assert {d["scope"] for d in alice_dbs} <= {"app", "user:alice"}
    assert not any("user:root" == d["scope"] for d in alice_dbs)
    assert {d["scope"] for d in root_dbs} <= {"app", "user:root"}
