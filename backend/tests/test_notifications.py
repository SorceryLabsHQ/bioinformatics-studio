# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Notifications — persisted per-user feed behind the bell.

Covers the Store CRUD, the REST surface, and the orchestrator
producer: a cast creates one `run:<id>` row that updates in place
(running → terminal) instead of stacking a row per transition.
"""

import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.core.notifications import push, update  # noqa: E402
from app.orchestrator.flags import OrchestratorFlags  # noqa: E402
from app.orchestrator.service import OrchestratorService  # noqa: E402
from _auth_util import login_as as _login


# -- store CRUD -------------------------------------------------------------

def test_store_crud(store):
    n = store.add_notification("run", "pipe.runbook", body="Run started",
                               status="running", progress=0.0,
                               data={"run_id": "run_1"})
    assert n["id"].startswith("ntf_")
    assert n["data"]["run_id"] == "run_1"
    assert store.unread_count() == 1

    # stable id → same row updates in place
    store.add_notification("run", "pipe.runbook", nid=n["id"],
                           status="done")
    assert len(store.list_notifications()) == 1

    upd = store.update_notification(n["id"], status="done", progress=None,
                                    body="2/2 completed")
    assert upd["status"] == "done" and upd["progress"] is None

    assert store.mark_notification_read(n["id"]) is True
    assert store.mark_notification_read(n["id"]) is False  # already read
    assert store.unread_count() == 0

    assert store.delete_notification(n["id"]) is True
    assert store.delete_notification(n["id"]) is False
    assert store.list_notifications() == []


def test_push_publishes_and_updates(store):
    from conftest import CollectBus
    bus = CollectBus()
    row = push(store, bus, "u1", kind="agent", title="Agent", body="hi")
    assert bus.events[-1][1] == "notification.upsert"
    assert bus.events[-1][2]["id"] == row["id"]
    assert bus.owners[-1] == "u1"

    update(store, bus, "u1", row["id"], status="done")
    assert bus.events[-1][2]["status"] == "done"


def test_terminal_status_is_absorbing(store):
    """A stale producer must not regress a finished card to 'running' —
    done/failed/cancelled/completed are absorbing on both write paths."""
    n = store.add_notification("run", "pipe", nid="run:x",
                               status="running", progress=0.5)
    store.add_notification("run", "pipe", nid="run:x", status="done")

    # upsert path: the whole update is refused, not just the status
    store.add_notification("run", "pipe", nid="run:x", status="running",
                           progress=0.1)
    n = store.get_notification("run:x")
    assert n["status"] == "done"

    # patch path: status stays frozen but other fields still land
    upd = store.update_notification("run:x", status="running",
                                    body="still going?")
    assert upd["status"] == "done"
    assert upd["body"] == "still going?"

    # read_at still works on a terminal row
    assert store.mark_notification_read("run:x") is True


def test_upsert_keeps_created_at_and_read_state(store):
    """The old INSERT OR REPLACE rewrote created_at/read_at on every
    status tick — an unread card 'finished' minutes ago would sort as
    new and stay unread. Upsert preserves both."""
    store.add_notification("run", "pipe", nid="run:y", status="running")
    n = store.get_notification("run:y")
    store.mark_notification_read("run:y")
    store.add_notification("run", "pipe", nid="run:y", status="done")
    n2 = store.get_notification("run:y")
    assert n2["status"] == "done"
    assert n2["created_at"] == n["created_at"]
    assert n2["read_at"] is not None


# -- REST -------------------------------------------------------------------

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


def test_rest_surface(client):
    r = client.get("/api/notifications")
    assert r.status_code == 200 and r.json() == {"items": [], "unread": 0}

    # seed one straight into the user's store, then exercise the surface
    user_id = client.get("/api/auth/me").json()["id"]
    store = client.app.state.user_ctx.store_for(user_id)
    n = push(store, client.app.state.bus, user_id,
             kind="system", title="hello", body="world")

    r = client.get("/api/notifications")
    assert r.json()["unread"] == 1
    assert r.json()["items"][0]["title"] == "hello"

    assert client.post(f"/api/notifications/{n['id']}/read").status_code == 200
    assert client.get("/api/notifications").json()["unread"] == 0

    assert client.post("/api/notifications/read-all").status_code == 200
    assert client.post("/api/notifications/clear").json()["cleared"] == 1
    assert client.delete("/api/notifications/none").status_code == 404


def test_rest_requires_auth(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    from app.main import app
    with TestClient(app) as c:
        assert c.get("/api/notifications").status_code == 401


# -- orchestrator producer ----------------------------------------------------

def _data_node(nid, val=1):
    return {"id": nid, "kind": "tool", "ref": "sys:data:int",
            "params": {"value": val}, "in": [],
            "out": [{"id": "value", "dtype": "int"}], "ui": {"x": 0, "y": 0}}


def _script_node(nid, code, in_=None, out=None):
    return {"id": nid, "kind": "script", "ref": "sys:script:python",
            "params": {"code": code}, "in": in_ or [],
            "out": out or [{"id": "out", "dtype": "int"}],
            "ui": {"x": 0, "y": 0}}


@pytest.fixture()
def svc(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(max_parallel_nodes=2, log_flush_ms=0))
    yield s
    s.shutdown()


def _wait_terminal(svc, run_id, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if svc.status(run_id)["state"] in ("completed", "failed",
                                           "cancelled"):
            return
        time.sleep(0.05)
    raise TimeoutError(f"run {run_id} never terminated")


def _wait_notice(store, nid, status, timeout=30):
    """Notifications update a beat AFTER the run row's terminal
    transition (async by design) — poll with a deadline rather than
    assuming one commit covers both."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        n = store.get_notification(nid)
        if n is not None and n["status"] == status:
            return n
        time.sleep(0.05)
    return store.get_notification(nid)


def test_run_notification_lifecycle(store, svc):
    """cast → running row; finish → same row flips terminal with the
    per-node summary. One row per run, not one per transition."""
    doc = {"format": "sorcery-runbook", "format_version": 2, "name": "t",
           "nodes": [_data_node("a", 2),
                     _script_node("b", "@node\ndef f(value):\n"
                                      "    return {'out': value * 2}\n",
                                  in_=[{"id": "value", "dtype": "int"}])],
           "edges": [{"id": "e", "from": "a.value", "to": "b.value"}]}
    run = svc.orch.cast(svc.compile_doc(doc, "t.runbook"), "t.runbook")
    n = store.get_notification(f"run:{run['id']}")
    assert n is not None and n["status"] == "running"
    assert n["data"]["run_id"] == run["id"]

    _wait_terminal(svc, run["id"])
    n = _wait_notice(store, f"run:{run['id']}", "completed")
    assert n is not None and n["status"] == "completed"
    assert "2/2 completed" in n["body"]
    assert n["progress"] is None  # bar hidden once terminal
    assert len(store.list_notifications()) == 1


def test_failed_run_notification(store, svc):
    doc = {"format": "sorcery-runbook", "format_version": 2, "name": "t",
           "nodes": [_script_node("boom", "@node\ndef f():\n"
                                          "    raise SystemExit(3)\n")],
           "edges": []}
    run = svc.orch.cast(svc.compile_doc(doc, "t.runbook"), "t.runbook")
    _wait_terminal(svc, run["id"])
    n = _wait_notice(store, f"run:{run['id']}", "failed")
    assert n is not None and n["status"] == "failed"
    assert "failed" in n["body"]
