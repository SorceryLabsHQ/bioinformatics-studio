# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""pkg.job events on /ws — the install-log dialog's contract:
submit → queued event → streamed lines → done event."""
import threading
import time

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
        c.token = r.json()["token"]
        c.headers["Authorization"] = f"Bearer {c.token}"
        c.uid = user["id"]
        yield c


def test_pkg_job_events_on_ws(client):
    with client.websocket_connect(f"/ws?token={client.token}") as socket:
        received = []
        done = threading.Event()

        def recv():
            while not done.is_set():
                msg = socket.receive_json()
                received.append(msg)
                if msg["type"] == "pkg.job" and msg["data"].get("job", {}).get("status") in ("done", "failed"):
                    return

        t = threading.Thread(target=recv, daemon=True)
        t.start()
        time.sleep(0.3)
        job = client.portal.call(
            client.app.state.pkg_jobs.submit,
            client.uid, "pack:alice/bio-tools", "install-sh", [],
            ["bash", "-c", "echo hello && sleep 0.2 && echo bye"],
        )
        t.join(timeout=10)
        done.set()
        for m in received:
            if m["type"] == "pkg.job":
                print("EV:", m["data"].get("job", {}).get("status"), m["data"].get("line"))
        lines = [m for m in received if m["type"] == "pkg.job"]
        assert lines, f"no pkg.job events; saw {[m['type'] for m in received]}"
        assert any("hello" in (m["data"].get("line") or "") for m in lines)

def test_pkg_job_env_is_whitelisted(monkeypatch):
    """P5 regression: install.sh/pack job code must not see deployment
    secrets — env passes a whitelist, not a deny-list."""
    import os
    from app.packages import jobs as J
    monkeypatch.setenv("SORCERY_GW_API_KEY", "sk-secret")
    monkeypatch.setenv("ZAI_API_KEY", "zai-secret")
    monkeypatch.setenv("SORCERY_INGEST_KEY", "ingest-secret")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "aws-secret")
    env = J._job_env()
    for key in ("SORCERY_GW_API_KEY", "ZAI_API_KEY", "SORCERY_INGEST_KEY",
                "AWS_SECRET_ACCESS_KEY"):
        assert key not in env
    assert env.get("PATH") and env.get("LANG")
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy:3128")
    assert J._job_env().get("HTTPS_PROXY") == "http://proxy:3128"
