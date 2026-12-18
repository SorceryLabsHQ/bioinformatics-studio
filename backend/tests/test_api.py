# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""HTTP layer — TestClient end-to-end: workspaces register, file ops
over HTTP, change events flowing to WS subscribers."""

import pytest
from fastapi.testclient import TestClient
from _auth_util import login_as as _login


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    from app.main import app

    with TestClient(app) as c:
        # routes are authed — mint the admin the way `app.cli
        # create-admin` does and carry the bearer on every request
        user = c.app.state.users.create("root", "root-password-1", is_admin=True)
        r = _login(c, "root")
        assert r.status_code == 200, r.text
        c.token = r.json()["token"]
        c.headers["Authorization"] = f"Bearer {c.token}"
        # workspaces must live under the user's root — that's the
        # sandbox rule the add-folder route enforces
        c.user_root = c.app.state.user_ctx.workspace_dir(user["id"])
        c.user_root.mkdir(parents=True, exist_ok=True)
        yield c


def test_workspace_lifecycle(client):
    ws = client.user_root / "proj"
    ws.mkdir()

    r = client.post("/api/workspaces", json={"path": str(ws), "name": "proj"})
    assert r.status_code == 201
    folder_id = r.json()["id"]

    listed = client.get("/api/workspaces").json()
    assert any(f["id"] == folder_id and f["name"] == "proj" for f in listed)

    r = client.delete(f"/api/workspaces/{folder_id}")
    assert r.status_code == 200
    # the user's auto-registered root stays; the added folder is gone
    assert all(f["id"] != folder_id for f in client.get("/api/workspaces").json())


def test_file_ops_roundtrip(client):
    ws = client.user_root / "proj"
    ws.mkdir()
    fid = client.post("/api/workspaces", json={"path": str(ws)}).json()["id"]

    r = client.put(
        f"/api/files/{fid}/file?path=a/b.txt",
        json={"content": "hello"},
    )
    assert r.status_code == 200
    etag = r.json()["etag"]

    r = client.get(f"/api/files/{fid}/file?path=a/b.txt")
    assert r.json()["content"] == "hello"

    r = client.put(
        f"/api/files/{fid}/file?path=a/b.txt",
        json={"content": "bad", "etag": "stale-etag"},
    )
    assert r.status_code == 412

    r = client.get(f"/api/files/{fid}/list?path=a")
    assert r.json()[0]["name"] == "b.txt"

    r = client.post(
        f"/api/files/{fid}/move", json={"src": "a/b.txt", "dst": "c.txt"}
    )
    assert r.status_code == 200

    r = client.delete(f"/api/files/{fid}/file?path=c.txt")
    assert r.status_code == 200


def test_errors_map_to_status(client):
    ws = client.user_root / "proj"
    ws.mkdir()
    fid = client.post("/api/workspaces", json={"path": str(ws)}).json()["id"]

    assert client.get(f"/api/files/{fid}/file?path=nope").status_code == 404
    assert client.get(f"/api/files/{fid}/file?path=../../etc/passwd").status_code in (403, 404)
    assert client.get("/api/files/nonexistent/list").status_code == 404


def test_ws_receives_file_events(client):
    """The end-to-end contract: fs change -> watcher -> bus -> /ws."""
    ws = client.user_root / "proj"
    ws.mkdir()
    fid = client.post("/api/workspaces", json={"path": str(ws)}).json()["id"]

    import threading
    import time

    time.sleep(0.5)  # let the inotify watch arm (call_soon_threadsafe hop)
    with client.websocket_connect(f"/ws?token={client.token}") as socket:
        received = []

        def recv() -> None:
            for _ in range(50):
                msg = socket.receive_json()
                received.append(msg)
                if msg["type"] == "files.changed" and any(
                    c["path"].endswith("live.txt") for c in msg["data"]["changes"]
                ):
                    return

        t = threading.Thread(target=recv, daemon=True)
        t.start()
        (ws / "live.txt").write_text("x")
        t.join(timeout=10)

        # the file sits under the user's auto-watched root too — either
        # watcher may report it first, so match on the changed path, not
        # the folder id
        changes = [
            m for m in received
            if m["type"] == "files.changed"
            and any(c["path"].endswith("live.txt") for c in m["data"]["changes"])
        ]
        assert changes, f"no files.changed on /ws; saw {[m['type'] for m in received]}"
        assert changes[0]["data"]["changes"][0]["type"] == "added"


def test_write_size_cap(client, monkeypatch):
    """PUT /file refuses bodies above the cap BEFORE base64 inflation —
    and the cap is on the payload, not the transport."""
    import sys
    mod = sys.modules["app.routes.files.files_router"]
    monkeypatch.setattr(mod, "MAX_WRITE_BYTES", 1024)
    ws = client.user_root / "proj"
    ws.mkdir()
    fid = client.post("/api/workspaces", json={"path": str(ws)}).json()["id"]

    # utf-8 over cap → 413
    r = client.put(
        f"/api/files/{fid}/file?path=big.txt",
        json={"content": "x" * 2048},
    )
    assert r.status_code == 413

    # base64 at cap — allowed (cap counts decoded bytes, not wire size)
    import base64
    r = client.put(
        f"/api/files/{fid}/file?path=ok.bin",
        json={"content": base64.b64encode(b"x" * 1024).decode(),
              "encoding": "base64"},
    )
    assert r.status_code == 200, r.text

    # base64 over cap → 413 even though we never decoded it
    r = client.put(
        f"/api/files/{fid}/file?path=big.bin",
        json={"content": base64.b64encode(b"x" * 2048).decode(),
              "encoding": "base64"},
    )
    assert r.status_code == 413
