# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""RUNE proxy routes — user_id is injected server-side, transport
failure is a 503 (never a 500), unconfigured is a 503, and the
server's payload passes through verbatim otherwise."""

import pytest
from fastapi.testclient import TestClient

from app.main import app
from _auth_util import login_as


@pytest.fixture()
def client():
    with TestClient(app) as c:
        yield c


@pytest.fixture()
def token(client):
    try:
        client.app.state.users.create("testuser", "test-password-1")
    except Exception:
        pass  # the shared app keeps users across tests in a module
    r = login_as(client, "testuser")
    return r.json()["token"]


def auth(token):
    return {"authorization": f"Bearer {token}"}


@pytest.fixture(autouse=True)
def _enable_rune(monkeypatch):
    monkeypatch.setenv("SORCERY_RUNE", "1")
    monkeypatch.setenv("SORCERY_RUNE_TELEMETRY", "1")


def test_disabled_by_default_is_503(client, token, monkeypatch):
    monkeypatch.delenv("SORCERY_RUNE", raising=False)
    monkeypatch.delenv("SORCERY_RUNE_TELEMETRY", raising=False)
    r = client.post("/api/rune/suggest", json={"source_type": "custom:x"},
                    headers=auth(token))
    assert r.status_code == 503
    assert "disabled" in r.json()["detail"]


def test_unconfigured_is_503(client, token, monkeypatch):
    from app.routes.rune import rune_router
    # resolve() re-reads env/config every call — patch the function itself
    monkeypatch.setattr(rune_router, "resolve",
                        lambda: type("EP", (), {"rune_url": None})())
    r = client.post("/api/rune/suggest", json={"source_type": "custom:x"},
                    headers=auth(token))
    assert r.status_code == 503
    assert "not configured" in r.json()["detail"]


def test_transport_failure_is_503_not_500(client, token, monkeypatch):
    from app.routes.rune import rune_router
    monkeypatch.setattr(
        rune_router, "resolve",
        lambda: type("EP", (), {"rune_url": "http://127.0.0.1:1"})())
    # nothing listens on port 1 — a connection-refused transport failure
    r = client.post("/api/rune/suggest", json={"source_type": "custom:x"},
                    headers=auth(token))
    assert r.status_code == 503
    assert "unreachable" in r.json()["detail"]


def test_wiring_route_passes_pairs_and_user(client, token, monkeypatch):
    from app.routes.rune import rune_router
    monkeypatch.setattr(
        rune_router, "resolve",
        lambda: type("EP", (), {"rune_url": "http://rune.test"})())
    seen = {}

    def fake_wiring(url, user_id, pairs):
        seen.update(url=url, user_id=user_id, pairs=pairs)
        return {"task": "wiring", "pairs": [
            {"source_type": "custom:a", "target_type": "custom:b",
             "possible": True, "score": 2.0, "confidence": 0.8,
             "connect": {"source_port": "out", "target_port": "in",
                         "port_confidence": 1.0}},
        ]}

    monkeypatch.setattr(rune_router, "suggest_wiring", fake_wiring)
    r = client.post("/api/rune/wiring",
                    json={"pairs": [{"source_type": "custom:a",
                                     "target_type": "custom:b"}]},
                    headers=auth(token))
    assert r.status_code == 200
    body = r.json()
    assert body["pairs"][0]["confidence"] == 0.8
    assert seen["pairs"] == [{"source_type": "custom:a", "target_type": "custom:b"}]
    # user identity is the session's, never the client's


def test_user_id_injected_server_side(client, token, monkeypatch):
    from app.routes.rune import rune_router
    monkeypatch.setattr(
        rune_router, "resolve",
        lambda: type("EP", (), {"rune_url": "http://rune.test"})())
    seen = {}

    def fake_suggest(url, user_id, source_type, **kw):
        seen.update(url=url, user_id=user_id, source_type=source_type, **kw)
        return {"suggestions": [{"type": "custom:a", "score": 1.0}],
                "personalized": False}

    monkeypatch.setattr(rune_router, "suggest_next", fake_suggest)
    r = client.post("/api/rune/suggest",
                    json={"source_type": "custom:b", "top_k": 3},
                    headers=auth(token))
    assert r.status_code == 200
    body = r.json()
    # the server payload passes through verbatim
    assert body["suggestions"][0]["type"] == "custom:a"
    # the caller never supplies user_id — the session user's id is what
    # the recommender sees (spoofing personalization is impossible)
    user = client.app.state.users.get_by_username("testuser")
    assert seen["user_id"] == user["id"]
    assert seen["source_type"] == "custom:b"
    assert seen["top_k"] == 3


def test_anonymous_rejected(client):
    r = client.post("/api/rune/suggest", json={"source_type": "custom:x"})
    assert r.status_code in (401, 403)


def test_feedback_user_id_injected_and_payload_passed(client, token, monkeypatch):
    from app.routes.rune import rune_router
    monkeypatch.setattr(
        rune_router, "resolve",
        lambda: type("EP", (), {"rune_url": "http://rune.test"})())
    seen = {}

    def fake_feedback(url, user_id, kind, **kw):
        seen.update(url=url, user_id=user_id, kind=kind, **kw)
        return {"ok": True}

    monkeypatch.setattr(rune_router, "send_feedback", fake_feedback)
    r = client.post(
        "/api/rune/feedback",
        json={
            "kind": "reject",
            "source_type": "custom:a",
            "candidate_type": "custom:b",
            "rank_shown": 2,
            "meta": {"surface": "ghost"},
            # spoof attempt — the schema does not even carry user_id
            "user_id": "somebody-else",
        },
        headers=auth(token),
    )
    # extra user_id is ignored by the pydantic model; authentication wins
    assert r.status_code == 200
    user = client.app.state.users.get_by_username("testuser")
    assert seen["user_id"] == user["id"]
    assert seen["kind"] == "reject"
    assert seen["source_type"] == "custom:a"
    assert seen["candidate_type"] == "custom:b"
    assert seen["rank_shown"] == 2
    assert seen["meta"] == {"surface": "ghost"}


def test_transition_user_id_injected_and_payload_passed(client, token, monkeypatch):
    from app.routes.rune import rune_router
    monkeypatch.setattr(
        rune_router, "resolve",
        lambda: type("EP", (), {"rune_url": "http://rune.test"})())
    seen = {}

    def fake_transition(url, user_id, source_type, target_type):
        seen.update(
            url=url, user_id=user_id,
            source_type=source_type, target_type=target_type,
        )
        return {"ok": True}

    monkeypatch.setattr(rune_router, "send_transition", fake_transition)
    r = client.post(
        "/api/rune/transition",
        json={"source_type": "custom:a", "target_type": "custom:b"},
        headers=auth(token),
    )
    assert r.status_code == 200
    user = client.app.state.users.get_by_username("testuser")
    assert seen["user_id"] == user["id"]
    assert seen["source_type"] == "custom:a"
    assert seen["target_type"] == "custom:b"


def test_feedback_unreachable_is_503_not_500(client, token, monkeypatch):
    from app.routes.rune import rune_router
    monkeypatch.setattr(
        rune_router, "resolve",
        lambda: type("EP", (), {"rune_url": "http://127.0.0.1:1"})())
    r = client.post(
        "/api/rune/feedback",
        json={"kind": "accept", "source_type": "custom:a", "candidate_type": "custom:b"},
        headers=auth(token),
    )
    assert r.status_code == 503


def test_feedback_anonymous_rejected(client):
    r = client.post("/api/rune/feedback", json={"kind": "accept"})
    assert r.status_code in (401, 403)
    r = client.post("/api/rune/transition", json={"source_type": "a", "target_type": "b"})
    assert r.status_code in (401, 403)
