# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""P6 regression — the server-set sender wins over client payload."""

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
        c.headers["Authorization"] = f"Bearer {r.json()['token']}"
        yield c


def test_sender_cannot_be_spoofed(client):
    seen = []
    client.app.state.bus.subscribe()
    orig = client.app.state.bus.publish
    def spy(type_, data, owner=None):
        seen.append((type_, dict(data)))
        return orig(type_, data, owner=owner)
    client.app.state.bus.publish = spy
    user = client.app.state.users.get_by_username("root")
    r = client.post("/api/collab/publish", json={
        "channel": "slides",
        "data": {"from": "mallory-user-id", "op": "insert", "text": "hi"},
    })
    assert r.status_code == 200, r.text
    hit = [d for t, d in seen if t == "collab.slides"]
    assert hit and hit[0]["from"] == user["id"]
    assert hit[0]["text"] == "hi"
