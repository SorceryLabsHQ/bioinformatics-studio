# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""db=hub — the agent's Extension Hub surface.

The registry is faked with httpx.MockTransport, so what's under test is
OUR side: the catalog ops, the canonical install pipeline they drive,
and the post-install verification the agent relies on. The registry has
its own suite (extension-hub-service).

Contract worth pinning:
  • install goes through the pack's declared environment / install.sh
    path — the agent never runs either itself
  • installs are detached (install_id + poll), with a live log
  • verify compares the install record with the local palette
"""

import asyncio
import time
from types import SimpleNamespace

import httpx
import pytest

from app.agent.catalog import CatalogError, dispatch, op_class
from app.core.bus import EventBus
from app.core.store import Store
from app.hub import client as hub_client
from app.hub import installer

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
    """Scripted registry — records every request so tests can assert what
    the agent actually asked for."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []

    def __call__(self, r: httpx.Request) -> httpx.Response:
        self.requests.append(r)
        p = r.url.path

        if p == "/v1/packages":
            return httpx.Response(200, json={"packages": [
                {"owner": "alice", "name": "bio-tools", "id": "alice/bio-tools",
                 "display_name": "Bio Tools", "description": "shouting",
                 "tags": ["bio"], "visibility": "public",
                 "latest_version": "1.0.0"}]})

        if p == "/v1/packages/alice/bio-tools":
            return httpx.Response(200, json={
                "id": "alice/bio-tools", "owner": "alice",
                "name": "bio-tools", "display_name": "Bio Tools",
                "latest_version": "1.0.0", "tags": ["bio"]})

        if p == "/v1/packages/alice/bio-tools/nodes":
            return httpx.Response(200, json={
                "nodes": [{**NODE, "tags": ["utils"]}, BROKEN],
                "latest_version": "1.0.0"})

        if p == "/v1/packages/alice/bio-tools/readme":
            return httpx.Response(200, json={
                "readme": "# Bio Tools\n\nUse `shout` for case work.\n"})

        if p == "/v1/packages/alice/bio-tools/tree":
            return httpx.Response(200, json={
                "entries": [{"path": "install.sh"}, {"path": "manifest.json"}]})

        if p == "/v1/packages/alice/bio-tools/file":
            path = r.url.params.get("path")
            if path == "install.sh":
                return httpx.Response(200, json={
                    "content": 'ENV_NAME="bio-tools"\nconda create -n "$ENV_NAME"\n'})
            return httpx.Response(404, json={"detail": f"no file {path}"})

        if p == "/v1/packages/alice/bio-tools/versions":
            return httpx.Response(200, json={"versions": [
                {"version": "1.0.0", "tag": "v1.0.0"}]})

        if p == "/v1/packages/alice/bio-tools/download":
            return httpx.Response(200, json={"recorded": True})

        return httpx.Response(404, json={"detail": f"fake-hub 404: {p}"})


class _UserCtx:
    """One store for every user id — the tests run as a single user."""

    def __init__(self, store: Store) -> None:
        self.store = store

    def store_for(self, uid: str) -> Store:
        return self.store


class _Secrets:
    def __init__(self) -> None:
        self.data: dict[str, str] = {}

    def resolve(self, key: str) -> str | None:
        return self.data.get(key)

    def put(self, key: str, value: str, **kw) -> None:
        self.data[key] = value

    def delete(self, key: str) -> None:
        self.data.pop(key, None)


class _Job:
    """A finished pkg job — the install.sh run installers get."""

    def __init__(self, job_id: str = "job1") -> None:
        self.id = job_id
        self.status = "done"
        self.log = ["conda create -n bio-tools", "done"]


class _Jobs:
    """Records what provisioning actually submitted — the proof that a
    pack script goes through the tracked job service, not a hand-run."""

    def __init__(self) -> None:
        self.submitted: list[dict] = []
        self.jobs: dict[str, _Job] = {}
        self.fail_with: list[str] | None = None  # log for a failed job
        self.job_log: list[str] | None = None    # log for a live job
        self.blocked = False                     # wait() parks until clear

    async def submit(self, owner, env_id, action, packages, argv):
        self.submitted.append({"owner": owner, "env_id": env_id,
                               "action": action, "argv": argv})
        job = _Job(f"job{len(self.jobs) + 1}")
        if self.fail_with is not None:
            job.status = "failed"
            job.log = list(self.fail_with)
        elif self.job_log is not None:
            job.log = list(self.job_log)
        if self.blocked:
            job.status = "running"
        self.jobs[job.id] = job
        return job

    async def wait(self, job):
        while self.blocked:
            await asyncio.sleep(0.01)
        job.status = "failed" if self.fail_with is not None else "done"
        return job

    def get(self, job_id, owner):
        return self.jobs.get(str(job_id))


class _Packages:
    def __init__(self) -> None:
        self.jobs = _Jobs()
        self._map_cache: dict = {}

    async def resolve(self, env_id, user):
        from app.packages.service import PackageError
        raise PackageError(f"no such env: {env_id}", 404)


@pytest.fixture()
def ctx(tmp_path, monkeypatch):
    store = Store(tmp_path / "data")
    packages = _Packages()
    state = SimpleNamespace(
        config=SimpleNamespace(data_dir=tmp_path),
        store=store,
        user_ctx=_UserCtx(store),
        secrets=_Secrets(),
        packages=packages,
        pkg_jobs=packages.jobs,
        # unbound bus → INSTALLS runs the install on a plain thread
        bus=EventBus(),
    )
    fake = FakeHub()

    def _client(
        base_url: str, timeout: httpx.Timeout | None = None,
    ) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=base_url, transport=httpx.MockTransport(fake),
            timeout=timeout or hub_client.TIMEOUT)

    monkeypatch.setattr(hub_client, "_client", _client)
    return SimpleNamespace(
        store=store, user_id="alice", home_dir=None, os_username=None,
        hub=hub_client.HubClient(state, "alice"), state=state, fake=fake)


def call(ctx, op, **params):
    return dispatch(ctx, "hub", op, params)["result"]


def wait_done(ctx, install_id, timeout=10.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        out = call(ctx, "install_status", install_id=install_id)
        if out["status"] != "running":
            return out
        time.sleep(0.02)
    raise AssertionError("install never settled")


class TestReads:
    def test_search_returns_slim_rows(self, ctx):
        out = call(ctx, "search", query="bio")
        assert out["count"] == 1
        assert out["packages"][0]["id"] == "alice/bio-tools"
        assert out["packages"][0]["latest_version"] == "1.0.0"

    def test_star_query_requests_the_catalog(self, ctx):
        out = call(ctx, "search", query="*")
        assert out["count"] == 1
        assert out["packages"][0]["id"] == "alice/bio-tools"
        req = ctx.fake.requests[-1]
        assert req.url.params.get("q", "") == ""
        assert req.url.params.get("limit") == "200"

    def test_bare_name_resolves_through_search(self, ctx):
        out = call(ctx, "get", pack="bio-tools")
        assert out["pack"] == "alice/bio-tools"
        assert out["package"]["latest_version"] == "1.0.0"

    def test_nodes_are_digests_not_source(self, ctx):
        out = call(ctx, "nodes", pack="alice/bio-tools")
        assert out["node_count"] == 2
        assert out["nodes"][0]["function_name"] == "shout"
        assert out["nodes"][0]["in"] == ["value:string"]
        assert "source_code" not in out["nodes"][0]

    def test_readme_is_the_pack_skill(self, ctx):
        out = call(ctx, "readme", pack="alice/bio-tools")
        assert "Use `shout`" in out["readme"]
        # remember files it into knowledge for later turns
        out = call(ctx, "readme", pack="alice/bio-tools", remember=True)
        assert out["remembered"].startswith("k-")
        rows = call_knowledge(ctx, "hub:alice/bio-tools")
        assert rows and rows[0]["category"] == "procedural"

    def test_tree_and_file(self, ctx):
        tree = call(ctx, "tree", pack="alice/bio-tools")
        assert tree["tree"]["entries"][0]["path"] == "install.sh"
        f = call(ctx, "file", pack="alice/bio-tools", path="install.sh")
        assert "ENV_NAME" in f["content"]

    def test_missing_pack_is_not_found(self, ctx):
        with pytest.raises(CatalogError) as e:
            call(ctx, "get", pack="alice/nope")
        assert e.value.code == "not_found"

    def test_unknown_bare_name_says_search_first(self, ctx):
        with pytest.raises(CatalogError) as e:
            call(ctx, "get", pack="nope")
        assert e.value.code == "not_found"
        assert "search" in e.value.message


def call_knowledge(ctx, title):
    from app.agent import knowledge
    return [e for e in knowledge.list_entries(ctx.store)
            if e["title"] == title]


class TestInstall:
    def test_install_lands_healthy_nodes_and_verifies(self, ctx):
        out = call(ctx, "install", pack="alice/bio-tools", wait=True,
                   timeout_s=10)
        assert out["status"] == "done", out
        assert out["installed"] == 1
        assert out["skipped"] == ["broken"]
        assert out["version"] == "1.0.0"
        assert out["verify"]["ok"] is True
        assert out["verify"]["expected"] == 1
        # the node is in the palette under the pack id
        from app.agent.catalog import dispatch as d
        rows = d(ctx, "nodes", "by_pack", {"pack": "alice/bio-tools"})["result"]
        assert [r["node_id"] for r in rows] == ["hub_upper"]
        # telemetry fired
        assert any(str(r.url.path).endswith("/download")
                   for r in ctx.fake.requests)

    def test_install_reads_install_script_but_never_runs_it(self, ctx):
        out = call(ctx, "install", pack="alice/bio-tools", wait=True,
                   timeout_s=10)
        assert out["status"] == "done"
        asked = [r for r in ctx.fake.requests
                 if r.url.path.endswith("/file")
                 and r.url.params.get("path") == "install.sh"]
        assert asked, "install must fetch the pack's install.sh for provisioning"
        # …and hand it to the tracked job service instead of running it
        submitted = ctx.state.packages.jobs.submitted
        assert submitted and submitted[0]["action"] == "install-sh"
        assert "bash ./install.sh" in submitted[0]["argv"][-1]
        assert out["environment"]["status"] == "script"

    def test_install_nodes_only_skips_provisioning(self, ctx):
        out = call(ctx, "install", pack="alice/bio-tools", wait=True,
                   timeout_s=10, nodes_only=True)
        assert out["status"] == "done", out
        assert out["installed"] == 1
        # nodes landed but no pkg job was ever submitted — no env build,
        # no install.sh run
        assert ctx.state.packages.jobs.submitted == []
        assert out["environment"] is None
        rows = (ctx.store.get_setting("hub.installed") or {})[
            "alice/bio-tools"]
        assert rows["nodes_only"] is True

    def test_install_waits_for_terminal_state_by_default(self, ctx):
        out = call(ctx, "install", pack="alice/bio-tools")
        assert out["status"] == "done"
        assert out["installed"] == 1
        assert any("fetch alice/bio-tools" in ln for ln in out["log"])
        assert any("validate" in ln for ln in out["log"])

    def test_install_wait_false_returns_the_detached_handle(self, ctx):
        started = call(ctx, "install", pack="alice/bio-tools", wait=False)
        assert started["install_id"].startswith("hubinst_")
        done = wait_done(ctx, started["install_id"])
        assert done["status"] == "done"
        assert any("fetch alice/bio-tools" in ln for ln in done["log"])
        assert any("validate" in ln for ln in done["log"])

    def test_failed_install_stitches_the_job_log(self, ctx):
        ctx.state.packages.jobs.fail_with = [
            "conda: solving environment", "error: rdkit not found"]
        out = call(ctx, "install", pack="alice/bio-tools", wait=True,
                   timeout_s=10)
        assert out["status"] == "failed"
        # clean message, not a repr'd detail dict
        assert out["error"]["message"] == \
            "install.sh failed for alice/bio-tools"
        assert "error: rdkit not found" in out["error"]["log_tail"]
        # and the job log stays reachable after the failure
        status = call(ctx, "install_status", install_id=out["install_id"])
        joined = "\n".join(status["log"])
        assert "-- job" in joined
        assert "error: rdkit not found" in joined

    def test_install_status_shows_the_live_job_log_while_running(self, ctx):
        jobs = ctx.state.packages.jobs
        jobs.blocked = True
        jobs.job_log = ["conda: solving environment", "still working…"]
        out = call(ctx, "install", pack="alice/bio-tools", wait=False)
        deadline = time.time() + 5
        while not jobs.jobs and time.time() < deadline:
            time.sleep(0.02)
        status = call(ctx, "install_status", install_id=out["install_id"])
        joined = "\n".join(status["log"])
        assert "-- job job1 (running) --" in joined
        assert "still working…" in joined
        jobs.blocked = False
        assert wait_done(ctx, out["install_id"])["status"] == "done"

    def test_second_install_reuses_the_running_one(self, ctx):
        jobs = ctx.state.packages.jobs
        jobs.blocked = True
        a = call(ctx, "install", pack="alice/bio-tools", wait=False)
        deadline = time.time() + 5
        while not jobs.submitted and time.time() < deadline:
            time.sleep(0.02)
        b = call(ctx, "install", pack="alice/bio-tools", wait=False)
        assert b["install_id"] == a["install_id"]
        time.sleep(0.1)   # a second install would have queued a job
        assert len(jobs.submitted) == 1
        jobs.blocked = False
        assert wait_done(ctx, a["install_id"])["status"] == "done"

    def test_status_by_pack_name_reads_newest(self, ctx):
        call(ctx, "install", pack="alice/bio-tools")
        time.sleep(0.2)
        out = call(ctx, "install_status", pack="bio-tools")
        assert out["pack"] == "alice/bio-tools"

    def test_verify_detects_nodes_deleted_out_of_band(self, ctx):
        call(ctx, "install", pack="alice/bio-tools", wait=True, timeout_s=10)
        from app.orchestrator.nodepacks import CustomNodeStore
        CustomNodeStore(ctx.store).delete("hub_upper")
        out = call(ctx, "verify", pack="alice/bio-tools")
        assert out["ok"] is False
        assert out["missing"] == ["hub_upper"]

    def test_installed_lists_pack_health(self, ctx):
        call(ctx, "install", pack="alice/bio-tools", wait=True, timeout_s=10)
        out = call(ctx, "installed")
        row = next(p for p in out["packs"] if p["id"] == "alice/bio-tools")
        assert row["node_count"] == 1
        assert row["version"] == "1.0.0"
        assert out["unhealthy"] == []

    def test_remove_clears_palette(self, ctx):
        call(ctx, "install", pack="alice/bio-tools", wait=True, timeout_s=10)
        out = call(ctx, "remove", pack="alice/bio-tools")
        assert out["removed"] == 1
        assert out["remaining"] == []
        assert call(ctx, "installed")["packs"] == []


class TestGating:
    def test_install_classes_as_mutate(self):
        assert op_class("hub", "install") == "mutate"
        assert op_class("hub", "remove") == "mutate"

    def test_reads_class_as_read(self):
        for op in ("search", "get", "readme", "nodes", "verify",
                   "install_status", "installed"):
            assert op_class("hub", op) == "read"

    def test_unbound_hub_is_a_clean_error(self, tmp_path):
        bare = SimpleNamespace(store=Store(tmp_path / "d"), user_id="alice",
                               hub=None)
        with pytest.raises(CatalogError) as e:
            dispatch(bare, "hub", "search", {"query": "x"})
        assert e.value.code == "unavailable"


def test_install_records_expected_node_ids(ctx):
    call(ctx, "install", pack="alice/bio-tools", wait=True, timeout_s=10)
    rec = ctx.store.get_setting("hub.installed")["alice/bio-tools"]
    assert rec["node_ids"] == ["hub_upper"]
    assert rec["version"] == "1.0.0"


def test_installs_are_scoped_to_owner(ctx):
    call(ctx, "install", pack="alice/bio-tools")
    time.sleep(0.1)
    assert installer.INSTALLS.list("bob") == []
