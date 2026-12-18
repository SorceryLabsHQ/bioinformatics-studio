# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Campaign HTTP routes — the Experiments panel's backend half:

  GET    /api/orch/campaigns          → list w/ run count + best metric
  GET    /api/orch/campaigns/{id}     → tree payload for the graph tab
  POST   /api/orch/campaigns/promote  → bake leaf overrides into .runbook
  POST   /api/orch/cast_from          → 'branch from here' on a run node

Campaigns are seeded straight into the per-user runtime store (the
controller's birth path needs an optimize-mode router + decide_fn —
covered end-to-end in test_campaign.py). These tests pin the HTTP
surface: payload shape, ws/path translation, promote's one-write
semantics, and per-user isolation.
"""

import json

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


def _ws(client) -> str:
    r = client.get("/api/workspaces")
    assert r.status_code == 200, r.text
    folders = r.json()
    assert folders, "test user should get an auto workspace"
    return folders[0]["id"]


def _rt(client):
    """RuntimeStore over the test user's own per-user DB — same object
    the OrchestratorService wraps."""
    from app.orchestrator.runtime.store import RuntimeStore

    uctx = client.app.state.user_ctx
    user = client.app.state.users.get_by_username("root")
    return RuntimeStore(uctx.store_for(user["id"])), user, uctx


def _write_runbook(client, ws: str, name: str = "exp.runbook") -> str:
    """A runbook on disk under the caller's workspace — promote edits
    this file."""
    uctx = client.app.state.user_ctx
    user = client.app.state.users.get_by_username("root")
    folder = uctx.workspaces_for(user["id"], user["home_dir"]).get(ws)
    p = folder.path / name
    doc = {
        "format": "sorcery-runbook", "format_version": 2, "id": "rb_exp",
        "name": "experiment", "meta": {}, "ports": "typed",
        "nodes": [
            {"id": "prep", "kind": "script", "ref": "sys:script:python",
             "params": {"code": "@node\ndef prep(k):\n    return {'v': k}\n",
                        "k": 1},
             "in": [{"id": "k", "dtype": "int"}],
             "out": [{"id": "v", "dtype": "int"}],
             "ui": {"x": 0, "y": 0}},
        ],
        "edges": [], "view": {"pan": {"x": 0, "y": 0}, "zoom": 1},
    }
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(doc))
    return str(p)


def _read_runbook(client, ws: str, name: str = "exp.runbook") -> dict:
    user = client.app.state.users.get_by_username("root")
    folder = client.app.state.user_ctx.workspaces_for(
        user["id"], user["home_dir"]).get(ws)
    return json.loads((folder.path / name).read_text())


def _seed_campaign(client, ws: str) -> tuple[str, str, str]:
    """campaign 'camp_1' with root run + one kept child carrying a
    delta + a fitness metric. Returns (campaign_id, root_run, child)."""
    rt, _, _ = _rt(client)
    rb_abs = _write_runbook(client, ws)
    root = rt.open_run(rb_abs, "h1", trigger_detail="full")
    child = rt.open_run(rb_abs, "h1",
                        trigger_kind="manual",
                        trigger_detail="from:prep")
    rt.campaign_create(
        "camp_1", rb_abs, root["id"],
        objective={"metric": "fitness", "goal": "max"},
        budget={"max_runs": 20}, created_by="test")
    rt.campaign_run_add("camp_1", root["id"], verdict="kept",
                        decided_by="user")
    rt.campaign_run_add(
        "camp_1", child["id"], parent_run_id=root["id"], depth=1,
        iteration=1, from_node="prep",
        delta={"kind": "params",
               "changes": [{"target": "prep.k", "to": 5}],
               "reason": "grid step"},
        dedup_key="k1", decided_by="router:r", verdict="kept")
    rt.run_metric_add(root["id"], "score", name="fitness", value=10.0)
    rt.run_metric_add(child["id"], "score", name="fitness", value=42.5)
    return "camp_1", root["id"], child["id"]


def test_campaigns_list(client):
    ws = _ws(client)
    cid, _, _ = _seed_campaign(client, ws)
    r = client.get("/api/orch/campaigns")
    assert r.status_code == 200, r.text
    camps = r.json()["campaigns"]
    assert [c["id"] for c in camps] == [cid]
    c = camps[0]
    assert c["status"] == "active"
    assert c["run_count"] == 2
    assert c["best"] == 42.5 and c["best_metric"] == "fitness"


def test_campaign_tree(client):
    ws = _ws(client)
    cid, root_id, child_id = _seed_campaign(client, ws)
    r = client.get(f"/api/orch/campaigns/{cid}")
    assert r.status_code == 200, r.text
    t = r.json()
    assert t["campaign"]["id"] == cid
    runs = {x["run_id"]: x for x in t["runs"]}
    assert set(runs) == {root_id, child_id}
    ch = runs[child_id]
    assert ch["parent_run_id"] == root_id
    assert ch["depth"] == 1 and ch["from_node"] == "prep"
    assert ch["delta"]["changes"] == [{"target": "prep.k", "to": 5}]
    assert ch["metrics"]["fitness"] == 42.5
    assert ch["decided_by"] == "router:r"
    # ws + ws-relative path so the frontend can promote/branch
    assert t["ws"] == ws and t["path"].endswith("exp.runbook")
    # metric_trace ordered by iteration
    assert [x["run_id"] for x in t["trace"]] == [root_id, child_id]
    assert t["trace"][1]["value"] == 42.5


def test_campaign_detail_unknown(client):
    assert client.get("/api/orch/campaigns/nope").status_code == 404


def test_promote_writes_params_once(client):
    ws = _ws(client)
    cid, _, _ = _seed_campaign(client, ws)
    r = client.post("/api/orch/campaigns/promote", json={
        "ws": ws, "path": "exp.runbook",
        "overrides": {"prep.k": 5},
    })
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "applied": 1}
    doc = _read_runbook(client, ws)
    assert doc["nodes"][0]["params"]["k"] == 5


def test_promote_rejects_unknown_target(client):
    ws = _ws(client)
    _seed_campaign(client, ws)
    r = client.post("/api/orch/campaigns/promote", json={
        "ws": ws, "path": "exp.runbook",
        "overrides": {"ghost.port": 1},
    })
    assert r.status_code == 404
    # and the file is untouched — promote is all-or-nothing
    doc = _read_runbook(client, ws)
    assert "ghost" not in json.dumps(doc)


def test_cast_from_route(client):
    """The detail card's 'Branch from here': n_up re-runs resuming
    n_src from the parent run."""
    ws = _ws(client)
    doc = {
        "format": "sorcery-runbook", "format_version": 2, "id": "rb_cf",
        "name": "cf", "meta": {}, "ports": "typed",
        "nodes": [
            {"id": "n_src", "kind": "tool", "ref": "sys:data:string",
             "params": {"value": "hi"}, "in": [],
             "out": [{"id": "value", "dtype": "string"}],
             "ui": {"x": 0, "y": 0}},
            {"id": "n_up", "kind": "script", "ref": "sys:script:python",
             "params": {"code": "@node\ndef up(value):\n"
                        "    return {'up': value.upper()}\n"},
             "in": [{"id": "value", "dtype": "string"}],
             "out": [{"id": "up", "dtype": "string"}],
             "ui": {"x": 240, "y": 0}},
        ],
        "edges": [{"id": "e1", "from": "n_src.value",
                   "to": "n_up.value"}],
        "view": {"pan": {"x": 0, "y": 0}, "zoom": 1},
    }
    r = client.post("/api/orch/cast",
                    json={"ws": ws, "path": "exp.runbook", "doc": doc})
    assert r.status_code == 200, r.text
    parent = r.json()["id"]
    import time
    for _ in range(200):
        agg = client.get(f"/api/orch/runs/{parent}").json()
        if agg["run"]["status"] in ("completed", "failed"):
            break
        time.sleep(0.05)
    assert agg["run"]["status"] == "completed", agg

    r = client.post("/api/orch/cast_from", json={
        "ws": ws, "path": "exp.runbook", "doc": doc,
        "node_id": "n_up", "resume_from": parent,
    })
    assert r.status_code == 200, r.text
    child = r.json()["id"]
    for _ in range(200):
        agg = client.get(f"/api/orch/runs/{child}").json()
        if agg["run"]["status"] in ("completed", "failed"):
            break
        time.sleep(0.05)
    assert agg["run"]["status"] == "completed", agg
    assert agg["run"]["trigger_detail"] == "from:n_up"
    # upstream node didn't re-run — only n_up is in the child
    assert [n["node_id"] for n in agg["nodes"]] == ["n_up"]


def test_tunable_candidates(client):
    """Optimize-tab picker feed: every unwired input port of the
    compiled plan — wired ports excluded (edge beats pin), declared
    tunables carry their constraints, blueprint interface ports
    surface as 'bp_1.<socket>' targets."""
    ws = _ws(client)
    doc = {
        "format": "sorcery-runbook", "format_version": 2, "name": "t",
        "nodes": [
            {"id": "a", "kind": "tool", "ref": "sys:data:int",
             "params": {"value": 7}, "in": [],
             "out": [{"id": "value", "dtype": "int"}]},
            {"id": "prep", "kind": "script", "ref": "sys:script:python",
             "params": {"code": "@node\ndef f(v, k, mode):\n"
                                "    return {'out': v}\n",
                        "k": 0, "mode": "fast"},
             "in": [{"id": "v", "dtype": "int", "required": True},
                    {"id": "k", "dtype": "int"},
                    {"id": "mode", "dtype": "string"}],
             "tunables": [{"port": "k", "type": "int",
                           "min": 0, "max": 100}],
             "out": [{"id": "out", "dtype": "int"}]},
            {"id": "bp_1", "kind": "tool", "ref": "sys:blueprint:runbook",
             "params": {"path": "bp.runbook"},
             "in": [{"id": "v", "dtype": "int"}],
             "out": [{"id": "out", "dtype": "any"}]},
            {"id": "r", "kind": "tool", "ref": "sys:agent:router",
             "params": {},
             "in": [{"id": "input", "dtype": "any", "required": True}],
             "out": [{"id": "done", "dtype": "any"}]},
        ],
        "edges": [
            {"id": "e1", "from": "a.value", "to": "prep.v"},
            {"id": "e2", "from": "prep.out", "to": "r.input"},
        ],
    }
    r = client.post("/api/orch/tunable-candidates",
                    json={"ws": ws, "path": "x.runbook", "doc": doc})
    assert r.status_code == 200, r.text
    tgts = {c["target"]: c for c in r.json()["candidates"]}
    assert tgts["prep.k"]["declared"] is True
    assert tgts["prep.k"]["constraints"]["max"] == 100
    assert tgts["prep.mode"]["declared"] is False
    assert "prep.v" not in tgts      # wired — an edge beats a pin
    assert "r.input" not in tgts     # wired
    assert "bp_1.v" in tgts          # blueprint interface port is a legal target


def test_campaigns_are_per_user(client):
    """A second user must not see root's campaigns — the store is
    per-user and routes resolve _orch lazily."""
    ws = _ws(client)
    _seed_campaign(client, ws)
    client.app.state.users.create("u2", "user-password-2")
    r = _login(client, "u2")
    assert r.status_code == 200, r.text
    client.headers["Authorization"] = f"Bearer {r.json()['token']}"
    r = client.get("/api/orch/campaigns")
    assert r.status_code == 200 and r.json()["campaigns"] == []


def test_campaign_delete_removes_tree_runs_and_metrics(client):
    ws = _ws(client)
    cid, root_id, child_id = _seed_campaign(client, ws)
    rt, _, _ = _rt(client)
    assert rt.run_metrics(child_id)
    r = client.delete(f"/api/orch/campaigns/{cid}")
    assert r.status_code == 200, r.text
    assert r.json()["runs_deleted"] == 2
    assert client.get("/api/orch/campaigns").json()["campaigns"] == []
    assert client.get(f"/api/orch/campaigns/{cid}").status_code == 404
    assert client.get(f"/api/orch/runs/{root_id}").status_code == 404
    assert rt.run_metrics(child_id) == []
    assert client.delete(f"/api/orch/campaigns/{cid}").status_code == 404


def _service(client):
    """Force the per-user OrchestratorService to exist, then hand it
    back — tests stub svc.orch.decide_fn to fake the model."""
    client.get("/api/orch/campaigns")
    user = client.app.state.users.get_by_username("root")
    return client.app.state.orchs[user["id"]]


def test_campaign_plots_no_spec_is_null(client):
    ws = _ws(client)
    cid, _, _ = _seed_campaign(client, ws)
    r = client.get(f"/api/orch/campaigns/{cid}/plots")
    assert r.status_code == 200 and r.json()["spec"] is None


def test_campaign_plots_need_decider(client):
    ws = _ws(client)
    cid, _, _ = _seed_campaign(client, ws)
    _service(client).orch.decide_fn = None
    r = client.post(f"/api/orch/campaigns/{cid}/plots")
    assert r.status_code == 501


def test_campaign_plots_suggest_persists_and_binds(client):
    """ONE model call → validated spec persisted on the campaign;
    later GETs serve it without touching the model again."""
    ws = _ws(client)
    cid, _, child_id = _seed_campaign(client, ws)
    # a dict-valued tunable — the brief must surface its sub-keys so
    # the model can bind {target, key} instead of the whole blob
    rt, _, _ = _rt(client)
    rb = rt.get_campaign(cid)["runbook_path"]
    r2 = rt.open_run(rb, "h1", trigger_kind="manual",
                     trigger_detail="from:prep")
    rt.campaign_run_add(
        cid, r2["id"], parent_run_id=child_id, depth=2, iteration=2,
        delta={"kind": "params",
               "changes": [{"target": "prep.k",
                            "to": {"lr": 0.01, "epochs": 10}}]},
        dedup_key="k2", decided_by="router:r", verdict="kept")

    calls = []

    def fake(req):
        calls.append(req)
        return json.dumps({"plots": [
            {"kind": "trajectory"},
            {"kind": "sweep", "target": "prep.k", "key": "lr"},
            {"kind": "sweep", "target": "ghost.x"},   # unbindable → dropped
            {"kind": "nonsense"},                     # unknown kind → dropped
            {"kind": "verdicts"},                     # retired kind → dropped
        ]})

    svc = _service(client)
    svc.orch.decide_fn = fake
    # the designer borrows the user's agent.model pick — not the
    # ollama default '' would imply
    svc.store.set_setting("agent.model", "zai:glm-5.3-flash", "user")
    r = client.post(f"/api/orch/campaigns/{cid}/plots")
    assert r.status_code == 200, r.text
    assert calls[0]["model"] == "zai:glm-5.3-flash"
    spec = r.json()["spec"]
    assert [p["kind"] for p in spec["plots"]] == [
        "trajectory", "sweep"]
    assert spec["plots"][1] == {
        "kind": "sweep", "target": "prep.k", "key": "lr"}
    assert len(calls) == 1
    # the brief taught the model the dict's sub-keys
    brief = json.loads(calls[0]["prompt"])["campaign"]
    tun = {t["target"]: t for t in brief["tunables"]}
    assert tun["prep.k"]["keys"] == ["epochs", "lr"]
    # persisted — the row carries it, GET serves it, no second call
    assert rt.get_campaign(cid)["plot_spec"] == spec
    assert client.get(
        f"/api/orch/campaigns/{cid}/plots").json()["spec"] == spec
    assert len(calls) == 1


def test_campaign_plots_bad_reply_not_persisted(client):
    ws = _ws(client)
    cid, _, _ = _seed_campaign(client, ws)
    _service(client).orch.decide_fn = lambda req: "not json at all"
    r = client.post(f"/api/orch/campaigns/{cid}/plots")
    assert r.status_code == 502
    assert client.get(
        f"/api/orch/campaigns/{cid}/plots").json()["spec"] is None


def test_campaign_plots_unbindable_spec_rejected(client):
    ws = _ws(client)
    cid, _, _ = _seed_campaign(client, ws)
    _service(client).orch.decide_fn = lambda req: json.dumps(
        {"plots": [{"kind": "sweep", "target": "ghost.x"}]})
    r = client.post(f"/api/orch/campaigns/{cid}/plots")
    assert r.status_code == 502
    rt, _, _ = _rt(client)
    assert rt.get_campaign(cid)["plot_spec"] is None
