# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Guest (skip-login) endpoint — desktop edition only. The endpoint
mints a session for a shared local account with no credential; on
server/teams/enterprise it must not exist at all.

desktop_mode() reads SORCERY_DESKTOP live per request, so tests flip
the env var around calls — the app itself is imported once in server
mode (setting it at import would unmount the admin router for every
later test file in the session)."""

import pytest
from fastapi.testclient import TestClient


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.delenv("SORCERY_DESKTOP", raising=False)
    monkeypatch.delenv("SORCERY_EDITION", raising=False)
    from app.main import app

    with TestClient(app) as c:
        yield c


@pytest.fixture()
def desktop(monkeypatch):
    monkeypatch.setenv("SORCERY_DESKTOP", "1")


def test_guest_login_issues_session(client, desktop):
    r = client.post("/api/auth/guest")
    assert r.status_code == 200
    body = r.json()
    assert body["token"]
    assert body["user"]["app_username"].startswith("guest")
    assert body["user"]["firebase_uid"] is None
    me = client.get(
        "/api/auth/me",
        headers={"Authorization": f"Bearer {body['token']}"},
    )
    assert me.status_code == 200
    assert me.json()["id"] == body["user"]["id"]


def test_guest_login_reuses_same_account(client, desktop):
    a = client.post("/api/auth/guest").json()
    b = client.post("/api/auth/guest").json()
    assert a["user"]["id"] == b["user"]["id"]
    assert a["token"] != b["token"]  # fresh session each time


def test_guest_login_skips_firebase_bound_names(client, desktop):
    """A real account squatting on 'guest' must not be hijacked — the
    endpoint takes the next free guest-N name instead."""
    client.app.state.users.create_firebase("guest", "fb-uid-x")
    r = client.post("/api/auth/guest")
    assert r.status_code == 200
    assert r.json()["user"]["app_username"] == "guest-2"


def test_guest_endpoint_404_on_server(client):
    assert client.post("/api/auth/guest").status_code == 404
    assert client.get("/api/auth/mode").json()["guest"] is False


def test_mode_reports_guest_on_desktop(client, desktop):
    assert client.get("/api/auth/mode").json()["guest"] is True


# -- Firebase anonymous auth -------------------------------------------------


class _AnonVerifier:
    """Stands in for FirebaseVerifier — verify() returns canned claims;
    the guest route only calls verify(), never enrich()."""

    def __init__(self, claims):
        self.claims = claims

    def verify(self, _token):
        return self.claims


ANON_CLAIMS = {
    "sub": "anon-uid-12345",
    "firebase": {"sign_in_provider": "anonymous"},
}


def test_guest_with_anonymous_token_binds_uid(client, desktop, monkeypatch):
    monkeypatch.setattr(client.app.state, "firebase_verifier", _AnonVerifier(ANON_CLAIMS), raising=False)
    r = client.post("/api/auth/guest", json={"id_token": "anon.jwt"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["user"]["firebase_uid"] == "anon-uid-12345"
    assert body["user"]["app_username"].startswith("user-")
    me = client.get(
        "/api/auth/me",
        headers={"Authorization": f"Bearer {body['token']}"},
    )
    assert me.status_code == 200


def test_guest_anonymous_reuses_same_uid(client, desktop, monkeypatch):
    monkeypatch.setattr(client.app.state, "firebase_verifier", _AnonVerifier(ANON_CLAIMS), raising=False)
    a = client.post("/api/auth/guest", json={"id_token": "t"}).json()
    b = client.post("/api/auth/guest", json={"id_token": "t"}).json()
    assert a["user"]["id"] == b["user"]["id"]


def test_guest_rejects_non_anonymous_provider(client, desktop, monkeypatch):
    """A real Sorcery token must NOT be able to skip the Labs-account
    gate through the guest endpoint."""
    monkeypatch.setattr(client.app.state, "firebase_verifier", _AnonVerifier({
        "sub": "real-uid",
        "email": "ada@example.com",
        "firebase": {"sign_in_provider": "google.com"},
    }), raising=False)
    r = client.post("/api/auth/guest", json={"id_token": "t"})
    assert r.status_code == 403


def test_guest_anonymous_still_404_on_server(client, monkeypatch):
    monkeypatch.setattr(client.app.state, "firebase_verifier", _AnonVerifier(ANON_CLAIMS), raising=False)
    assert client.post(
        "/api/auth/guest", json={"id_token": "t"}).status_code == 404


def test_guest_anonymous_exempt_from_liveness_sweep(client, desktop, monkeypatch):
    """Anonymous guests have no Labs users/{uid} doc by design — the
    liveness sweep must never pick them up or it deactivates every
    guest ~15min after login."""
    monkeypatch.setattr(client.app.state, "firebase_verifier", _AnonVerifier(ANON_CLAIMS), raising=False)
    client.post("/api/auth/guest", json={"id_token": "t"})
    bound = client.app.state.liveness._bound_users()
    assert bound == []
    # a real firebase user IS still swept
    client.app.state.users.create_firebase(
        "real-user", "real-uid-1", auth_provider="google.com")
    client.app.state.sessions.issue(
        client.app.state.users.get_by_firebase_uid("real-uid-1")["id"])
    bound = client.app.state.liveness._bound_users()
    assert (bound[0][1]) == "real-uid-1"
