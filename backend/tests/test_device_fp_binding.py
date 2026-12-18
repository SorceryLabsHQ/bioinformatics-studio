# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""P3/s4#2 regression — pair sessions are device-bound EVERYWHERE the
token authenticates, including token-in-query/path channels (file
download, higlass/spatial tiles, terminal + main websockets). Before
the fix those channels verified the token but skipped the fingerprint
binding, so a leaked token-in-URL minted full access from any device."""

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
        yield c


def _pair_token(client) -> str:
    """A session minted with a device fingerprint — what the remote
    pair flow issues."""
    user = client.app.state.users.get_by_username("root")
    sess = client.app.state.sessions.issue(user["id"], device_fp="fp-owner")
    return sess["token"]


def test_download_token_requires_matching_fp(client, tmp_path):
    token = _pair_token(client)
    url = f"/api/files/x/download?path=y&token={token}"
    # no fingerprint header → the token alone must NOT authenticate
    assert client.get(url).status_code == 401
    # wrong fingerprint → same refusal, no oracle
    assert client.get(url, headers={"x-remote-fp": "fp-other"}
                       ).status_code == 401
    # the device's own stamp → auth passes (404/400 downstream of auth)
    r = client.get(url, headers={"x-remote-fp": "fp-owner"})
    assert r.status_code != 401


def test_unbound_token_unaffected(client):
    """Ordinary desktop sessions carry no fp — nothing changes for them."""
    r = _login(client, "root")
    token = r.json()["token"]
    url = f"/api/files/x/download?path=y&token={token}"
    assert client.get(url).status_code != 401


def _close_code(ws) -> int | None:
    """First frame on a freshly-accepted test socket — a close frame's
    code, or None when the socket stays open / speaks instead."""
    try:
        msg = ws.receive()
    except Exception:
        return None
    if isinstance(msg, dict) and msg.get("type") == "websocket.close":
        return msg.get("code")
    return None


def test_terminal_ws_token_requires_fp(client):
    token = _pair_token(client)
    # no fp — accepted then immediately closed 4401
    with client.websocket_connect(f"/ws/terminal/t1?token={token}") as ws:
        assert _close_code(ws) == 4401
    # correct fp gets past auth (spawn may error downstream — never 4401)
    with client.websocket_connect(
            f"/ws/terminal/t1?token={token}",
            headers={"x-remote-fp": "fp-owner"}) as ws:
        assert _close_code(ws) != 4401


def test_main_ws_token_requires_fp(client):
    token = _pair_token(client)
    with client.websocket_connect(f"/ws?token={token}") as ws:
        assert _close_code(ws) == 4401
    with client.websocket_connect(
            f"/ws?token={token}", headers={"x-remote-fp": "fp-owner"}) as ws:
        assert _close_code(ws) != 4401
