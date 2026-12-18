# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Local draft packages — authoring without a hub sign-in:

  GET/POST   /api/hub/local/packages          → list / create
  GET/PATCH/DELETE /local/packages/{name}     → detail / meta / delete
  PUT        /local/packages/{name}/{readme,install-sh}
  POST/DELETE /local/packages/{name}/nodes    → validated save / remove
  POST       /local/packages/{name}/install   → validate → CustomNodeStore
  POST       /local/packages/{name}/uninstall → pack-tag removal
  POST       /local/packages/{name}/publish   → push to registry + tag

Everything but /publish works signed-OUT of the hub — the drafts live in
the user's own settings store. Publish needs the stored hub token
(auth_required → 401 so the UI can open the sign-in dialog).
"""

import json

import httpx
import pytest
from fastapi.testclient import TestClient
from _auth_util import login_as as _login

NODE = {
    "function_name": "shout",
    "title": "Shout",
    "language": "python",
    "source_code": "def shout(value):\n    return {\"shouted\": value.upper()}\n",
    "inputs": [{"name": "value", "type": "string"}],
    "outputs": [{"name": "shouted", "type": "string"}],
    "tags": ["utils"],
}

BROKEN = {"function_name": "gone", "language": "python",
          "source_code": "def other():\n    pass\n"}


class FakeHub:
    """Records authed writes the publish flow makes."""

    def __init__(self, *, support_batch: bool = True) -> None:
        self.requests: list[httpx.Request] = []
        self.valid_tokens = {"good-token"}
        self.support_batch = support_batch

    def authed(self, r: httpx.Request) -> str | None:
        auth = r.headers.get("authorization", "")
        tok = auth[7:] if auth.startswith("Bearer ") else None
        return tok if tok in self.valid_tokens else None

    def __call__(self, r: httpx.Request) -> httpx.Response:
        self.requests.append(r)
        p = r.url.path

        if p == "/auth/login":
            body = json.loads(r.content)
            if body["username"] != "alice" or body["password"] != "pw":
                return httpx.Response(401, json={"detail": "invalid credentials"})
            self.valid_tokens.add("access-0")
            return httpx.Response(200, json={
                "access_token": "access-0", "refresh_token": "refresh-0",
                "expires_in": 3600})

        if p == "/auth/refresh":
            return httpx.Response(401, json={"detail": "invalid refresh token"})

        if p.startswith("/v1/repos/"):
            if not self.authed(r):
                return httpx.Response(401, json={"detail": "authentication required"})
            rel = p[len("/v1/repos/"):]
            if r.method == "POST" and rel.count("/") == 1:
                return httpx.Response(201, json={"created": True, "id": rel})
            if rel.endswith("/nodes/batch"):
                if not self.support_batch:
                    return httpx.Response(404, json={"detail": "not found"})
                body = json.loads(r.content)
                return httpx.Response(201, json={
                    "ok": True, "count": len(body.get("nodes") or [])})
            if rel.endswith("/publish"):
                body = json.loads(r.content)
                return httpx.Response(201, json={
                    "id": rel.rsplit("/publish", 1)[0],
                    "version": body["version"], "tag": f"v{body['version']}"})
            return httpx.Response(200, json={"ok": True})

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
               json={"username": "alice", "password": "pw"})
    assert r.status_code == 200, r.text


def make_pack(c: TestClient, name="my-tools") -> dict:
    r = c.post("/api/hub/local/packages", json={
        "name": name, "display_name": "My Tools",
        "description": "draft pack", "license": "MIT",
        "tags": ["draft", "tools"]})
    assert r.status_code == 201, r.text
    return r.json()


class TestCrud:
    def test_create_and_list(self, client):
        p = make_pack(client)
        assert p["name"] == "my-tools"
        assert p["published_id"] is None
        packs = client.get("/api/hub/local/packages").json()["packages"]
        assert [x["name"] for x in packs] == ["my-tools"]

    def test_duplicate_and_bad_name(self, client):
        make_pack(client)
        assert client.post("/api/hub/local/packages",
                           json={"name": "my-tools"}).status_code == 409
        assert client.post("/api/hub/local/packages",
                           json={"name": "bad name!"}).status_code == 400

    def test_detail_meta_readme_install_sh(self, client):
        make_pack(client)
        p = client.patch("/api/hub/local/packages/my-tools",
                         json={"description": "v2", "tags": ["a"]})
        assert p.json()["description"] == "v2"
        assert p.json()["tags"] == ["a"]
        client.put("/api/hub/local/packages/my-tools/readme",
                   json={"content": "# Hi"})
        client.put("/api/hub/local/packages/my-tools/install-sh",
                   json={"content": "echo ok"})
        d = client.get("/api/hub/local/packages/my-tools").json()["package"]
        assert d["readme"] == "# Hi"
        assert d["install_sh"] == "echo ok"
        assert d["validation"]["total"] == 0

    def test_delete(self, client):
        make_pack(client)
        assert client.delete(
            "/api/hub/local/packages/my-tools").json()["deleted"] is True
        assert client.get(
            "/api/hub/local/packages/my-tools").status_code == 404


class TestNodes:
    def test_save_valid_node(self, client):
        make_pack(client)
        r = client.post("/api/hub/local/packages/my-tools/nodes", json=NODE)
        assert r.status_code == 201, r.text
        assert r.json()["validated"] is True
        d = client.get("/api/hub/local/packages/my-tools").json()["package"]
        assert d["nodes"][0]["function_name"] == "shout"
        assert d["validation"]["healthy"] == 1

    def test_invalid_node_422_without_force(self, client):
        make_pack(client)
        r = client.post("/api/hub/local/packages/my-tools/nodes", json=BROKEN)
        assert r.status_code == 422
        assert r.json()["detail"]["issues"]
        # force bypasses, mirroring the registry write path
        r = client.post("/api/hub/local/packages/my-tools/nodes",
                        json={**BROKEN, "force": True})
        assert r.status_code == 201
        assert r.json()["validated"] is False

    def test_node_delete_and_missing(self, client):
        make_pack(client)
        client.post("/api/hub/local/packages/my-tools/nodes", json=NODE)
        assert client.delete(
            "/api/hub/local/packages/my-tools/nodes/shout").status_code == 200
        assert client.delete(
            "/api/hub/local/packages/my-tools/nodes/shout").status_code == 404


class TestInstall:
    def test_install_and_uninstall(self, client):
        make_pack(client)
        client.post("/api/hub/local/packages/my-tools/nodes", json=NODE)
        r = client.post("/api/hub/local/packages/my-tools/install")
        assert r.status_code == 200, r.text
        assert r.json()["installed"] == 1
        assert r.json()["pack"] == "local:my-tools"
        packs = client.get("/api/hub/installed").json()["packs"]
        assert packs[0]["id"] == "local:my-tools"
        r = client.post("/api/hub/local/packages/my-tools/uninstall")
        assert r.json()["removed"] == 1

    def test_install_empty_pack_422(self, client):
        make_pack(client)
        assert client.post(
            "/api/hub/local/packages/my-tools/install").status_code == 422

    def test_install_publishes_hub_install_event(self, client):
        """Every install path lands in install_local_pack — the ws
        mirror is what lets OTHER windows/devices refresh the custom
        node palette without a manual reload."""
        make_pack(client)
        client.post("/api/hub/local/packages/my-tools/nodes", json=NODE)
        events = []
        bus = client.app.state.bus
        orig = bus.publish
        def spy(type_, data, owner=None):
            events.append((type_, data, owner))
            return orig(type_, data, owner=owner)
        bus.publish = spy
        try:
            r = client.post("/api/hub/local/packages/my-tools/install")
        finally:
            bus.publish = orig
        assert r.status_code == 200, r.text
        hits = [d for t, d, _o in events
                if t == "hub.install" and d.get("status") == "done"]
        assert hits and hits[0]["pack"] == "local:my-tools"
        assert hits[0]["installed"] == 1


def _publish_events(r):
    """Parse NDJSON progress stream from local publish."""
    assert r.headers["content-type"].startswith("application/x-ndjson"), r.text
    return [json.loads(line) for line in r.text.splitlines() if line.strip()]


def _publish_done(r):
    events = _publish_events(r)
    assert events, r.text
    assert events[-1]["phase"] == "done", events
    return events[-1]


class TestPublish:
    def test_publish_requires_hub_signin(self, client):
        make_pack(client)
        client.post("/api/hub/local/packages/my-tools/nodes", json=NODE)
        r = client.post("/api/hub/local/packages/my-tools/publish",
                        json={"version": "1.0.0"})
        assert r.status_code == 401
        assert "sign in" in r.json()["detail"]

    def test_publish_pushes_everything(self, client, hub):
        make_pack(client)
        client.post("/api/hub/local/packages/my-tools/nodes", json=NODE)
        client.put("/api/hub/local/packages/my-tools/readme",
                   json={"content": "# Readme"})
        client.put("/api/hub/local/packages/my-tools/install-sh",
                   json={"content": "echo setup"})
        login(client)
        r = client.post("/api/hub/local/packages/my-tools/publish",
                        json={"version": "1.0.0", "changelog": "first"})
        assert r.status_code == 200, r.text
        events = _publish_events(r)
        phases = [e["phase"] for e in events]
        assert "create" in phases and "node" in phases and "tag" in phases
        d = _publish_done(r)
        assert d["id"] == "alice/my-tools"
        assert d["version"] == "1.0.0"

        paths = [q.url.path for q in hub.requests]
        assert "/v1/repos/alice/my-tools" in paths                      # create
        assert "/v1/repos/alice/my-tools/manifest" in paths
        assert "/v1/repos/alice/my-tools/readme" in paths
        assert "/v1/repos/alice/my-tools/file" in paths                 # install.sh
        assert "/v1/repos/alice/my-tools/nodes/batch" in paths
        assert "/v1/repos/alice/my-tools/nodes" not in paths            # no per-node
        assert "/v1/repos/alice/my-tools/publish" in paths
        # every hub write carried the stored token
        for q in hub.requests:
            if q.url.path.startswith("/v1/"):
                assert q.headers["authorization"].startswith("Bearer ")

        # the draft is marked published — card can show its cloud link
        pkg = client.get("/api/hub/local/packages/my-tools").json()["package"]
        assert pkg["published_id"] == "alice/my-tools"
        assert pkg["latest_version"] == "1.0.0"

    def test_publish_falls_back_to_per_node_without_batch(self, client, hub):
        """Older hubs without /nodes/batch still publish via per-node POSTs."""
        hub.support_batch = False
        make_pack(client)
        client.post("/api/hub/local/packages/my-tools/nodes", json=NODE)
        login(client)
        r = client.post("/api/hub/local/packages/my-tools/publish",
                        json={"version": "1.0.0"})
        assert r.status_code == 200, r.text
        _publish_done(r)
        paths = [q.url.path for q in hub.requests]
        assert "/v1/repos/alice/my-tools/nodes/batch" in paths
        assert "/v1/repos/alice/my-tools/nodes" in paths

    def test_publish_empty_pack_422(self, client):
        make_pack(client)
        login(client)
        assert client.post("/api/hub/local/packages/my-tools/publish",
                           json={"version": "1.0.0"}).status_code == 422

    def test_publish_propagates_environment(self, client, hub):
        make_pack(client)
        client.patch("/api/hub/local/packages/my-tools", json={
            "environment": {"manager": "venv", "name": "my-env",
                            "pip": ["requests"]}})
        client.post("/api/hub/local/packages/my-tools/nodes", json=NODE)
        login(client)
        r = client.post("/api/hub/local/packages/my-tools/publish",
                        json={"version": "1.0.0"})
        assert r.status_code == 200, r.text
        _publish_done(r)
        manifests = [q for q in hub.requests
                     if q.url.path.endswith("/manifest")]
        assert manifests, "manifest PATCH missing"
        assert json.loads(manifests[-1].content)["environment"]["name"] \
            == "my-env"

    def test_publish_pushes_icon(self, client, hub):
        make_pack(client)
        client.post("/api/hub/local/packages/my-tools/nodes", json=NODE)
        client.put("/api/hub/local/packages/my-tools/icon",
                   json={"content_b64": "aGk=", "mime": "image/png"})
        login(client)
        r = client.post("/api/hub/local/packages/my-tools/publish",
                        json={"version": "1.0.0"})
        assert r.status_code == 200, r.text
        _publish_done(r)
        icons = [q for q in hub.requests
                 if q.url.path.endswith("/file")
                 and q.url.params.get("path") == "icon.png"]
        assert icons, "icon file push missing"
        assert json.loads(icons[-1].content)["content_b64"] == "aGk="


class TestIcon:
    def test_icon_roundtrip(self, client):
        make_pack(client)
        assert client.get("/api/hub/local/packages/my-tools/icon"
                          ).status_code == 404
        r = client.put("/api/hub/local/packages/my-tools/icon",
                       json={"content_b64": "aGVsbG8=",
                             "mime": "image/webp"})
        assert r.status_code == 200, r.text
        # summary flags it so the card knows to fetch
        pkg = client.get("/api/hub/local/packages/my-tools"
                         ).json()["package"]
        assert pkg["has_icon"] is True
        got = client.get("/api/hub/local/packages/my-tools/icon")
        assert got.status_code == 200
        assert got.content == b"hello"
        assert got.headers["content-type"].startswith("image/webp")

    def test_icon_delete(self, client):
        make_pack(client)
        client.put("/api/hub/local/packages/my-tools/icon",
                   json={"content_b64": "aGk=", "mime": "image/png"})
        assert client.delete("/api/hub/local/packages/my-tools/icon"
                             ).status_code == 200
        assert client.get("/api/hub/local/packages/my-tools/icon"
                          ).status_code == 404

    def test_icon_rejects_bad_input(self, client):
        make_pack(client)
        assert client.put("/api/hub/local/packages/my-tools/icon",
                          json={"content_b64": "aGk=",
                                "mime": "application/x-msdownload"}
                          ).status_code == 400
        assert client.put("/api/hub/local/packages/my-tools/icon",
                          json={"content_b64": "!!!not-b64!!!",
                                "mime": "image/png"}
                          ).status_code == 400


class TestEnvironment:
    """Declared `environment:` — install.sh never runs; the backend
    provisions the env and pins installed nodes to its interpreter."""

    def test_environment_roundtrip(self, client):
        client.post("/api/hub/local/packages", json={
            "name": "env-pack",
            "environment": {"manager": "venv", "name": "ep",
                            "pip": ["requests>=2"],
                            "channels": []}})
        d = client.get("/api/hub/local/packages/env-pack").json()["package"]
        assert d["environment"]["name"] == "ep"
        assert d["environment"]["pip"] == ["requests>=2"]

        r = client.patch("/api/hub/local/packages/env-pack",
                         json={"environment": {"manager": "venv",
                                               "name": "ep2"}})
        assert r.json()["environment"]["name"] == "ep2"
        # explicit null clears
        r = client.patch("/api/hub/local/packages/env-pack",
                         json={"environment": None})
        assert r.json()["environment"] is None

    def test_environment_validation(self, client):
        assert client.post("/api/hub/local/packages", json={
            "name": "bad-env",
            "environment": {"manager": "apt", "name": "x"},
        }).status_code == 400
        assert client.post("/api/hub/local/packages", json={
            "name": "bad-env2",
            "environment": {"manager": "conda"},   # name required
        }).status_code == 400

    def test_install_provisions_venv(self, client):
        """Real provisioning — `python -m venv` works offline; empty dep
        lists keep the test hermetic (no conda/pip network needed)."""
        r = client.post("/api/hub/local/packages", json={
            "name": "env-pack",
            "environment": {"manager": "venv", "name": "env-pack-env"}})
        assert r.status_code == 201, r.text
        client.post("/api/hub/local/packages/env-pack/nodes", json=NODE)
        r = client.post("/api/hub/local/packages/env-pack/install")
        assert r.status_code == 200, r.text
        env = r.json()["environment"]
        assert env["id"] == "venv:env-pack-env"
        assert env["status"] == "created"
        assert env["python"].endswith(("bin/python", "bin/python3"))

        # the installed node pins the env interpreter
        uid = client.app.state.users.get_by_username("root")["id"]
        nodes = (client.app.state.user_ctx.store_for(uid)
                 .get_setting("custom_nodes"))
        entry = next(iter(nodes.values()))
        assert entry["env"]["python"] == env["python"]

        # second install — env already exists, no rebuild
        r = client.post("/api/hub/local/packages/env-pack/install")
        assert r.json()["environment"]["status"] == "existing"

    def test_install_failed_provision_502(self, client):
        """A dep that can't install → the provision job fails → the whole
        install 502s instead of landing nodes that can never run."""
        client.post("/api/hub/local/packages", json={
            "name": "fail-pack",
            "environment": {"manager": "venv", "name": "fail-env",
                            "pip": ["no-such-pkg-sorcery-test-zz"]}})
        client.post("/api/hub/local/packages/fail-pack/nodes", json=NODE)
        r = client.post("/api/hub/local/packages/fail-pack/install")
        assert r.status_code == 502, r.text
        detail = r.json()["detail"]
        assert "pip install failed" in detail["message"]
        assert detail["log_tail"]
        # nothing half-installed
        assert client.get("/api/hub/installed").json()["packs"] == []

    def test_install_runs_install_sh(self, client):
        """No declared environment → the pack's own install.sh runs as a
        tracked job, in a per-user workdir."""
        make_pack(client)
        client.post("/api/hub/local/packages/my-tools/nodes", json=NODE)
        client.put("/api/hub/local/packages/my-tools/install-sh",
                   json={"content": "echo provisioned > ran.txt"})
        r = client.post("/api/hub/local/packages/my-tools/install")
        assert r.status_code == 200, r.text
        env = r.json()["environment"]
        assert env["status"] == "script" and env["jobs"]

        # the script actually ran, inside its scratch workdir
        uid = client.app.state.users.get_by_username("root")["id"]
        workdir = (client.app.state.config.data_dir / "users" / uid
                   / "pack-install" / "local-my-tools")
        assert (workdir / "ran.txt").read_text().strip() == "provisioned"

    def test_install_sh_failure_502(self, client):
        make_pack(client)
        client.post("/api/hub/local/packages/my-tools/nodes", json=NODE)
        client.put("/api/hub/local/packages/my-tools/install-sh",
                   json={"content": "echo boom >&2\nexit 3"})
        r = client.post("/api/hub/local/packages/my-tools/install")
        assert r.status_code == 502
        assert "install.sh failed" in r.json()["detail"]["message"]
        assert any("boom" in l for l in r.json()["detail"]["log_tail"])
        # the failed provision didn't land nodes
        assert client.get("/api/hub/installed").json()["packs"] == []
