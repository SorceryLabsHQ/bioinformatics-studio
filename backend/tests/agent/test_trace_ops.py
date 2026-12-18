# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""trace_op — the agent reads a campaign journal as structure, not
JSONL: summary/report/iter/errors/spans projections over .tracebook +
merged .minitrace files."""

import json
from pathlib import Path

from app.agent.tools import dispatch


def ws_of(ctx):
    return ctx.workspaces.list()[0].id


def _journal(ctx, root: Path):
    """A two-iteration campaign index + one detail file — the same
    record shapes bp_exec journals."""
    rid = "run_test1234"
    lines = [
        {"t": "header", "format": "tbk/1", "created": "2026-01-01T00:00:00"},
        {"t": "section", "run_id": rid, "node_id": "n_bp1",
         "runbook": "body.runbook", "seed": 7,
         "opened": "2026-01-01T00:00:00"},
        {"t": "span", "span": "sp_n_bp1", "kind": "loop",
         "name": "n_bp1", "run_id": rid,
         "started": "2026-01-01T00:00:00.000+00:00", "status": "ok"},
        {"t": "span", "span": "sp_n_bp1[0]/propose", "kind": "proposal",
         "name": "propose 0", "parent": "sp_n_bp1[0]", "run_id": rid,
         "attrs": {"bindings": {"x.value": 1}, "proposed_by": "grid"}},
        {"t": "span", "span": "sp_n_bp1[0]", "kind": "iteration",
         "name": "iter 0", "parent": "sp_n_bp1", "run_id": rid,
         "seq": 0, "scope": "n_bp1[0]",
         "started": "2026-01-01T00:00:01.100+00:00", "status": "ok",
         "latency_ms": 1200, "input": {"x.value": 1},
         "attrs": {"outcome": "accepted", "energy": -1.5,
                  "scores": {"s": -1.5}, "proposed_by": "grid"}},
        {"t": "score", "span": "sp_n_bp1[0]", "run_id": rid,
         "name": "s", "value": -1.5},
        {"t": "span", "span": "sp_n_bp1[1]/propose", "kind": "proposal",
         "name": "propose 1", "parent": "sp_n_bp1[1]", "run_id": rid,
         "attrs": {"bindings": {"x.value": 2}, "proposed_by": "grid"}},
        {"t": "span", "span": "sp_n_bp1[1]", "kind": "iteration",
         "name": "iter 1", "parent": "sp_n_bp1", "run_id": rid,
         "seq": 1, "scope": "n_bp1[1]",
         "started": "2026-01-01T00:00:03.300+00:00", "status": "failed",
         "latency_ms": 500, "input": {"x.value": 2},
         "attrs": {"outcome": "failed", "energy": 0.0,
                  "scores": {"s": 0.0}}},
        {"t": "score", "span": "sp_n_bp1[1]", "run_id": rid,
         "name": "s", "value": 0.0},
        {"t": "item", "i": 1, "run_id": rid, "status": "failed",
         "scope": "n_bp1[1]", "error": "node boom.py exploded"},
        {"t": "close", "run_id": rid, "status": "ok",
         "closed": "2026-01-01T00:00:05", "iters": 2, "failed": 1},
    ]
    idx = root / "camp.tracebook"
    idx.write_text("\n".join(json.dumps(r) for r in lines))
    det_dir = root / "camp"
    det_dir.mkdir()
    det = [
        {"t": "section", "run_id": rid, "node_id": "n_bp1", "iter": 1,
         "scope": "n_bp1[1]"},
        {"t": "span", "span": "sp_n_bp1[1]", "kind": "iteration",
         "name": "iter 1", "parent": "sp_n_bp1", "run_id": rid,
         "seq": 1, "scope": "n_bp1[1]",
         "started": "2026-01-01T00:00:03.300+00:00", "status": "failed",
         "latency_ms": 500},
        {"t": "span", "span": "sp_n_bp1[1]/n_a", "kind": "node_call",
         "name": "Step A", "parent": "sp_n_bp1[1]", "run_id": rid,
         "scope": "n_bp1[1]", "started": "2026-01-01T00:00:03",
         "status": "completed", "latency_ms": 400,
         "attrs": {"ref": "sys:script:python", "lang": "python"}},
        {"t": "span", "span": "sp_n_bp1[1]/n_b", "kind": "node_call",
         "name": "Step B", "parent": "sp_n_bp1[1]", "run_id": rid,
         "scope": "n_bp1[1]", "started": "2026-01-01T00:00:03",
         "status": "failed", "latency_ms": 100,
         "status_message": "boom.py exploded"},
        {"t": "close", "run_id": rid, "status": "ok", "iter": 1,
         "closed": "2026-01-01T00:00:04"},
    ]
    (det_dir / f"{rid}-n_bp1-it0001.minitrace").write_text(
        "\n".join(json.dumps(r) for r in det))
    return "camp.tracebook"


def call(ctx, **kw):
    return dispatch(ctx, "trace_op", kw)


def test_summary_merges_minitrace(ctx, workspace):
    root = Path(workspace.list()[0].path)
    path = _journal(ctx, root)
    r = call(ctx, ws=ws_of(ctx), path=path, action="summary")
    assert r["ok"], r
    res = r["result"]
    assert res["minitraces"] == 1
    run = res["runs"][0]
    assert run["run_id"] == "run_test1234"
    assert run["status"] == "ok"
    assert run["iters"]["total"] == 2
    assert run["iters"]["ok"] == 1 and run["iters"]["failed"] == 1
    assert run["scores"]["s"]["min"] == -1.5
    assert run["scores"]["s"]["max"] == 0.0
    led = {row["i"]: row for row in run["iterations"]}
    assert led[0]["binds"] == {"x.value": 1}
    assert led[0]["proposed_by"] == "grid"
    # minitrace node calls merged + aggregated by name
    nodes = {n["node"]: n for n in run["top_nodes"]}
    assert nodes["Step B"]["failed"] == 1
    # the failed span's message and the item error both surface
    msgs = " ".join(e.get("message", "") for e in run["errors"])
    assert "boom.py exploded" in msgs


def test_iter_drills_one_iteration(ctx, workspace):
    root = Path(workspace.list()[0].path)
    path = _journal(ctx, root)
    r = call(ctx, ws=ws_of(ctx), path=path, action="iter", i=1)
    assert r["ok"], r
    res = r["result"]
    assert res["iteration"]["outcome"] == "failed"
    names = [s["name"] for s in res["spans"]]
    # the proposal child belongs to the iteration too — it comes
    # before the node calls it launched
    assert names == ["propose 1", "Step A", "Step B"]
    step = {s["name"]: s for s in res["spans"]}
    assert step["Step A"]["lang"] == "python"
    assert step["Step B"]["status"] == "failed"


def test_errors_and_spans_actions(ctx, workspace):
    root = Path(workspace.list()[0].path)
    path = _journal(ctx, root)
    r = call(ctx, ws=ws_of(ctx), path=path, action="errors")
    assert r["ok"], r
    errs = r["result"]["run_test1234"]
    assert any(e["kind"] == "item" for e in errs)
    assert any("boom" in e.get("message", "") for e in errs)

    r = call(ctx, ws=ws_of(ctx), path=path, action="spans",
             kind="proposal")
    assert r["ok"], r
    # no-start spans floor to their parent's started — in sequence
    assert [s["name"] for s in r["result"]["spans"]] == [
        "propose 0", "propose 1"]
    assert all(s["ts"] for s in r["result"]["spans"])


def test_report_is_bounded_markdown(ctx, workspace):
    root = Path(workspace.list()[0].path)
    path = _journal(ctx, root)
    r = call(ctx, ws=ws_of(ctx), path=path, action="report")
    assert r["ok"], r
    rep = r["result"]["report"]
    assert "# trace report" in rep
    assert "run run_test1234" in rep
    assert "| 0 |" in rep
    assert "Step B" in rep


def test_find_lists_traces(ctx, workspace):
    root = Path(workspace.list()[0].path)
    _journal(ctx, root)
    r = call(ctx, ws=ws_of(ctx), action="find")
    assert r["ok"], r
    hits = r["result"]["traces"]
    assert len(hits) == 1
    assert hits[0]["path"] == "camp.tracebook"
    assert hits[0]["minitraces"] == 1


def test_minitrace_alone_and_bad_args(ctx, workspace):
    root = Path(workspace.list()[0].path)
    _journal(ctx, root)
    det = next((root / "camp").glob("*.minitrace"))
    r = call(ctx, ws=ws_of(ctx), path=det.name.split("/")[-1]
             and f"camp/{det.name}", action="summary")
    assert r["ok"], r
    assert r["result"]["runs"][0]["iters"]["total"] == 1

    # a run id the model rebuilt from the filename ({run}-{node}-itNN)
    # errors naming the real ids instead of an empty summary
    r = call(ctx, ws=ws_of(ctx), path="camp.tracebook",
             run="run_test1234-n_bp1", action="summary")
    assert not r["ok"] and "run_test1234" in r["error"]["message"]

    r = call(ctx, ws=ws_of(ctx), path="nope.txt", action="summary")
    assert not r["ok"]
    r = call(ctx, ws=ws_of(ctx), path="camp.tracebook",
             action="iter", i=9)
    assert not r["ok"] and "seq" in r["error"]["message"]


def test_ws_is_optional(ctx, workspace):
    """The live regression: the model sent {path} with no ws and
    looped on 'needs {ws, path}'. Now the path resolves across the
    registered workspaces."""
    root = Path(workspace.list()[0].path)
    _journal(ctx, root)
    # relative, no ws — the exact call shape from the loop
    r = call(ctx, path="camp.tracebook", action="summary")
    assert r["ok"], r
    assert r["result"]["runs"][0]["run_id"] == "run_test1234"
    # absolute path inside the workspace
    r = call(ctx, path=str(root / "camp.tracebook"), action="summary")
    assert r["ok"], r
    # minitrace relative path, no ws
    det = next((root / "camp").glob("*.minitrace"))
    r = call(ctx, path=f"camp/{det.name}", action="iter", i=1)
    assert r["ok"], r
    # missing everywhere — error names the workspace + points at find
    r = call(ctx, path="gone.tracebook", action="summary")
    assert not r["ok"] and r["error"]["code"] == "not_found"
    # absolute path outside every workspace
    outside = Path(workspace.list()[0].path).parent / "x.tracebook"
    outside.write_text('{"t": "header"}\n')
    r = call(ctx, path=str(outside), action="summary")
    assert not r["ok"] and r["error"]["code"] == "bad_path"
    assert "workspace" in r["error"]["message"]


def test_find_without_ws_scans_all(ctx, workspace):
    root = Path(workspace.list()[0].path)
    _journal(ctx, root)
    r = call(ctx, action="find")
    assert r["ok"], r
    hits = r["result"]["traces"]
    assert len(hits) == 1
    assert hits[0]["ws"] == ws_of(ctx)
    assert hits[0]["path"] == "camp.tracebook"
