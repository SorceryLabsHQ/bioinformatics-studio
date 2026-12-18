# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Host-header validation tests — the DNS-rebinding kill.

A rebound browser connection always carries the ATTACKER's domain in
the Host header; the middleware must refuse it before routing while
loopback/own-machine names pass. Regression coverage for the rebinding
chain: attacker.com must not even reach /health, let alone
/api/auth/firebase."""

import pytest
from fastapi.testclient import TestClient

from app.core.hostcheck import host_allowed, _split_host


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    from app.main import app

    with TestClient(app) as c:
        yield c


# -- unit: the allowlist logic -------------------------------------------------


def test_split_host_ports_and_ipv6():
    assert _split_host("localhost:8899") == "localhost"
    assert _split_host("127.0.0.1:8899") == "127.0.0.1"
    assert _split_host("[::1]:8899") == "::1"
    assert _split_host("::1") == "::1"
    assert _split_host("example.com") == "example.com"


def test_loopback_names_allowed():
    assert host_allowed("localhost")
    assert host_allowed("localhost:8899")
    assert host_allowed("LOCALHOST.")
    assert host_allowed("127.0.0.1")
    assert host_allowed("127.0.0.1:8899")
    assert host_allowed("127.5.6.7")       # the whole /8 is loopback
    assert host_allowed("[::1]:8899")
    assert host_allowed("::1")


def test_attacker_names_refused():
    assert not host_allowed("attacker.com")
    assert not host_allowed("attacker.com:8899")
    assert not host_allowed("localhost.attacker.com")  # subdomain trick
    assert not host_allowed("127.0.0.1.attacker.com")
    assert not host_allowed("")
    assert not host_allowed(None)
    assert not host_allowed("169.254.169.254")


def test_configured_extras(monkeypatch):
    assert not host_allowed("studio.corp.example")
    monkeypatch.setenv("SORCERY_HOST_ALLOWLIST", "studio.corp.example")
    assert host_allowed("studio.corp.example")
    assert host_allowed("studio.corp.example:8899")
    # config.json path — {"security": {"allowed_hosts": [...]}}

    class FakeConfig:
        def get(self, key, default=None):
            return {"allowed_hosts": ["lan-alias.corp"]} \
                if key == "security" else default

    assert host_allowed("lan-alias.corp", FakeConfig())
    assert not host_allowed("other.corp", FakeConfig())


# -- integration: the middleware on the real app --------------------------------


def test_rebinding_host_never_reaches_routes(client):
    """The drive-by chain: attacker.com rebound to 127.0.0.1 — every
    request from the victim's browser carries Host: attacker.com."""
    for path in ("/health", "/api/auth/mode"):
        r = client.get(path, headers={"host": "attacker.com"})
        assert r.status_code == 421, (path, r.status_code)


def test_firebase_login_unreachable_over_rebinding(client):
    r = client.post(
        "/api/auth/firebase",
        json={"id_token": "whatever"},
        headers={"host": "evil-rebind.example"},
    )
    assert r.status_code == 421


def test_loopback_host_passes(client):
    r = client.get("/health", headers={"host": "127.0.0.1:8899"})
    assert r.status_code == 200
    r = client.get("/health", headers={"host": "localhost:8899"})
    assert r.status_code == 200
    # the test-suite default host (allowlisted via conftest env)
    r = client.get("/health")
    assert r.status_code == 200


def test_machine_own_names_pass(client):
    import socket

    host = socket.gethostname()
    if host:
        r = client.get("/health", headers={"host": host})
        assert r.status_code == 200


def test_websocket_upgrade_refused_for_attacker_host(client):
    # the terminal/events websockets are the actual RCE primitive —
    # the upgrade itself must die before accept (close-before-accept
    # surfaces as a connect-time failure in the test client)
    from starlette.websockets import WebSocketDisconnect

    with pytest.raises(WebSocketDisconnect) as excinfo:
        with client.websocket_connect(
            "/ws?token=x", headers={"host": "attacker.com"}
        ):
            pass
    assert excinfo.value.code == 4403


def test_websocket_upgrade_passes_for_loopback(client):
    # loopback host reaches the route layer — which accepts and then
    # 4401s the bad token, proof the upgrade was not host-blocked
    from starlette.websockets import WebSocketDisconnect

    with client.websocket_connect(
        "/ws?token=x", headers={"host": "127.0.0.1"}
    ) as sock:
        with pytest.raises(WebSocketDisconnect) as excinfo:
            sock.receive_text()
    assert excinfo.value.code == 4401
