# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Node-pack routes — the palette ⚙ upload flow over HTTP:

  POST /api/orch/nodes/validate → per-node health report, no persistence
  POST /api/orch/nodes/install  → validates, stores healthy, skips broken
  GET  /api/orch/nodes          → installed set (palette feed)
  DELETE /api/orch/nodes/{id}   → removal
"""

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


def test_validate_requires_auth(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data2"))
    from app.main import app
    with TestClient(app) as c:
        r = c.post("/api/orch/nodes/validate", json={"nodes": [NODE]})
    assert r.status_code == 401


def test_validate_reports_health(client):
    r = client.post("/api/orch/nodes/validate",
                    json={"pack": "t", "nodes": [NODE, BROKEN]})
    assert r.status_code == 200, r.text
    rep = r.json()
    assert rep["total"] == 2 and rep["healthy"] == 1
    good, bad = rep["nodes"]
    assert good["ok"] and good["node"]["ref"] == "sys:script:python"
    assert good["node"]["params"]["function_name"] == "shout"
    assert not bad["ok"] and bad["issues"]


def test_analyze_derives_from_paste(client):
    """The node editor's autofill — a pasted function yields its entry
    point, docstring description and signature-derived ports."""
    code = (
        "def process_reads(input_file: str, min_q: int = 20):\n"
        '    """Filter reads by quality."""\n'
        "    return {\"kept\": min_q, \"src\": input_file}\n"
    )
    r = client.post("/api/orch/nodes/analyze",
                    json={"source_code": code, "language": "python"})
    assert r.status_code == 200, r.text
    a = r.json()
    assert a["functions"] == ["process_reads"]
    e = a["entry"]
    assert e["picked"] == "process_reads"
    assert e["description"] == "Filter reads by quality."
    assert {p["name"] for p in e["inputs"]} == {"input_file", "min_q"}
    assert {p["name"] for p in e["outputs"]} == {"kept", "src"}


def test_analyze_candidates_and_pick(client):
    code = (
        "def _helper(x):\n    return x\n\n"
        "def a(x):\n    return x\n\n"
        "def b(y):\n    return y\n"
    )
    a = client.post("/api/orch/nodes/analyze",
                    json={"source_code": code}).json()
    # private helpers are not pickable; ambiguity → no entry yet
    assert a["functions"] == ["a", "b"] and a["entry"] is None
    a = client.post("/api/orch/nodes/analyze",
                    json={"source_code": code,
                          "function_name": "b"}).json()
    assert a["entry"]["picked"] == "b"
    assert [p["name"] for p in a["entry"]["inputs"]] == ["y"]
    # a name that isn't in the code → the analyzer's own error
    a = client.post("/api/orch/nodes/analyze",
                    json={"source_code": code,
                          "function_name": "zzz"}).json()
    assert "zzz" in a["entry"]["error"]


def test_analyze_syntax_error_and_auth(client):
    a = client.post("/api/orch/nodes/analyze",
                    json={"source_code": "def broken(:\n"}).json()
    assert a["entry"]["error"]
    assert TestClient(client.app).post(
        "/api/orch/nodes/analyze", json={"source_code": "x"}
    ).status_code == 401


def test_install_persists_only_healthy(client):
    r = client.post("/api/orch/nodes/install",
                    json={"pack": "p1", "nodes": [NODE, BROKEN]})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["installed"] == 1
    assert body["skipped"] == ["broken"]

    lst = client.get("/api/orch/nodes").json()["nodes"]
    assert len(lst) == 1
    e = lst[0]
    assert e["node_id"] == "hub_upper"
    assert e["ref"] == "custom:hub_upper"
    assert e["runtime_ref"] == "sys:script:python"
    assert e["in"][0]["name"] == "value"

    # re-upload replaces — the recompile semantics
    v2 = dict(NODE, title="Shout v2")
    client.post("/api/orch/nodes/install", json={"nodes": [v2]})
    lst = client.get("/api/orch/nodes").json()["nodes"]
    assert len(lst) == 1 and lst[0]["title"] == "Shout v2"

    assert client.delete("/api/orch/nodes/hub_upper").status_code == 200
    assert client.get("/api/orch/nodes").json()["nodes"] == []
    assert client.delete("/api/orch/nodes/hub_upper").status_code == 404


def test_revalidate_installed(client):
    other = dict(NODE, node_id="qc", function_name="qc",
                 source_code="def qc(value):\n    return {\"shouted\": value}\n")
    client.post("/api/orch/nodes/install", json={"nodes": [NODE, other]})

    r = client.post("/api/orch/nodes/revalidate")
    assert r.status_code == 200, r.text
    rep = r.json()
    assert rep["total"] == 2 and rep["healthy"] == 2 and rep["ok"]
    assert {n["node_id"] for n in rep["nodes"]} == {"hub_upper", "qc"}

    # drift — an entry whose stored params.code no longer declares its
    # function must surface unhealthy (edited outside the pack flow)
    lst = client.get("/api/orch/nodes").json()["nodes"]
    bad = next(e for e in lst if e["node_id"] == "qc")
    bad["params"]["code"] = "def renamed(value):\n    return {}"
    from app.orchestrator.nodepacks import CustomNodeStore
    store = CustomNodeStore(
        client.app.state.user_ctx.store_for(
            client.app.state.users.get_by_username("root")["id"]))
    store.put_many([bad])

    rep = client.post("/api/orch/nodes/revalidate").json()
    qc = next(n for n in rep["nodes"] if n["node_id"] == "qc")
    assert not qc["ok"] and qc["issues"]

    assert TestClient(client.app).post(
        "/api/orch/nodes/revalidate").status_code == 401


def test_batch_delete(client):
    other = dict(NODE, node_id="qc", function_name="qc",
                 source_code="def qc(value):\n    return {\"shouted\": value}\n")
    client.post("/api/orch/nodes/install", json={"nodes": [NODE, other]})
    assert len(client.get("/api/orch/nodes").json()["nodes"]) == 2

    r = client.request(
        "DELETE", "/api/orch/nodes",
        json={"ids": ["hub_upper", "qc", "ghost"]},
    )
    assert r.status_code == 200, r.text
    assert r.json() == {"deleted": 2, "missing": ["ghost"]}
    assert client.get("/api/orch/nodes").json()["nodes"] == []

    # empty batch rejected; unauth'd rejected
    assert client.request(
        "DELETE", "/api/orch/nodes", json={"ids": []}
    ).status_code == 422
    assert TestClient(client.app).request(
        "DELETE", "/api/orch/nodes", json={"ids": ["x"]}
    ).status_code == 401


def test_search_matches_title_description_pack(client):
    other = dict(
        NODE,
        node_id="qc_filter",
        title="QC Filter",
        function_name="qc_filter",
        description="filter low-quality reads",
        source_code="def qc_filter(value):\n    return {\"shouted\": value}\n",
    )
    node = dict(NODE, description="uppercase a string")
    client.post(
        "/api/orch/nodes/install",
        json={"pack": "texttools", "nodes": [node, other]},
    )

    def ids(q):
        return [n["node_id"] for n in client.get("/api/orch/nodes", params={"q": q}).json()["nodes"]]

    # title match
    assert ids("shout") == ["hub_upper"]
    # description match
    assert ids("low-quality") == ["qc_filter"]
    # pack tag match — the install body's pack lands on every entry
    assert set(ids("texttools")) == {"hub_upper", "qc_filter"}
    # function_name / language match
    assert ids("qc_filter") == ["qc_filter"]
    assert set(ids("python")) == {"hub_upper", "qc_filter"}
    # no match → empty, blank q → everything
    assert ids("zzz") == []
    assert len(ids("")) == 2
    # auth still required on the search path
    c2 = TestClient(client.app)
    assert c2.get("/api/orch/nodes", params={"q": "x"}).status_code == 401
