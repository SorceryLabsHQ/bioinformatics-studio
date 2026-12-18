# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Regression guards for the orchestrator hardening pass: config-driven
flags, atomic node transitions, event-log bounds, the cancel bridge,
retention (opt-in, lineage-safe), router dependency direction, and the
spatial/notebook/log fixes."""

import json
import logging
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.orchestrator import nbk
from app.orchestrator.compiler import Compiler
from app.orchestrator.flags import OrchestratorFlags
from app.orchestrator.runtime.artifacts import ArtifactStore
from app.orchestrator.runtime.logs import LogBuffer
from app.orchestrator.runtime.store import RuntimeStore, TransitionError
from app.orchestrator.service import OrchestratorService, get_orchestrator


def doc(nodes, edges):
    return {"format": "sorcery-runbook", "format_version": 2, "name": "t",
            "nodes": nodes, "edges": edges}


def wait_terminal(svc, run_id, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        agg = svc.status(run_id)
        if agg["state"] in ("completed", "failed", "cancelled"):
            agg["status"] = agg["state"]
            agg["nodes"] = {n["node_id"]: n for n in agg["nodes"]}
            return agg
        time.sleep(0.05)
    raise TimeoutError(svc.status(run_id))


@pytest.fixture()
def svc(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(max_parallel_nodes=2, log_flush_ms=0))
    yield s
    s.shutdown()


# ── flags ─────────────────────────────────────────────────────────────

def test_flags_reject_bad_enum():
    with pytest.raises(ValueError):
        OrchestratorFlags(default_policy="bogus")
    with pytest.raises(ValueError):
        OrchestratorFlags(sqlite_synchronous="sometimes")


def test_flags_from_config_warns_on_unknown_and_survives_bad_values(caplog):
    with caplog.at_level(logging.WARNING):
        f = OrchestratorFlags.from_config(
            {"max_loop_items": 7, "max_loop_itmes": 9})
    assert f.max_loop_items == 7
    assert "max_loop_itmes" in caplog.text
    # one bad value must not 500 every request — falls back to defaults
    assert OrchestratorFlags.from_config(
        {"default_policy": "nope"}) == OrchestratorFlags()


def test_get_orchestrator_reads_config_and_is_single_instance(store, tmp_path):
    class Ctx:
        def store_for(self, uid): return store
        def user_dir(self, uid): return tmp_path / uid

    cfg = SimpleNamespace(get=lambda k, d=None: (
        {"max_loop_items": 3} if k == "orchestrator" else d))
    state = SimpleNamespace(orchs={}, config=cfg, user_ctx=Ctx(), bus=None)
    a = get_orchestrator(state, "u1")
    try:
        assert a.flags.max_loop_items == 3
        assert get_orchestrator(state, "u1") is a
    finally:
        a.shutdown()


def test_synchronous_level_reaches_every_thread(store):
    store.set_synchronous("normal")
    seen = {}

    def probe(name):
        seen[name] = store.read_one("PRAGMA synchronous")[0]

    for name in ("t1", "t2"):
        t = threading.Thread(target=probe, args=(name,))
        t.start(); t.join()
    assert set(seen.values()) == {1}              # 1 == NORMAL


# ── transitions / events ──────────────────────────────────────────────

def _run(rt):
    return rt.open_run("a.runbook", "h", node_ids=[{"id": "a"}])["id"]


def test_transition_event_and_state_are_consistent(store):
    rt = RuntimeStore(store)
    rid = _run(rt)
    rt.transition_node(rid, "a", "running", attempt=1)
    rt.transition_node(rid, "a", "completed", attempt=1)
    seqs = [e["seq"] for e in rt.events.replay(rid)]
    assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)
    kinds = [e["kind"] for e in rt.events.replay(rid) if e["node_id"] == "a"]
    assert kinds[-2:] == ["running", "completed"]
    assert rt.node_run(rid, "a")["status"] == "completed"


def test_illegal_transition_leaves_no_row_and_no_event(store):
    rt = RuntimeStore(store)
    rid = _run(rt)
    before = rt.events.latest_seq(rid)
    with pytest.raises(TransitionError):
        rt.transition_node(rid, "ghost", "completed")   # queued → completed
    assert rt.node_run(rid, "ghost") is None
    assert rt.events.latest_seq(rid) == before


def test_retry_attempt_appends_a_row(store):
    rt = RuntimeStore(store)
    rid = _run(rt)
    rt.transition_node(rid, "a", "running", attempt=1)
    rt.transition_node(rid, "a", "failed", attempt=1)
    rt.transition_node(rid, "a", "queued", attempt=2)
    assert [r["attempt"] for r in rt.node_runs(rid)
            if r["node_id"] == "a"] == [1, 2]


def test_seq_counter_survives_a_fresh_eventlog(store):
    rt = RuntimeStore(store)
    rid = _run(rt)
    last = rt.events.append(rid, "log", node_id="a", payload={"text": "x"})
    rt2 = RuntimeStore(store)                  # cold counter → reseeds
    assert rt2.events.append(rid, "log", node_id="a",
                             payload={"text": "y"}) == last + 1


def test_delete_run_frees_event_caches(store):
    rt = RuntimeStore(store)
    rid = _run(rt)
    rt.events.append(rid, "log", node_id="a", payload={"text": "x"})
    assert rid in rt.events._seq_locks and rid in rt.events._next_seq
    rt.delete_run(rid)
    assert rid not in rt.events._seq_locks
    assert rid not in rt.events._next_seq


def test_logbuffer_event_cap_keeps_the_file_complete(store, tmp_path):
    rt = RuntimeStore(store)
    rid = _run(rt)
    log = tmp_path / "stdout.log"
    buf = LogBuffer(rt.events, rid, "a", log, flush_ms=0, max_events=3)
    for i in range(10):
        buf.write(f"line {i}\n")
        buf.maybe_flush(force=True)
    buf.close()
    logs = [e for e in rt.events.replay(rid) if e["kind"] == "log"]
    assert len(logs) == 4                      # 3 chunks + one cap notice
    assert "cap reached" in logs[-1]["payload"]["text"]
    assert log.read_text().count("\n") == 10


# ── compiler: router route.node direction ─────────────────────────────

def _router(routes_node, edges_extra=()):
    nodes = [
        {"id": "src", "kind": "tool", "ref": "sys:data:int",
         "params": {"value": 1}, "in": [],
         "out": [{"id": "value", "dtype": "int"}]},
        {"id": "r", "kind": "tool", "ref": "sys:agent:router",
         "params": {"strategy": "rule",
                    "routes": [{"name": "a", "node": routes_node,
                                "default": True}]},
         "in": [{"id": "input", "dtype": "any"}], "out": []},
        {"id": "t", "kind": "script", "ref": "sys:script:python",
         "params": {"code": "x = 1"}, "in": [],
         "out": [{"id": "x", "dtype": "any"}]},
    ]
    edges = [{"id": "e1", "from": "src.value", "to": "r.input"},
             *edges_extra]
    return doc(nodes, edges)


def test_route_target_runs_after_router():
    plan = Compiler().compile(_router("t"))
    assert plan.ok
    assert list(plan.order).index("r") < list(plan.order).index("t")


def test_route_node_naming_an_upstream_node_still_compiles():
    # `src` already feeds the router — a reverse edge would be a false
    # cycle in a doc that compiled before; ordering is already correct
    plan = Compiler().compile(_router("src"))
    assert plan.ok, plan.errors
    assert list(plan.order).index("src") < list(plan.order).index("r")


def test_route_node_unknown_is_still_a_bad_ref():
    plan = Compiler().compile(_router("nope"))
    assert not plan.ok
    assert any(e.get("code") == "bad_ref" for e in plan.errors)


# ── artifacts ─────────────────────────────────────────────────────────

def test_dedup_flag_off_never_shares_bytes(store, tmp_path):
    arts = ArtifactStore(store, tmp_path / "art", dedup=False)
    rt = RuntimeStore(store)
    ra, rb = _run(rt), _run(rt)
    for rid in (ra, rb):
        t = tmp_path / f"{rid}.tmp"
        t.write_text("same")
        arts.commit(rid, "n", "p", t, dtype="file")
    pa = Path(arts.for_node(ra, "n")[0]["path"])
    pb = Path(arts.for_node(rb, "n")[0]["path"])
    assert pa.stat().st_ino != pb.stat().st_ino


def test_inline_artifacts_are_stamped_json(store, tmp_path):
    arts = ArtifactStore(store, tmp_path / "art")
    rid = _run(RuntimeStore(store))
    a = arts.commit_inline(rid, "n", "v", {"k": 1}, dtype="dict")
    assert json.loads(a["meta"])["format"] == "json"


# ── notebook capture ──────────────────────────────────────────────────

def test_oversize_pickle_is_not_decoded(tmp_path):
    import pickle
    p = tmp_path / "big.pkl"
    p.write_bytes(pickle.dumps(list(range(10_000))))
    blocks = nbk.blocks_for_capture(
        "L", "n", "", [{"port_id": "o", "path": str(p),
                        "bytes": p.stat().st_size}],
        max_block_bytes=100)
    assert "truncated" in json.dumps(blocks) or "binary" in json.dumps(blocks)
    assert "9999" not in json.dumps(blocks)


# ── end-to-end ────────────────────────────────────────────────────────

def test_spatial_viewer_gets_workspace_relative_path_from_file_node(svc, tmp_path):
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "sample.h5ad").write_bytes(b"x")
    d = doc([
        {"id": "f", "kind": "tool", "ref": "sys:file:file",
         "params": {"path": "sample.h5ad"}, "in": [],
         "out": [{"id": "file", "dtype": "file"}], "ui": {}},
        {"id": "v", "kind": "tool", "ref": "sys:view:spatial",
         "params": {}, "in": [{"id": "file", "dtype": "file"}],
         "out": [{"id": "view", "dtype": "dict"}], "ui": {}},
    ], [{"id": "e1", "from": "f.file", "to": "v.file"}])
    run = svc.cast_doc(d, "sp.runbook", ws_root=str(ws))
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    spec = json.loads(Path(
        svc.artifacts.for_node(run["id"], "v")[0]["path"]).read_text())
    assert spec["__spatial__"] is True
    assert spec["file"] == "sample.h5ad"       # not the artifact-store path


def test_cancel_bridge_stops_a_running_node_and_releases_its_thread(svc):
    d = doc([{"id": "s", "kind": "script", "ref": "sys:script:bash",
              "params": {"code": "sleep 30"}, "in": [], "out": [],
              "ui": {}}], [])
    run = svc.cast_doc(d, "sleep.runbook")
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        nodes = {n["node_id"]: n for n in svc.status(run["id"])["nodes"]}
        if nodes.get("s", {}).get("status") == "running":
            break
        time.sleep(0.05)
    t0 = time.monotonic()
    svc.stop(run["id"])
    agg = wait_terminal(svc, run["id"], timeout=15)
    assert agg["status"] == "cancelled"
    assert time.monotonic() - t0 < 10


def test_cancel_bridge_threads_do_not_outlive_finished_runs(svc):
    d = doc([{"id": "s", "kind": "script", "ref": "sys:script:bash",
              "params": {"code": "echo hi"}, "in": [], "out": [],
              "ui": {}}], [])
    for _ in range(3):
        wait_terminal(svc, svc.cast_doc(d, "hi.runbook")["id"])
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if not [t for t in threading.enumerate()
                if t.name == "sorcery-cancel-bridge"]:
            return
        time.sleep(0.2)
    pytest.fail("cancel-bridge threads leaked past run completion")


def test_node_logs_roll_up_nested_scopes(svc, tmp_path):
    rid = svc.rt.open_run("a.runbook", "h")["id"]
    for scope in ("l1[0]", "l1[0]/bp"):
        svc.rt.transition_node(rid, "inner", "running", scope_path=scope)
        seg = scope.replace("[", "_").replace("]", "")
        p = (svc.artifacts.root / rid / "__work__" / seg.replace("/", "/")
             / "inner" / "stdout.log")
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(f"hello from {scope}\n")
    out = svc.node_logs(rid, "l1")
    text = "\n".join(out["lines"])
    assert "hello from l1[0]" in text
    # paging honours offset instead of replaying page one forever
    again = svc.node_logs(rid, "l1", offset=out["next_offset"])
    assert again["lines"] == []


# ── retention ─────────────────────────────────────────────────────────

def _age(store, rid, days):
    store.write(
        "UPDATE runs SET created_at=datetime('now', ?) WHERE id=?",
        (f"-{days} days", rid))


def _finish(svc, rid):
    svc.rt.transition_run(rid, "running")
    svc.rt.transition_run(rid, "completed")


def test_prune_is_opt_in(store, tmp_path):
    assert OrchestratorFlags().prune_on_boot is False
    s = OrchestratorService(store, tmp_path)
    try:
        rid = s.rt.open_run("a.runbook", "h")["id"]
        _finish(s, rid)
        _age(store, rid, 400)
        s2 = OrchestratorService(store, tmp_path)      # boot, default flags
        s2.shutdown()
        assert s.rt.get_run(rid) is not None
    finally:
        s.shutdown()


def test_prune_drops_old_terminal_runs_only(store, tmp_path):
    s = OrchestratorService(store, tmp_path,
                            flags=OrchestratorFlags(retention_days=30))
    try:
        old = s.rt.open_run("a.runbook", "h")["id"]
        _finish(s, old); _age(store, old, 90)
        fresh = s.rt.open_run("a.runbook", "h")["id"]
        _finish(s, fresh)
        live_old = s.rt.open_run("a.runbook", "h")["id"]   # still queued
        _age(store, live_old, 90)
        assert s.prune() == 1
        assert s.rt.get_run(old) is None
        assert s.rt.get_run(fresh) is not None
        assert s.rt.get_run(live_old) is not None
    finally:
        s.shutdown()


def test_prune_keeps_runs_a_later_run_resumed_from(store, tmp_path):
    s = OrchestratorService(store, tmp_path,
                            flags=OrchestratorFlags(retention_days=30))
    try:
        parent = s.rt.open_run("a.runbook", "h")["id"]
        child = s.rt.open_run("a.runbook", "h")["id"]
        for r in (parent, child):
            _finish(s, r)
        _age(store, parent, 90)
        s.rt.record_node_input(child, "a", scope_path="", attempt=1,
                               port_id="p", source="resume",
                               artifact_id=None, src_run_id=parent,
                               value_hash=None)
        assert s.prune() == 0
        assert s.rt.get_run(parent) is not None
    finally:
        s.shutdown()


def test_prune_history_cap_keeps_newest(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(retention_days=0, run_history_limit=2))
    try:
        ids = []
        for _ in range(4):
            rid = s.rt.open_run("a.runbook", "h")["id"]
            _finish(s, rid)
            ids.append(rid)
        assert s.prune() == 2
        assert [s.rt.get_run(i) is not None for i in ids] == [
            False, False, True, True]
    finally:
        s.shutdown()
