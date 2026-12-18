# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Sorcery Hub proxy — the app's bridge to the standalone registry:

  GET  /api/hub/status                    → liveness, never raises on hub-down
  POST /api/hub/auth/{login,logout}       → token bridge (SecretService)
  GET  /api/hub/auth/me                   → sign-in projection
  GET  /api/hub/packages[...]             → read passthrough (anon-capable)
  POST /api/hub/packages/{o}/{n}/install  → validate → CustomNodeStore
  POST /api/hub/packages/{o}/{n}/uninstall
  GET  /api/hub/installed
  */api/hub/repos/{o}/{n}[...]            → authed write passthrough

The hub itself is faked with httpx.MockTransport — the contract being
tested is OUR proxy's auth bridging, error mapping, and install pipeline,
not the registry (which has its own suite).
"""

import json

import httpx
import pytest
from fastapi.testclient import TestClient
from _auth_util import login_as as _login

NODE = {
    "node_id": "hub_upper",
    "title": "Shout",
    "function_name": "shout",
    "language": "python",
    "source_code": "def shout(value):\n    return {\"shouted\": value.upper()}\n",
    "inputs": [{"name": "value", "type": "string"}],
    "outputs": [{"name": "shouted", "type": "string"}],
}

BROKEN = {"node_id": "broken", "function_name": "gone",
          "language": "python", "source_code": "def other():\n    pass\n"}


class FakeHub:
    """Scripted stand-in for the sorcery-hub service. Records requests so
    tests can assert what auth header (if any) the proxy forwarded."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.valid_tokens = {"good-token"}
        self.users = {"alice": "pw-alice"}
        self.access_seq = 0

    def authed(self, r: httpx.Request) -> str | None:
        auth = r.headers.get("authorization", "")
        tok = auth[7:] if auth.startswith("Bearer ") else None
        return tok if tok in self.valid_tokens else None

    def __call__(self, r: httpx.Request) -> httpx.Response:
        self.requests.append(r)
        p = r.url.path

        if p == "/healthz":
            return httpx.Response(200, json={"ok": True, "service": "sorcery-hub"})

        if p == "/auth/login":
            body = json.loads(r.content)
            if self.users.get(body["username"]) != body["password"]:
                return httpx.Response(401, json={"detail": "invalid credentials"})
            tok = f"access-{self.access_seq}"
            self.access_seq += 1
            self.valid_tokens.add(tok)
            return httpx.Response(200, json={
                "access_token": tok, "refresh_token": f"refresh-{tok}",
                "token_type": "bearer", "expires_in": 3600})

        if p == "/auth/firebase":
            body = json.loads(r.content)
            if body.get("id_token") == "no-labs-doc":
                return httpx.Response(403, json={"detail": {
                    "code": "labs_account_required",
                    "message": "no Sorcery account yet",
                    "signup_url": "http://labs.test/login"}})
            if body.get("id_token") != "good-firebase-token":
                return httpx.Response(401, json={"detail": "invalid firebase token"})
            tok = f"access-{self.access_seq}"
            self.access_seq += 1
            self.valid_tokens.add(tok)
            return httpx.Response(200, json={
                "user": {"username": "ada"},
                "access_token": tok, "refresh_token": f"refresh-{tok}",
                "token_type": "bearer", "expires_in": 3600})

        if p == "/auth/refresh":
            body = json.loads(r.content)
            if not body["refresh_token"].startswith("refresh-access-"):
                return httpx.Response(401, json={"detail": "invalid refresh token"})
            tok = f"access-{self.access_seq}"
            self.access_seq += 1
            self.valid_tokens.add(tok)
            return httpx.Response(200, json={
                "access_token": tok, "refresh_token": f"refresh-{tok}",
                "token_type": "bearer", "expires_in": 3600})

        if p == "/auth/me":
            if not self.authed(r):
                return httpx.Response(401, json={"detail": "authentication required"})
            return httpx.Response(200, json={"user": {"username": "alice"}})

        if p == "/v1/packages":
            return httpx.Response(200, json={"packages": [
                {"owner": "alice", "name": "bio-tools", "id": "alice/bio-tools",
                 "display_name": "Bio Tools", "description": "d",
                 "tags": ["bio"], "visibility": "public",
                 "latest_version": "1.0.0"}]})

        if p == "/v1/packages/alice/bio-tools":
            return httpx.Response(200, json={
                "id": "alice/bio-tools", "owner": "alice",
                "name": "bio-tools", "latest_version": "1.0.0"})

        if p == "/v1/packages/alice/bio-tools/nodes":
            return httpx.Response(200, json={
                "nodes": [{**NODE, "tags": ["utils", "shout"]}, BROKEN],
                "latest_version": "1.0.0"})

        if p == "/v1/packages/alice/bio-tools/download" and r.method == "POST":
            return httpx.Response(200, json={"recorded": True})

        if p == "/v1/packages/alice/missing":
            return httpx.Response(404, json={"detail": "package not found"})

        if p == "/v1/repos/alice/new-pack" and r.method == "POST":
            if not self.authed(r):
                return httpx.Response(401, json={"detail": "authentication required"})
            return httpx.Response(201, json={"created": "alice/new-pack"})

        return httpx.Response(404, json={"detail": f"fake-hub 404: {p}"})


@pytest.fixture()
def hub() -> FakeHub:
    return FakeHub()


@pytest.fixture()
def client(tmp_path, monkeypatch, hub):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    import app.main as main
    from app.hub import client as hub_client

    def fake_client(
        base_url: str, timeout: httpx.Timeout | None = None,
    ) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=base_url, transport=httpx.MockTransport(hub),
            timeout=timeout or hub_client.TIMEOUT)

    monkeypatch.setattr(hub_client, "_client", fake_client)

    with TestClient(main.app) as c:
        c.app.state.users.create("root", "root-password-1", is_admin=True)
        r = _login(c, "root")
        assert r.status_code == 200, r.text
        c.headers["Authorization"] = f"Bearer {r.json()['token']}"
        yield c


def login(c: TestClient):
    r = c.post("/api/hub/auth/login",
               json={"username": "alice", "password": "pw-alice"})
    assert r.status_code == 200, r.text
    return r


class TestStatus:
    def test_reports_reachable_and_signed_out(self, client):
        r = client.get("/api/hub/status")
        assert r.status_code == 200
        d = r.json()
        assert d["reachable"] is True
        assert d["service"]["service"] == "sorcery-hub"
        assert d["signed_in"] is False

    def test_requires_auth(self, tmp_path, monkeypatch):
        monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "d2"))
        from app.main import app
        with TestClient(app) as c:
            assert c.get("/api/hub/status").status_code == 401


class TestAuthBridge:
    def test_login_stores_and_me_reports(self, client):
        login(client)
        me = client.get("/api/hub/auth/me").json()
        assert me["signed_in"] is True
        assert me["username"] == "alice"

    def test_bad_password_propagates(self, client):
        r = client.post("/api/hub/auth/login",
                        json={"username": "alice", "password": "wrong"})
        assert r.status_code == 401
        assert "invalid credentials" in r.json()["detail"]

    def test_logout_clears(self, client):
        login(client)
        assert client.post("/api/hub/auth/logout").json()["signed_in"] is False
        assert client.get("/api/hub/auth/me").json()["signed_in"] is False

    def test_firebase_signin_stores_pair(self, client, hub):
        r = client.post("/api/hub/auth/firebase",
                        json={"id_token": "good-firebase-token"})
        assert r.status_code == 200, r.text
        assert r.json() == {"signed_in": True, "username": "ada",
                            "expires_in": 3600}
        # the issued token is stored — subsequent hub calls carry it
        assert client.get("/api/hub/auth/me").json()["signed_in"] is True
        # the hub saw the id_token, never a studio credential
        fwd = next(r for r in hub.requests if r.url.path == "/auth/firebase")
        assert json.loads(fwd.content) == {"id_token": "good-firebase-token"}

    def test_firebase_signin_via_header(self, client):
        r = client.post("/api/hub/auth/firebase", json={},
                        headers={"x-firebase-token": "good-firebase-token"})
        assert r.status_code == 200
        assert r.json()["username"] == "ada"

    def test_firebase_missing_token_400(self, client):
        assert client.post("/api/hub/auth/firebase",
                           json={}).status_code == 400

    def test_firebase_labs_required_passthrough(self, client):
        r = client.post("/api/hub/auth/firebase",
                        json={"id_token": "no-labs-doc"})
        assert r.status_code == 403
        assert r.json()["detail"]["code"] == "labs_account_required"


class TestReadPassthrough:
    def test_list_anonymous_ok(self, client, hub):
        r = client.get("/api/hub/packages")
        assert r.status_code == 200
        assert r.json()["packages"][0]["id"] == "alice/bio-tools"

    def test_query_params_forwarded(self, client, hub):
        client.get("/api/hub/packages", params={"q": "bio", "limit": 5})
        assert "q=bio" in str(hub.requests[-1].url)

    def test_detail_and_sub_routes(self, client):
        assert client.get("/api/hub/packages/alice/bio-tools").status_code == 200
        nodes = client.get("/api/hub/packages/alice/bio-tools/nodes").json()
        assert len(nodes["nodes"]) == 2

    def test_hub_404_detail_propagates(self, client):
        r = client.get("/api/hub/packages/alice/missing")
        assert r.status_code == 404
        assert r.json()["detail"] == "package not found"


class TestWritePassthrough:
    def test_repo_create_requires_hub_login(self, client):
        r = client.post("/api/hub/repos/alice/new-pack", json={})
        assert r.status_code == 401
        assert "sign in" in r.json()["detail"]

    def test_repo_create_attaches_stored_token(self, client, hub):
        login(client)
        r = client.post("/api/hub/repos/alice/new-pack", json={})
        assert r.status_code == 201
        assert hub.requests[-1].headers["authorization"].startswith("Bearer ")


class TestInstall:
    def test_install_healthy_skips_broken(self, client, hub):
        r = client.post("/api/hub/packages/alice/bio-tools/install", json={})
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["installed"] == 1
        assert d["skipped"] == ["broken"]
        # nodes landed in the caller's custom-node store
        mine = client.get("/api/hub/installed").json()["packs"]
        assert mine[0]["id"] == "alice/bio-tools"
        assert mine[0]["version"] == "1.0.0"
        # telemetry fired
        assert any(str(q.url.path).endswith("/download")
                   for q in hub.requests)

    def test_uninstall_removes_nodes(self, client):
        client.post("/api/hub/packages/alice/bio-tools/install", json={})
        r = client.post("/api/hub/packages/alice/bio-tools/uninstall")
        assert r.json()["removed"] == 1
        assert client.get("/api/hub/installed").json()["packs"] == []

    def test_backfills_tags_on_list(self, client, hub):
        """Entries installed before `tags` was persisted self-heal: the
        /api/orch/nodes listing fetches the pack spec once and patches
        tags in — the canvas's tag chips need no reinstall."""
        r = client.post("/api/orch/nodes/install",
                        json={"pack": "alice/bio-tools", "nodes": [NODE]})
        assert r.status_code == 200, r.text

        lst = client.get("/api/orch/nodes").json()["nodes"]
        assert lst[0]["tags"] == ["utils", "shout"]

        # healed entries are permanent — a second list never refetches
        fetches = [q for q in hub.requests
                   if q.url.path.endswith("/bio-tools/nodes")]
        client.get("/api/orch/nodes")
        assert [q for q in hub.requests
                if q.url.path.endswith("/bio-tools/nodes")] == fetches

    def test_backfill_resolves_bare_pack_names(self, client, hub):
        """Manually uploaded packs carry the bare name ('rdkit', not
        'sorcerylab/rdkit') — it resolves through hub search by exact
        package name, then heals tags the same way."""
        client.post("/api/orch/nodes/install",
                    json={"pack": "bio-tools", "nodes": [NODE]})
        lst = client.get("/api/orch/nodes").json()["nodes"]
        assert lst[0]["tags"] == ["utils", "shout"]

    def test_hub_down_leaves_untagged_entries_alone(self, client, hub):
        """An unreachable/absent pack must not stall or fail the
        palette feed — entries come back untouched."""
        client.post("/api/orch/nodes/install",
                    json={"pack": "alice/missing", "nodes": [NODE]})
        lst = client.get("/api/orch/nodes").json()["nodes"]
        assert not lst[0].get("tags")

    def test_install_requires_sorcery_auth(self, tmp_path, monkeypatch):
        monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "d3"))
        from app.main import app
        with TestClient(app) as c:
            assert c.post(
                "/api/hub/packages/a/b/install", json={}).status_code == 401

