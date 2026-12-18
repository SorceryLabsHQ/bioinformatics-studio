# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Runtime plane — seq-monotonic events, legal transitions only,
collapse-aware logging, lazy tail paging, artifact dedup."""

import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.core.store import Store  # noqa: E402
from app.orchestrator.runtime import (  # noqa: E402
    RuntimeStore, EventLog, ArtifactStore, LogBuffer,
)
from app.orchestrator.runtime.logs import tail_file  # noqa: E402
from app.orchestrator.runtime.store import TransitionError  # noqa: E402
from app.orchestrator.models import NodeError  # noqa: E402


@pytest.fixture()
def rt(store: Store) -> RuntimeStore:
    return RuntimeStore(store)


@pytest.fixture()
def arts(store: Store, tmp_path: Path) -> ArtifactStore:
    return ArtifactStore(store, tmp_path / "artifacts")


def _run(rt: RuntimeStore, nodes=("a", "b")) -> str:
    run = rt.open_run("t.runbook", "h1", node_ids=[
        {"id": n, "title": n, "kind": "tool", "language": ""} for n in nodes])
    return run["id"]


# ── runs / transitions ────────────────────────────────────────────────────

def test_run_lifecycle_legal(rt):
    rid = _run(rt)
    rt.transition_run(rid, "running")
    rt.transition_run(rid, "completed")
    assert rt.get_run(rid)["status"] == "completed"
    assert rt.get_run(rid)["ended_at"]


def test_run_terminal_is_final(rt):
    rid = _run(rt)
    rt.transition_run(rid, "running")
    rt.transition_run(rid, "completed")
    with pytest.raises(TransitionError):
        rt.transition_run(rid, "running")


def test_node_transition_legality(rt):
    rid = _run(rt)
    rt.transition_node(rid, "a", "running", pid=1234)
    rt.transition_node(rid, "a", "completed", exit_code=0)
    nr = rt.node_run(rid, "a")
    assert nr["status"] == "completed" and nr["pid"] == 1234
    with pytest.raises(TransitionError):
        rt.transition_node(rid, "a", "running")   # completed is final


def test_node_error_lands_structured(rt):
    rid = _run(rt)
    rt.transition_node(rid, "a", "running")
    rt.transition_node(rid, "a", "failed", error=NodeError(
        stage="runtime", headline="boom", source={"line": 7}))
    nr = rt.node_run(rid, "a")
    assert nr["error"]["stage"] == "runtime"
    assert nr["error"]["source"]["line"] == 7


# ── event log ─────────────────────────────────────────────────────────────

def test_events_seq_monotonic(rt):
    rid = _run(rt)
    seqs = [e["seq"] for e in rt.events.replay(rid)]
    assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)


def test_events_replay_after_seq(rt):
    rid = _run(rt)
    all_evs = list(rt.events.replay(rid))
    tail = list(rt.events.replay(rid, after_seq=all_evs[0]["seq"]))
    assert len(tail) == len(all_evs) - 1


def test_events_snapshot_folds(rt):
    rid = _run(rt)
    rt.transition_run(rid, "running")
    rt.transition_node(rid, "a", "running")
    rt.transition_node(rid, "a", "completed")
    snap = rt.events.snapshot(rid)
    assert snap["nodes"]["a"]["status"] == "completed"
    assert snap["nodes"]["b"]["status"] == "queued"
    assert snap["run_status"] == "running"


def test_snapshot_ignores_non_lifecycle_events(rt):
    """A log/progress/artifact event after 'completed' must not fold
    into node status — reconnect used to render nodes as 'log'."""
    rid = _run(rt)
    rt.transition_node(rid, "a", "running")
    rt.transition_node(rid, "a", "completed")
    rt.events.append(rid, "log", node_id="a",
                     payload={"stream": "stdout", "text": "tail\n"})
    rt.events.append(rid, "progress", node_id="a", payload={"pct": 99})
    rt.events.append(rid, "artifact", node_id="a",
                     payload={"port": "out", "path": "/x"})
    snap = rt.events.snapshot(rid)
    assert snap["nodes"]["a"]["status"] == "completed"


def test_bad_event_kind_rejected(rt):
    rid = _run(rt)
    with pytest.raises(ValueError):
        rt.events.append(rid, "nonsense")


# ── aggregate / status API shape ──────────────────────────────────────────

def test_aggregate_counts_and_elapsed(rt):
    rid = _run(rt)
    rt.transition_run(rid, "running")
    rt.transition_node(rid, "a", "running")
    rt.transition_node(rid, "a", "completed")
    agg = rt.run_aggregate(rid)
    assert agg["counts"]["completed"] == 1 and agg["counts"]["queued"] == 1
    assert agg["total_nodes"] == 2 and agg["elapsed_s"] is not None


# ── log buffer: collapse-aware streaming ──────────────────────────────────

def test_logbuffer_live_streams_chunks(rt, tmp_path):
    rid = _run(rt)
    buf = LogBuffer(rt.events, rid, "a", tmp_path / "n.log",
                    live=True, flush_ms=0)
    buf.write("line one\nline two\n")
    buf.maybe_flush()
    evs = [e for e in rt.events.replay(rid) if e["kind"] == "log"]
    assert any("line one" in e["payload"]["text"] for e in evs)
    buf.close()


def test_logbuffer_collapsed_ticks_only(rt, tmp_path):
    rid = _run(rt)
    buf = LogBuffer(rt.events, rid, "a", tmp_path / "n.log",
                    live=False, flush_ms=0)
    buf.write("secret detail\nmore\n")
    buf.maybe_flush()
    evs = list(rt.events.replay(rid))
    assert not any(e["kind"] == "log" for e in evs)
    tick = [e for e in evs if e["kind"] == "log_tick"]
    assert tick and tick[0]["payload"]["total_lines"] == 2
    # but the FILE has everything — collapsed hides the socket, not disk
    assert "secret detail" in (tmp_path / "n.log").read_text()
    buf.close()


def test_logbuffer_mode_switch_mid_run(rt, tmp_path):
    rid = _run(rt)
    buf = LogBuffer(rt.events, rid, "a", tmp_path / "n.log",
                    live=False, flush_ms=0)
    buf.write("early\n")
    buf.maybe_flush()
    buf.set_live(True)
    buf.write("now visible\n")
    buf.maybe_flush()
    kinds = [e["kind"] for e in rt.events.replay(rid)]
    assert "log_tick" in kinds and "log" in kinds
    buf.close()


def test_tail_file_lazy_paging(tmp_path):
    p = tmp_path / "big.log"
    p.write_text("\n".join(f"line{i}" for i in range(2000)) + "\n")
    page1 = tail_file(p, offset=0, limit=100)
    assert len(page1["lines"]) == 100 and not page1["eof"]
    page2 = tail_file(p, offset=page1["next_offset"], limit=100)
    assert page2["lines"][0] == "line100"
    # drain
    off, seen = 0, 0
    while True:
        pg = tail_file(p, offset=off, limit=1000)
        seen += len(pg["lines"])
        off = pg["next_offset"]
        if pg["eof"]:
            break
    assert seen == 2000


# ── artifacts ─────────────────────────────────────────────────────────────

def test_artifact_commit_and_dedup(arts, rt, tmp_path):
    r1 = _run(rt); r2 = _run(rt)
    f1 = tmp_path / "v1.tmp"; f1.write_text("same bytes")
    f2 = tmp_path / "v2.tmp"; f2.write_text("same bytes")
    a1 = arts.commit(r1, "n1", "out", f1, dtype="table")
    a2 = arts.commit(r2, "n2", "out", f2, dtype="table")
    assert a1["checksum"] == a2["checksum"]
    # dedup → CoW clone (or full copy): same bytes, INDEPENDENT
    # storage — mutating one run's artifact must not touch the other
    Path(a1["path"]).write_text("changed in place")
    assert Path(a2["path"]).read_text() == "same bytes"


def test_artifact_namespaces_isolated(arts):
    p1 = arts.path("runA", "n", "out")
    p2 = arts.path("runB", "n", "out")
    assert "runA" in str(p1) and "runB" in str(p2) and p1 != p2


def test_artifact_path_traversal_neutralized(arts):
    """Every id segment is runbook-controlled — '..', separators and
    NULs flatten in place instead of escaping the artifact root."""
    root = arts.root.resolve()
    for bad in ("..", "../..", "../../etc", "..\\win", "a/b", "a\\b",
                ".", "", "x\x00y"):
        p = arts.path("run_1", "n", bad).resolve()
        assert str(p).startswith(str(root)), (bad, p)
        assert ".." not in p.relative_to(root).parts
    p = arts.path("run_1", "../node", "out").resolve()
    assert str(p).startswith(str(root))
    p = arts.path("../run", "n", "out").resolve()
    assert str(p).startswith(str(root))


def test_recommit_never_corrupts_hardlink_siblings(arts, rt, tmp_path):
    """Re-committing a port whose dest is already populated: the old
    code fell into copy2-over-existing on os.link's FileExistsError,
    which TRUNCATES the inode — every row hardlinked to it read the new
    bytes while carrying the old checksum."""
    r0, r1 = _run(rt), _run(rt)
    # a dedup source holding the SECOND commit's bytes
    fd = tmp_path / "d.tmp"; fd.write_text("D")
    arts.commit(r0, "src", "p", fd, dedup=False)
    # dest gets populated by content C (dedup of C → shared inode)
    fc1 = tmp_path / "c1.tmp"; fc1.write_text("C")
    a_c1 = arts.commit(r1, "n1", "p", fc1)
    fc2 = tmp_path / "c2.tmp"; fc2.write_text("C")
    a_c2 = arts.commit(r1, "n2", "p", fc2)   # hardlink → same inode as a_c1
    # re-commit the SAME port with content D — dedup hits the r0 row
    fd2 = tmp_path / "d2.tmp"; fd2.write_text("D")
    a_d = arts.commit(r1, "n2", "p", fd2)
    assert a_d["checksum"] != a_c2["checksum"]
    # sibling must still read C — the re-commit replaced the link, not
    # the bytes underneath it
    assert Path(a_c1["path"]).read_text() == "C"
    assert Path(a_d["path"]).read_text() == "D"


def test_find_upstream_respects_scope(arts, rt):
    """Same node id under two zone scopes must not cross-bind — the
    root-scope lookup used to pick the newest row across ALL scopes."""
    rid = _run(rt)
    f_root = arts.root / "r.tmp"; f_root.write_text("root")
    f_zone = arts.root / "z.tmp"; f_zone.write_text("zone")
    a_root = arts.commit(rid, "n", "out", f_root)
    arts.commit(rid, "n", "out", f_zone, scope_path="z[1]")
    got = arts.find_upstream(rid, "n", "out", scope_path="")
    assert got["id"] == a_root["id"]
    got_z = arts.find_upstream(rid, "n", "out", scope_path="z[1]")
    assert got_z["scope_path"] == "z[1]"


def test_transition_attempt_scoped(rt):
    """Retry rows: transitioning attempt 2 must not rewrite attempt 1's
    terminal row — the failed attempt is history, not mutable state."""
    rid = _run(rt)
    rt.transition_node(rid, "a", "running", attempt=1)
    rt.transition_node(rid, "a", "failed", attempt=1,
                       error=NodeError(stage="runtime", headline="boom"))
    rt.transition_node(rid, "a", "queued", attempt=2)
    rt.transition_node(rid, "a", "running", attempt=2, pid=99)
    rt.transition_node(rid, "a", "completed", attempt=2, exit_code=0)
    rows = [r for r in rt.node_runs(rid) if r["node_id"] == "a"]
    a1 = next(r for r in rows if (r.get("attempt") or 1) == 1)
    a2 = next(r for r in rows if (r.get("attempt") or 1) == 2)
    assert a1["status"] == "failed" and a1["error"]["headline"] == "boom"
    assert a2["status"] == "completed" and a2["pid"] == 99
    agg = rt.run_aggregate(rid)
    # aggregate counts latest attempt only — the failed attempt row is
    # history, not a second failed node
    assert agg["counts"]["completed"] == 1
    assert "failed" not in agg["counts"]


def test_transition_pid_update_is_not_a_retransition(rt):
    """running → running carries the pid — a field update, not an event."""
    rid = _run(rt)
    rt.transition_node(rid, "a", "running")
    before = [e for e in rt.events.replay(rid) if e["kind"] == "running"]
    rt.transition_node(rid, "a", "running", pid=4321)
    after = [e for e in rt.events.replay(rid) if e["kind"] == "running"]
    assert len(after) == len(before)          # no duplicate running event
    assert rt.node_run(rid, "a")["pid"] == 4321


def test_commit_inline(arts, rt):
    rid = _run(rt)
    art = arts.commit_inline(rid, "n1", "value", {"a": 1})
    import json
    assert json.loads(Path(art["path"]).read_text()) == {"a": 1}


# ── resume lookup ─────────────────────────────────────────────────────────

def test_find_resumable_matches_plan_hash(rt):
    rid = _run(rt)
    rt.transition_run(rid, "running")
    rt.transition_run(rid, "completed")
    assert rt.find_resumable("t.runbook", "h1")["id"] == rid
    assert rt.find_resumable("t.runbook", "other-hash") is None
    assert rt.find_resumable("other.runbook", "h1") is None
