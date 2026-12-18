# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Routines REST surface — CRUD, runs, versions, approvals over HTTP.
TestClient boots the real lifespan (scheduler included); the runner
never streams because no provider is wired — runs are asserted at the
row level, not the model level."""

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


def _spec(**over):
    s = {"name": "nightly", "instructions": "check the dir",
         "trigger_kind": "manual", "cooldown_s": 0}
    s.update(over)
    return s


def _create(client, **over):
    r = client.post("/api/agent/routines", json=_spec(**over))
    assert r.status_code == 201, r.text
    return r.json()["routine"]


def test_create_and_list(client):
    r = _create(client)
    assert r["id"].startswith("rt-")
    got = client.get("/api/agent/routines").json()["routines"]
    assert [x["id"] for x in got] == [r["id"]]


def test_create_requires_auth(client):
    c = TestClient(client.app)
    r = c.post("/api/agent/routines", json=_spec())
    assert r.status_code == 401


def test_get_404(client):
    assert client.get("/api/agent/routines/rt-nope").status_code == 404


def test_create_validates(client):
    r = client.post("/api/agent/routines",
                    json=_spec(instructions=""))
    assert r.status_code == 422


def test_patch(client):
    r = _create(client, name="before")
    r2 = client.patch(f"/api/agent/routines/{r['id']}",
                      json={"name": "after"})
    assert r2.json()["routine"]["name"] == "after"


def test_delete(client):
    r = _create(client)
    assert client.delete(f"/api/agent/routines/{r['id']}").status_code == 200
    assert client.get(f"/api/agent/routines/{r['id']}").status_code == 404


def test_manual_run(client):
    r = _create(client)
    resp = client.post(f"/api/agent/routines/{r['id']}/run")
    assert resp.status_code == 200, resp.text
    run = resp.json()["run"]
    assert run["fired_by"] == "manual"
    assert run["status"] in ("queued", "running")


def test_runs_listed(client):
    r = _create(client)
    client.post(f"/api/agent/routines/{r['id']}/run")
    runs = client.get(f"/api/agent/routines/{r['id']}/runs").json()["runs"]
    assert runs


def test_versions_and_restore(client):
    r = _create(client, name="v1")
    client.patch(f"/api/agent/routines/{r['id']}", json={"name": "v2"})
    vs = client.get(f"/api/agent/routines/{r['id']}/versions").json()
    assert len(vs["versions"]) == 2
    back = client.post(
        f"/api/agent/routines/{r['id']}/restore/1").json()["routine"]
    assert back["name"] == "v1"


def test_cancel(client):
    r = _create(client)
    resp = client.post(f"/api/agent/routines/{r['id']}/cancel")
    assert resp.status_code == 200


def test_approvals_empty(client):
    got = client.get("/api/agent/approvals").json()["approvals"]
    assert got == []


def test_resolve_approval_404(client):
    r = client.post("/api/agent/approvals/ra-x/resolve",
                    json={"approved": True})
    assert r.status_code == 404


def test_watch_registers_folder(client, tmp_path):
    uid = client.app.state.users.get(
        client.app.state.sessions.verify(
            client.headers["Authorization"][7:])["user_id"])["id"]
    wdir = client.app.state.user_ctx.workspace_dir(uid) / "watched"
    wdir.mkdir(parents=True)
    r = _create(client, trigger_kind="watch",
                trigger_detail={"path": str(wdir)})
    # the path became a workspace folder so the watcher can see it
    mgr = client.app.state.user_ctx.workspaces_for(uid)
    paths = [str(f.path) for f in mgr.list()]
    assert any("watched" in p for p in paths)


def test_mention_catalog_includes_routines(client):
    r = _create(client, name="mentionable")
    got = client.get("/api/agent/mentions").json()
    assert any(x["id"] == r["id"] for x in got["routines"])


def test_chat_mention_publishes(client, monkeypatch):
    r = _create(client, trigger_kind="mention")
    sess = client.post("/api/agent/sessions",
                       json={"title": "t"}).json()
    seen = []
    bus = client.app.state.bus
    orig = bus.publish

    def spy(t, d, owner=None):
        if t == "chat.mention":
            seen.append(d)
        return orig(t, d, owner=owner)
    monkeypatch.setattr(bus, "publish", spy)
    client.post(
        f"/api/agent/sessions/{sess['id']}/messages",
        json={"content": "hey @agent",
              "meta": {"mentions": [{"type": "agent", "id": r["id"]}]}})
    assert seen and seen[0]["routine_id"] == r["id"]


def test_scheduler_started(client):
    assert client.app.state.routine_scheduler is not None
    assert client.app.state.routine_scheduler._tasks


def test_schedule_create_sets_next(client):
    r = _create(client, trigger_kind="schedule",
                trigger_detail={"kind": "interval", "interval_s": 3600})
    assert r["next_run_at"] is not None


def test_owner_isolation(client):
    """A second user's routines never appear in the first user's
    store — different per-user sqlite files entirely."""
    r = _create(client)
    u2 = client.app.state.users.create("other", "other-password-1")
    # mint second user's store — same API, different uid
    store2 = client.app.state.user_ctx.store_for(u2["id"])
    from app.agent import routines as R
    assert R.list_routines(store2) == []


# -- POST /routines/compile ---------------------------------------------

class _FakeProv:
    name = "fake"

    def __init__(self, text="", error=""):
        self.text, self.error, self.msgs, self.model = text, error, None, None

    async def stream(self, messages, *, tools=None, model="", options=None):
        from app.agent.providers.base import StreamEvent
        self.msgs, self.model = messages, model
        if self.error:
            yield StreamEvent(kind="error", error=self.error)
        else:
            yield StreamEvent(kind="delta", text=self.text)


class _FakeReg:
    def __init__(self, p):
        self.p = p

    def provider_for(self, spec):
        return self.p


def _wire(client, prov):
    client.app.state.agent_runner.registry = _FakeReg(prov)


def test_compile_returns_spec_questions_resolved(client):
    prov = _FakeProv('{"trigger_kind":"watch",'
                     '"trigger_detail":{"path":"data/samples"},'
                     '"questions":[{"id":"pipeline","question":"Which pipeline?",'
                     '"placeholder":"qc.nf","required":false}],'
                     '"resolved":[{"item":"folder","value":"data/samples"}]}')
    _wire(client, prov)
    r = client.post("/api/agent/routines/compile", json={
        "instructions": "run new samples in this folder",
        "model": "fake:m"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["spec"]["trigger_kind"] == "watch"
    assert body["questions"][0]["id"] == "pipeline"
    assert body["resolved"] == [{"item": "folder", "value": "data/samples"}]
    assert prov.model == "fake:m"
    # the workspace listing rides along
    assert "<workspace>" in prov.msgs[1]["content"]


def test_compile_empty_model_follows_user_default(client):
    prov = _FakeProv("{}")
    _wire(client, prov)
    uid = client.get("/api/auth/me").json()["id"]
    client.app.state.user_ctx.store_for(uid).set_setting(
        "agent.model", "fake:chat-default", scope="user")
    r = client.post("/api/agent/routines/compile",
                    json={"instructions": "x"})
    assert r.status_code == 200, r.text
    assert prov.model == "fake:chat-default"


def test_compile_provider_error_is_502(client):
    _wire(client, _FakeProv(error="no key"))
    r = client.post("/api/agent/routines/compile",
                    json={"instructions": "x", "model": "fake:m"})
    assert r.status_code == 502
    assert "no key" in r.json()["detail"]


def test_compile_requires_instructions_and_auth(client):
    assert client.post("/api/agent/routines/compile",
                       json={"instructions": "  "}).status_code == 400
    c = TestClient(client.app)
    assert c.post("/api/agent/routines/compile",
                  json={"instructions": "x"}).status_code == 401


def test_compile_proposal_is_not_persisted(client):
    _wire(client, _FakeProv('{"trigger_kind":"manual"}'))
    client.post("/api/agent/routines/compile",
                json={"instructions": "x", "model": "fake:m"})
    assert client.get("/api/agent/routines").json()["routines"] == []


def test_compile_passes_transcript_to_model(client):
    prov = _FakeProv('{"message":"ok"}')
    _wire(client, prov)
    r = client.post("/api/agent/routines/compile", json={
        "instructions": "research hourly", "model": "fake:m",
        "transcript": [{"role": "assistant", "text": "Which angle?"},
                       {"role": "user", "text": "single-cell"}]})
    assert r.status_code == 200, r.text
    assert [m["role"] for m in prov.msgs] == [
        "system", "user", "assistant", "user"]
    assert r.json()["message"] == "ok"


def test_compile_forwards_current_settings(client):
    prov = _FakeProv("{}")
    _wire(client, prov)
    r = client.post("/api/agent/routines/compile", json={
        "instructions": "x", "model": "fake:m",
        "transcript": [{"role": "user", "text": "data/rnaseq"}],
        "current": {"context": ["data/rnaseq"]}})
    assert r.status_code == 200, r.text
    assert "<current_settings>" in prov.msgs[-1]["content"]
    assert "data/rnaseq" in prov.msgs[-1]["content"]


def _uid(client) -> str:
    r = client.get("/api/auth/me")
    assert r.status_code == 200
    return r.json()["id"]


def test_watch_path_confined_to_user_root(client):
    """A watch on / would register the whole host as a workspace folder
    — server tier (the test default) confines routine paths to the
    user's root, same as the workspaces route."""
    r = client.post("/api/agent/routines", json=_spec(
        trigger_kind="watch", trigger_detail={"path": "/"}))
    assert r.status_code == 422
    folders = client.get("/api/workspaces").json()
    assert not any(f["path"] == "/" for f in folders)


def test_watch_path_inside_root_ok(client):
    root = client.app.state.user_ctx.workspace_dir(_uid(client))
    r = client.post("/api/agent/routines", json=_spec(
        trigger_kind="watch", trigger_detail={"path": str(root)}))
    assert r.status_code == 201, r.text
    assert any(f["path"] == str(root)
               for f in client.get("/api/workspaces").json())


def test_patch_cannot_escape_root(client):
    r = _create(client)
    p = client.patch(f"/api/agent/routines/{r['id']}", json={
        "trigger_kind": "watch", "trigger_detail": {"path": "/etc"}})
    assert p.status_code == 422


def test_hook_write_zone_and_context_confined(client):
    root = str(client.app.state.user_ctx.workspace_dir(_uid(client)))
    for spec in (
        _spec(hooks=[{"kind": "file_created", "path": "/etc"}]),
        _spec(write_zone=["/"]),
        _spec(context=["/etc/passwd"]),
    ):
        r = client.post("/api/agent/routines", json=spec)
        assert r.status_code == 422, r.text
    # inside-root versions of each still pass
    r = client.post("/api/agent/routines", json=_spec(
        trigger_kind="watch", trigger_detail={"path": root},
        hooks=[{"kind": "file_created", "path": root}],
        write_zone=[root], context=[root]))
    assert r.status_code == 201, r.text
