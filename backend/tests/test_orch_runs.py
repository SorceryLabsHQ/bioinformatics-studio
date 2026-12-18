# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Run-control routes — the canvas Run / per-node ▶ / Stop buttons
over HTTP:

  POST /api/orch/cast            → whole-graph run of the live doc
  POST /api/orch/cast_node       → single-node run (upstream reuse)
  GET  /api/orch/runs/{id}       → aggregate status the pill polls
  GET  /api/orch/runs/{id}/events → event tail
  GET  /api/orch/runs/{id}/nodes/{n}/logs → per-node log paging
  POST /api/orch/runs/{id}/stop  → cancellation
"""

import time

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


# the frontend pipeline fixture's shape — a sys:data source feeding a
# python script; n_up prints so the log route proves a real subprocess ran
DOC = {
    "format": "sorcery-runbook",
    "format_version": 2,
    "id": "rb_http",
    "name": "HTTP pipeline",
    "meta": {"created": "2026-01-01T00:00:00.000Z",
             "modified": "2026-01-01T00:00:00.000Z",
             "author": "", "tags": []},
    "ports": "typed",
    "nodes": [
        {
            "id": "n_src", "kind": "tool", "ref": "sys:data:string",
            "params": {"value": "hi"},
            "in": [],
            "out": [{"id": "value", "dtype": "string"}],
            "ui": {"x": 0, "y": 0},
        },
        {
            "id": "n_up", "kind": "script", "ref": "sys:script:python",
            "params": {"code": "@node\ndef up(value):\n"
                       "    print('up says:', value)\n"
                       "    return {'up': value.upper()}\n"},
            "in": [{"id": "value", "dtype": "string"}],
            "out": [{"id": "up", "dtype": "string"}],
            "ui": {"x": 240, "y": 0},
        },
    ],
    "edges": [{"id": "e1", "from": "n_src.value", "to": "n_up.value"}],
    "view": {"pan": {"x": 0, "y": 0}, "zoom": 1},
    "schema_hints": {"execution_mode": "sequential"},
}

SLOW_DOC = {
    **DOC,
    "nodes": [
        {
            "id": "n_slow", "kind": "script", "ref": "sys:script:python",
            "params": {"code": "@node\ndef slow():\n"
                       "    import time\n    time.sleep(30)\n"
                       "    return {'x': 1}\n"},
            "in": [],
            "out": [{"id": "x", "dtype": "int"}],
            "ui": {"x": 0, "y": 0},
        },
    ],
    "edges": [],
}

# the cow.runbook shape — a data literal feeding a bash node whose
# script echoes the input and passes it through via __BASH_OUTPUT__
BASH_DOC = {
    **DOC,
    "id": "rb_cow",
    "nodes": [
        {
            "id": "n_src", "kind": "tool", "ref": "sys:data:string",
            "params": {"value": "CCCCC"},
            "in": [],
            "out": [{"id": "value", "dtype": "string"}],
            "ui": {"x": 0, "y": 0},
        },
        {
            "id": "n_print", "kind": "script", "ref": "sys:script:bash",
            "label": "Print", "params": {"code": (
                "#!/bin/bash\n\n"
                "# Input variable (will become an input handle)\n"
                "INPUT=\"\"\n\n"
                "# Print the input value\n"
                "echo \"$INPUT\"\n\n"
                "# Pass it through so the node can sit inline in a flow\n"
                "echo \"__BASH_OUTPUT__ value=$INPUT\"")},
            "in": [{"id": "INPUT", "dtype": "any"}],
            "out": [{"id": "value", "dtype": "any"}],
            "ui": {"x": 240, "y": 0},
        },
    ],
    "edges": [{"id": "e1", "from": "n_src.value", "to": "n_print.INPUT"}],
}

# a ketcher node (drawn molecule, format=smiles) — value-carrier like
# sys:data: the exported string IS the artifact, no subprocess
KETCHER_DOC = {
    **DOC,
    "id": "rb_ketcher",
    "nodes": [
        {
            "id": "n_mol", "kind": "tool", "ref": "sys:chem:ketcher",
            "params": {"format": "smiles", "value": "CCO", "struct": ""},
            "in": [{"id": "molecule", "dtype": "molecule"}],
            "out": [{"id": "value", "dtype": "molecule"}],
            "ui": {"x": 0, "y": 0},
        },
    ],
    "edges": [],
}

# a molecule literal wired INTO ketcher's `molecule` socket wins over
# the drawn value — the socket-mutes-param convention
KETCHER_WIRED_DOC = {
    **KETCHER_DOC,
    "nodes": [
        {
            "id": "n_src", "kind": "tool", "ref": "sys:data:string",
            "params": {"value": "c1ccccc1"},
            "in": [],
            "out": [{"id": "value", "dtype": "string"}],
            "ui": {"x": 0, "y": 0},
        },
        *KETCHER_DOC["nodes"],
    ],
    "edges": [{"id": "e1", "from": "n_src.value", "to": "n_mol.molecule"}],
}

BAD_DOC = {
    **DOC,
    # str → int: the compiler's strict-type edge check must refuse it
    "edges": [{"id": "bad", "from": "n_src.value", "to": "n_up.value"}],
    "nodes": [
        DOC["nodes"][0],
        {**DOC["nodes"][1],
         "in": [{"id": "value", "dtype": "int"}]},
    ],
}


def wait_run(client, run_id: str, timeout: float = 20.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        r = client.get(f"/api/orch/runs/{run_id}")
        assert r.status_code == 200, r.text
        agg = r.json()
        if agg["state"] in ("completed", "failed", "cancelled"):
            return agg
        time.sleep(0.1)
    raise TimeoutError(f"run {run_id} never settled: {agg['state']}")


def test_cast_requires_auth(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data2"))
    from app.main import app

    with TestClient(app) as c:
        r = c.post("/api/orch/cast",
                   json={"ws": "w", "path": "a.runbook", "doc": DOC})
    assert r.status_code == 401


def test_cast_runs_whole_graph(client):
    ws = _ws(client)
    r = client.post("/api/orch/cast",
                    json={"ws": ws, "path": "pipe.runbook", "doc": DOC})
    assert r.status_code == 200, r.text
    run = r.json()
    assert run["id"].startswith("run_")
    assert run["status"] in ("queued", "running")

    agg = wait_run(client, run["id"])
    assert agg["state"] == "completed", agg
    assert agg["total_nodes"] == 2
    assert {n["node_id"]: n["status"] for n in agg["nodes"]} == {
        "n_src": "completed",
        "n_up": "completed",
    }
    assert agg["elapsed_s"] is not None and agg["seq"] > 0


def test_cast_node_solo_and_log_route(client):
    """Per-node ▶: the doc runs unedited upstream via a same-plan prior
    run's artifacts — first a full run seeds them, then n_up runs alone."""
    ws = _ws(client)
    r = client.post("/api/orch/cast",
                    json={"ws": ws, "path": "pipe.runbook", "doc": DOC})
    assert wait_run(client, r.json()["id"])["state"] == "completed"

    r = client.post("/api/orch/cast_node",
                    json={"ws": ws, "path": "pipe.runbook",
                          "node_id": "n_up", "doc": DOC})
    assert r.status_code == 200, r.text
    agg = wait_run(client, r.json()["id"])
    assert agg["state"] == "completed", agg
    # the solo run is the target plus its sys:data feeders (inline
    # constants ride along — they never need a prior run)
    assert sorted(n["node_id"] for n in agg["nodes"]) == ["n_src", "n_up"]

    # its log proves the reused upstream value crossed the edge
    r = client.get(f"/api/orch/runs/{agg['run']['id']}/nodes/n_up/logs")
    assert r.status_code == 200, r.text
    body = r.json()
    assert any("up says: hi" in line for line in body["lines"]), body


def test_cast_node_without_prior_run_bundles_data_feeders(client):
    """Per-node ▶ on a fresh graph: data nodes are constants, so a solo
    cast must not need a prior full run to find their values."""
    ws = _ws(client)
    r = client.post("/api/orch/cast_node",
                    json={"ws": ws, "path": "fresh.runbook",
                          "node_id": "n_up", "doc": DOC})
    assert r.status_code == 200, r.text
    agg = wait_run(client, r.json()["id"])
    assert agg["state"] == "completed", agg
    r = client.get(f"/api/orch/runs/{agg['run']['id']}/nodes/n_up/logs")
    assert any("up says: hi" in line for line in r.json()["lines"])


def test_folding_a_node_keeps_solo_run_reuse(client):
    """Saved view state (ui.collapsed / ui.output_open) is outside the plan
    hash: fold a node after a full run and a solo ▶ still reuses it."""
    import copy

    ws = _ws(client)
    r = client.post("/api/orch/cast",
                    json={"ws": ws, "path": "fold.runbook", "doc": DOC})
    assert wait_run(client, r.json()["id"])["state"] == "completed"

    folded = copy.deepcopy(DOC)
    folded["nodes"][0]["ui"]["collapsed"] = True
    folded["nodes"][1]["ui"]["output_open"] = True
    r = client.post("/api/orch/cast_node",
                    json={"ws": ws, "path": "fold.runbook",
                          "node_id": "n_up", "doc": folded})
    assert r.status_code == 200, r.text
    agg = wait_run(client, r.json()["id"])
    assert agg["state"] == "completed", agg
    r = client.get(f"/api/orch/runs/{agg['run']['id']}/nodes/n_up/logs")
    assert any("up says: hi" in line for line in r.json()["lines"])


def test_node_outputs_route(client):
    """The node card's output feed — committed values per out port."""
    ws = _ws(client)
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "pipe.runbook", "doc": DOC}).json()
    assert wait_run(client, run["id"])["state"] == "completed"

    r = client.get(f"/api/orch/runs/{run['id']}/nodes/n_up/outputs")
    assert r.status_code == 200, r.text
    by_port = {o["port"]: o for o in r.json()["outputs"]}
    assert by_port["up"]["value"] == "HI"
    assert by_port["up"]["dtype"] == "string"

    # the data node carries its literal through the graph verbatim
    r = client.get(f"/api/orch/runs/{run['id']}/nodes/n_src/outputs")
    assert r.status_code == 200
    by_port = {o["port"]: o for o in r.json()["outputs"]}
    assert by_port["value"]["value"] == "hi"


def test_view_spec_inlines_past_scalar_cap(client):
    """A view:* artifact larger than max_inline_bytes still surfaces as
    `value` — the card renders the spec from it (ProLIF annotations push
    scenes past the 8KB scalar cap); a blob dtype at the same size stays
    a path."""
    ws = _ws(client)
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "pipe.runbook", "doc": DOC}).json()
    agg = wait_run(client, run["id"])
    assert agg["state"] == "completed", agg

    # commit a fat view:ngl artifact through the store itself — same
    # code path a real viewer node's scene takes
    svc = next(iter(client.app.state.orchs.values()))
    fat = {"__ngl__": True, "pad": "x" * 20000}
    svc.artifacts.commit_inline(
        run["id"], "n_up", "scene", fat, dtype="view:ngl")

    r = client.get(f"/api/orch/runs/{run['id']}/nodes/n_up/outputs")
    assert r.status_code == 200, r.text
    by_port = {o["port"]: o for o in r.json()["outputs"]}
    assert by_port["scene"]["value"]["__ngl__"] is True


def test_ketcher_node_commits_drawn_value(client):
    """sys:chem:ketcher execs inline like sys:data — the drawn/exported
    structure string lands on the `value` artifact, no subprocess."""
    ws = _ws(client)
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "mol.runbook", "doc": KETCHER_DOC}).json()
    agg = wait_run(client, run["id"])
    assert agg["state"] == "completed", agg
    r = client.get(f"/api/orch/runs/{run['id']}/nodes/n_mol/outputs")
    assert r.status_code == 200
    by_port = {o["port"]: o for o in r.json()["outputs"]}
    assert by_port["value"]["value"] == "CCO"
    assert by_port["value"]["dtype"] == "molecule"


def test_ketcher_wired_molecule_overrides_drawn(client):
    """A molecule/string wired into `molecule` mutes the drawn value —
    same rule as a wired file_path on a Structure node."""
    ws = _ws(client)
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "mol2.runbook", "doc": KETCHER_WIRED_DOC}).json()
    agg = wait_run(client, run["id"])
    assert agg["state"] == "completed", agg
    r = client.get(f"/api/orch/runs/{run['id']}/nodes/n_mol/outputs")
    by_port = {o["port"]: o for o in r.json()["outputs"]}
    assert by_port["value"]["value"] == "c1ccccc1"


def test_cast_node_unknown_node(client):
    ws = _ws(client)
    r = client.post("/api/orch/cast_node",
                    json={"ws": ws, "path": "pipe.runbook",
                          "node_id": "nope", "doc": DOC})
    assert r.status_code == 404
    assert "nope" in r.json()["detail"]


def test_bash_node_value_and_log(client):
    """The cow.runbook contract: a small scalar upstream artifact must
    reach the bash script as a VALUE (the log echoes CCCCC, never an
    artifact path), and the pass-through output carries it unchanged."""
    ws = _ws(client)
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "cow.runbook", "doc": BASH_DOC}).json()
    agg = wait_run(client, run["id"])
    assert agg["state"] == "completed", agg

    r = client.get(f"/api/orch/runs/{run['id']}/nodes/n_print/logs?tail=true")
    assert r.status_code == 200, r.text
    lines = r.json()["lines"]
    assert "CCCCC" in lines, lines
    assert not any("/artifacts/" in l for l in lines), lines

    r = client.get(f"/api/orch/runs/{run['id']}/nodes/n_print/outputs")
    by_port = {o["port"]: o for o in r.json()["outputs"]}
    assert by_port["value"]["value"] == "CCCCC"


def test_log_tail_returns_last_lines(client):
    """tail=true reads the END of the log — a printing node's latest
    output, not its first 500 lines."""
    ws = _ws(client)
    noisy = {
        **DOC,
        "nodes": [
            {
                "id": "n_noisy", "kind": "script",
                "ref": "sys:script:python",
                "params": {"code": "@node\ndef noisy():\n"
                           "    for i in range(600):\n"
                           "        print(f'line {i}')\n"
                           "    return {'x': 1}\n"},
                "in": [],
                "out": [{"id": "x", "dtype": "int"}],
                "ui": {"x": 0, "y": 0},
            },
        ],
        "edges": [],
    }
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "noisy.runbook", "doc": noisy}).json()
    wait_run(client, run["id"])

    r = client.get(f"/api/orch/runs/{run['id']}/nodes/n_noisy/logs"
                   "?tail=true&limit=10")
    lines = r.json()["lines"]
    # the epilogue's `[output] x: …` echo is the last line now — the
    # noisy prints still fill the rest of the tail
    assert lines == [f"line {i}" for i in range(591, 600)] \
        + ["[output] x: 1"], lines

    # head mode (default) still pages from the front
    r = client.get(f"/api/orch/runs/{run['id']}/nodes/n_noisy/logs?limit=5")
    assert r.json()["lines"] == [f"line {i}" for i in range(5)]


def test_cast_compile_error_is_400(client):
    ws = _ws(client)
    bad = {**BAD_DOC,
           # bad_socket — the edge's target port doesn't exist on n_up;
           # structural faults still refuse, only dtype mismatches warn
           "edges": [{"id": "bad", "from": "n_src.value", "to": "n_up.nope"}]}
    r = client.post("/api/orch/cast",
                    json={"ws": ws, "path": "pipe.runbook", "doc": bad})
    assert r.status_code == 400
    assert "bad_socket" in r.json()["detail"]


def test_cast_type_mismatch_warns_and_runs(client):
    """BAD_DOC wires string → int: under the advisory policy the cast
    succeeds, the run executes, and the destination node's console opens
    with the warning line."""
    ws = _ws(client)
    r = client.post("/api/orch/cast",
                    json={"ws": ws, "path": "pipe.runbook", "doc": BAD_DOC})
    assert r.status_code == 200, r.text
    run = r.json()
    agg = wait_run(client, run["id"])
    assert agg["state"] == "completed", agg
    logs = client.get(
        f"/api/orch/runs/{run['id']}/nodes/n_up/logs").json()["lines"]
    assert any("warning" in l and "string" in l and "int" in l
               for l in logs), logs
    assert any("up says" in l for l in logs), logs


def test_events_tail(client):
    ws = _ws(client)
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "pipe.runbook", "doc": DOC}).json()
    agg = wait_run(client, run["id"])

    r = client.get(f"/api/orch/runs/{run['id']}/events")
    assert r.status_code == 200
    events = r.json()["events"]
    assert [e["seq"] for e in events] == sorted(e["seq"] for e in events)
    assert any(e["kind"] == "run_status" for e in events)

    # after_seq pages — replaying past the end returns an empty tail
    r = client.get(f"/api/orch/runs/{run['id']}/events?after_seq={agg['seq']}")
    assert r.json()["events"] == []


def test_stop_cancels_and_is_idempotent(client):
    ws = _ws(client)
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "slow.runbook", "doc": SLOW_DOC}).json()

    r = client.post(f"/api/orch/runs/{run['id']}/stop")
    assert r.status_code == 200, r.text
    agg = wait_run(client, run["id"])
    assert agg["state"] == "cancelled", agg

    # stopping a finished run returns its final state — no error, no flip
    r = client.post(f"/api/orch/runs/{run['id']}/stop")
    assert r.status_code == 200
    assert r.json()["status"] == "cancelled"


def test_runs_listed_for_runbook(client):
    """A reloaded canvas reattaches to the latest run via this list."""
    ws = _ws(client)
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "pipe.runbook", "doc": DOC}).json()
    wait_run(client, run["id"])

    r = client.get(f"/api/orch/runs?ws={ws}&path=pipe.runbook")
    assert r.status_code == 200, r.text
    runs = r.json()["runs"]
    assert [x["id"] for x in runs[:1]] == [run["id"]]
    assert runs[0]["status"] == "completed"


def test_unknown_run_is_404(client):
    assert client.get("/api/orch/runs/run_nope").status_code == 404
    assert client.post("/api/orch/runs/run_nope/stop").status_code == 404
    assert client.delete("/api/orch/runs/run_nope").status_code == 404


def test_delete_run_wipes_rows_and_disk(client):
    """The canvas Reset button — rows AND the on-disk run dir go, so a
    reopened console can never pull the log back."""
    ws = _ws(client)
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "pipe.runbook", "doc": DOC}).json()
    wait_run(client, run["id"])
    rid = run["id"]
    lines = client.get(
        f"/api/orch/runs/{rid}/nodes/n_up/logs").json()["lines"]
    assert lines  # real stdout on disk before the reset

    r = client.delete(f"/api/orch/runs/{rid}")
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "id": rid}

    # status, listing, and the log file itself are all gone
    assert client.get(f"/api/orch/runs/{rid}").status_code == 404
    runs = client.get(f"/api/orch/runs?ws={ws}&path=pipe.runbook").json()["runs"]
    assert rid not in [x["id"] for x in runs]
    assert client.get(
        f"/api/orch/runs/{rid}/nodes/n_up/logs").json()["lines"] == []


def test_delete_run_refuses_live(client):
    """A run in flight must not vanish under its dispatchers — 409 and
    the run lives until stopped."""
    ws = _ws(client)
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "slow.runbook", "doc": SLOW_DOC}).json()
    try:
        r = client.delete(f"/api/orch/runs/{run['id']}")
        assert r.status_code == 409, r.text
        assert "stop" in r.json()["detail"].lower()
        assert client.get(f"/api/orch/runs/{run['id']}").status_code == 200
    finally:
        client.post(f"/api/orch/runs/{run['id']}/stop")


def test_delete_runs_for_path_wipes_the_whole_history(client):
    """The canvas Reset button — EVERY run the runbook produced goes,
    not just the one the tab happens to show. Deleting only the adopted
    run leaves older ones for a reopened console to re-adopt. A
    different runbook's history is untouched."""
    ws = _ws(client)
    for _ in range(2):
        run = client.post(
            "/api/orch/cast",
            json={"ws": ws, "path": "pipe.runbook", "doc": DOC}).json()
        wait_run(client, run["id"])
    other = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "other.runbook", "doc": DOC}).json()
    wait_run(client, other["id"])

    before = client.get(
        f"/api/orch/runs?ws={ws}&path=pipe.runbook").json()["runs"]
    assert len(before) == 2

    r = client.delete(f"/api/orch/runs?ws={ws}&path=pipe.runbook")
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True, "deleted": 2}

    assert client.get(
        f"/api/orch/runs?ws={ws}&path=pipe.runbook").json()["runs"] == []
    assert [x["id"] for x in client.get(
        f"/api/orch/runs?ws={ws}&path=other.runbook").json()["runs"]
    ] == [other["id"]]


def test_delete_runs_for_path_refuses_while_live(client):
    ws = _ws(client)
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "slow.runbook", "doc": SLOW_DOC}).json()
    try:
        r = client.delete(f"/api/orch/runs?ws={ws}&path=slow.runbook")
        assert r.status_code == 409, r.text
        assert client.get(f"/api/orch/runs/{run['id']}").status_code == 200
    finally:
        client.post(f"/api/orch/runs/{run['id']}/stop")


def test_cast_missing_file_is_404(client):
    """No doc = read the file; a path that doesn't exist must say so
    rather than fail obscurely inside the executor."""
    ws = _ws(client)
    r = client.post("/api/orch/cast",
                    json={"ws": ws, "path": "ghost.runbook"})
    assert r.status_code == 404


def test_runs_global_feed_lists_all_runbooks(client):
    """GET /api/orch/runs without ws/path — the Experiments panel's
    provenance tab: every run across runbooks, newest first."""
    ws = _ws(client)
    run = client.post(
        "/api/orch/cast",
        json={"ws": ws, "path": "pipe.runbook", "doc": DOC}).json()
    assert wait_run(client, run["id"])["state"] == "completed"

    r = client.get("/api/orch/runs")
    assert r.status_code == 200, r.text
    runs = r.json()["runs"]
    assert runs and runs[0]["id"] == run["id"]
    assert runs[0]["runbook_path"].endswith("pipe.runbook")
    assert runs[0]["trigger_kind"]
