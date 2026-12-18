# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""End-to-end — real subprocesses, real artifact passing between nodes,
stop/cancel, parallel multi-file runs, collapsed-log ticking, blueprint
attribution. Slowest suite in the package but the one that matters."""

import json
import os
import shutil
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.orchestrator.service import OrchestratorService  # noqa: E402
from app.orchestrator.flags import OrchestratorFlags  # noqa: E402
from app.orchestrator.supervisor import _ngl_scene  # noqa: E402


def doc(nodes, edges, fmt="sorcery-runbook"):
    return {"format": fmt, "format_version": 2, "name": "t",
            "nodes": nodes, "edges": edges}


def data_node(nid, val=1):
    return {"id": nid, "kind": "tool", "ref": "sys:data:int",
            "params": {"value": val},
            "in": [], "out": [{"id": "value", "dtype": "int"}],
            "ui": {"x": 0, "y": 0}}


@pytest.fixture()
def svc(store, tmp_path):
    s = OrchestratorService(
        store, tmp_path,
        flags=OrchestratorFlags(max_parallel_nodes=2, log_flush_ms=0))
    yield s
    s.shutdown()


def wait_terminal(svc, run_id, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        agg = svc.status(run_id)
        if agg["state"] in ("completed", "failed", "cancelled"):
            agg["status"] = agg["state"]
            agg["nodes"] = {n["node_id"]: n for n in agg["nodes"]}
            return agg
        time.sleep(0.05)
    raise TimeoutError(f"run {run_id} never terminated: {svc.status(run_id)}")


# ── real execution ────────────────────────────────────────────────────────

def test_python_chain_passes_artifacts(svc):
    """data:int → py double → py add — values move via artifacts, not a
    shared namespace (the Bio global-variables bug, killed by design)."""
    d = doc([
        data_node("a", 21),
        {"id": "b", "kind": "script", "ref": "sys:script:python",
         "params": {"code": '@node\ndef f(v):\n    return {"w": v * 2}\n'},
         "in": [], "out": [], "ui": {}},
        {"id": "c", "kind": "script", "ref": "sys:script:python",
         "params": {"code": '@node\ndef g(w):\n    return w + 1\n'},
         "in": [], "out": [], "ui": {}},
    ], [
        {"id": "e1", "from": "a.value", "to": "b.v"},
        {"id": "e2", "from": "b.w", "to": "c.w"},
    ])
    run = svc.cast_doc(d, "chain.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    assert agg["nodes"]["b"]["status"] == "completed"
    assert agg["nodes"]["c"]["status"] == "completed"


def test_data_list_string_value_is_coerced(svc):
    """sys:data:list whose `value` param is JSON *text* (the canvas
    field stored the raw string, or a pin carried text) still emits a
    real list — coercion happens at commit, not at the first consumer
    ('loop: items must be a list, got str' came from this)."""
    d = doc([
        {"id": "l", "kind": "tool", "ref": "sys:data:list",
         "params": {"value": '["a", "b", "c"]'},
         "in": [], "out": [{"id": "value", "dtype": "list"}],
         "ui": {"x": 0, "y": 0}},
        {"id": "n", "kind": "script", "ref": "sys:script:python",
         "params": {"code": '@node\ndef f(x):\n'
                            '    assert isinstance(x, list)\n'
                            '    return {"n": len(x)}\n'},
         "in": [], "out": [], "ui": {}}],
        [{"id": "e1", "from": "l.value", "to": "n.x"}])
    run = svc.cast_doc(d, "liststr.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    assert agg["nodes"]["n"]["status"] == "completed"


def test_data_list_garbage_string_fails_loud(svc):
    """A string that ISN'T the declared dtype fails the data node with
    the fix named in the error — never a downstream type surprise."""
    d = doc([
        {"id": "l", "kind": "tool", "ref": "sys:data:list",
         "params": {"value": "CCC"},      # bare text, not a JSON array
         "in": [], "out": [{"id": "value", "dtype": "list"}],
         "ui": {"x": 0, "y": 0}}], [])
    run = svc.cast_doc(d, "badlist.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "failed"
    err = json.dumps(agg["nodes"]["l"].get("error") or "")
    assert "must be list" in err


def test_data_string_dtype_is_not_coerced(svc):
    """dtype=string keeps text verbatim — '["a"]' under a String node
    is a string that happens to look like JSON, not a list."""
    d = doc([
        {"id": "s", "kind": "tool", "ref": "sys:data:string",
         "params": {"value": '["a", "b"]'},
         "in": [], "out": [{"id": "value", "dtype": "string"}],
         "ui": {"x": 0, "y": 0}},
        {"id": "n", "kind": "script", "ref": "sys:script:python",
         "params": {"code": '@node\ndef f(x):\n'
                            '    assert x == \'["a", "b"]\'\n'
                            '    return {"n": 1}\n'},
         "in": [], "out": [], "ui": {}}],
        [{"id": "e1", "from": "s.value", "to": "n.x"}])
    run = svc.cast_doc(d, "strdtype.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg


def test_pack_node_imports_vendored_app(svc):
    """Extension-hub packs generated against the Sorcery-Studio
    backend import `app.routes.ai_chat_agent.*` — a bare subprocess has
    no backend package, so node_lib must drop the vendored copy into the
    node workdir (sys.path[0]) or the import dies before user code runs.
    'nope'/'x' hits the dispatcher's unknown-database path — no network."""
    d = doc([{
        "id": "n", "kind": "script", "ref": "sys:script:python",
        "params": {
            "function_name": "bio_check",
            "code":
                "def bio_check():\n"
                "    from app.routes.ai_chat_agent.bio_fetchers import (\n"
                "        execute_database_operation)\n"
                "    r = execute_database_operation('nope', 'x')\n"
                "    return {'out': r.get('code')}\n",
        },
        "in": [], "out": [{"id": "out", "dtype": "string"}], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "bio.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    assert agg["nodes"]["n"]["status"] == "completed"


def test_pack_call_trailer_stripped(svc):
    """Extension-hub pack source embeds Bio's module-level trailer
    (`_res = fn(**_kw)` + globals().update) — it runs BEFORE the epilogue
    injects input kwargs, so wired inputs never arrive and the node dies
    on its own defaults ("repo_id is required"), or would double-run if
    it survived. Codegen strips the trailer; the epilogue owns the call."""
    d = doc([
        {"id": "src", "kind": "tool", "ref": "sys:data:string",
         "params": {"value": "facebook/esm2_t6_8M_UR50D"},
         "in": [], "out": [{"id": "value", "dtype": "string"}], "ui": {}},
        {"id": "n", "kind": "script", "ref": "sys:script:python",
         "params": {
            "function_name": "hf_dl",
            "code":
                "def hf_dl(repo_id=''):\n"
                "    if not repo_id:\n"
                "        raise ValueError('repo_id is required')\n"
                "    return {'success': True, 'result': {'got': repo_id},"
                "            'error': ''}\n"
                "\n"
                "_kw = {k: globals()[k] for k in ('repo_id',) "
                "if k in globals()}\n"
                "_res = hf_dl(**_kw)\n"
                "globals().update(_res if isinstance(_res, dict) "
                "else {'result': _res})\n",
         },
         "in": [{"id": "repo_id", "name": "repo_id", "dtype": "string"}],
         "out": [{"id": "result", "dtype": "any"}], "ui": {}},
    ], [
        {"id": "e1", "from": "src.value", "to": "n.repo_id"},
    ])
    run = svc.cast_doc(d, "pack.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    assert agg["nodes"]["n"]["status"] == "completed"
    outs = svc.node_outputs(run["id"], "n")["outputs"]
    assert {o["port"]: o["value"] for o in outs}["result"] == {
        "got": "facebook/esm2_t6_8M_UR50D"}


def test_bash_injection_nested_default(svc):
    """Header `VAR="${VAR:-x}"` rewrites to
    `VAR="${SORCERY_IN_VAR:-${VAR:-x}}"`. If the inner `$` is escaped,
    bash's brace scan swallows the inner `}` and injected values gain a
    literal trailing brace (`docking-biostudio}`) — the conda-env
    activation bug. Wired and unwired cases must both resolve cleanly."""
    d = doc([
        {"id": "src", "kind": "tool", "ref": "sys:data:string",
         "params": {"value": "docking-biostudio"},
         "in": [], "out": [{"id": "value", "dtype": "string"}], "ui": {}},
        {"id": "n", "kind": "script", "ref": "sys:script:bash",
         "params": {"code":
            'CONDA_ENV="${CONDA_ENV:-fallback-env}"\n'
            'UNWIRED="${UNWIRED:-self-default}"\n'
            'echo "__BASH_OUTPUT__ env=$CONDA_ENV"\n'
            'echo "__BASH_OUTPUT__ unwired=$UNWIRED"\n'},
         "in": [{"id": "CONDA_ENV", "dtype": "string"}],
         "out": [{"id": "env", "dtype": "string"},
                 {"id": "unwired", "dtype": "string"}], "ui": {}},
    ], [
        {"id": "e1", "from": "src.value", "to": "n.CONDA_ENV"},
    ])
    run = svc.cast_doc(d, "nested.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    outs = {o["port"]: o["value"]
            for o in svc.node_outputs(run["id"], "n")["outputs"]}
    assert outs["env"] == "docking-biostudio"
    assert outs["unwired"] == "self-default"


def test_matplotlib_figure_output_is_png_artifact(svc):
    """A Figure output commits as a small PNG tagged image/png (not a
    pickle of every plotted array) so the node card can render it."""
    pytest.importorskip("matplotlib")
    d = doc([
        {"id": "n", "kind": "script", "ref": "sys:script:python",
         "params": {"code":
            "@node\ndef plot():\n"
            "    import matplotlib\n    matplotlib.use('Agg')\n"
            "    import matplotlib.pyplot as plt\n"
            "    fig, ax = plt.subplots()\n    ax.plot([1, 2, 3])\n"
            "    return fig\n"},
         "in": [], "out": [{"id": "fig", "dtype": "any"}], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "fig.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    out = svc.node_outputs(run["id"], "n")["outputs"][0]
    assert out["mime"] == "image/png"
    assert out["bytes"] < 1_000_000


def test_dataframe_output_has_table_preview_and_stays_a_dataframe(svc):
    """A DataFrame output rides a head preview (card renders a table) while
    the artifact stays a pickle so downstream nodes still get the object."""
    pytest.importorskip("pandas")
    d = doc([
        {"id": "a", "kind": "script", "ref": "sys:script:python",
         "params": {"code":
            "@node\ndef mk():\n"
            "    import pandas as pd\n"
            "    return {'df': pd.DataFrame({'x': range(100), 'y': list('ab') * 50}), 'n': 100}\n"},
         "in": [], "out": [{"id": "df", "dtype": "DataFrame"}, {"id": "n", "dtype": "int"}], "ui": {}},
        {"id": "b", "kind": "script", "ref": "sys:script:python",
         "params": {"code":
            "@node\ndef use(df):\n"
            "    return {'kind': type(df).__name__, 'rows': len(df)}\n"},
         "in": [{"id": "df", "dtype": "DataFrame"}],
         "out": [{"id": "kind", "dtype": "string"}, {"id": "rows", "dtype": "int"}], "ui": {}},
    ], [{"id": "e1", "from": "a.df", "to": "b.df"}])
    run = svc.cast_doc(d, "df.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    out = {o["port"]: o for o in svc.node_outputs(run["id"], "a")["outputs"]}["df"]
    assert out["preview"]["shape"] == [100, 2]
    assert out["preview"]["cols"] == ["x", "y"]
    assert len(out["preview"]["rows"]) == 50
    down = {o["port"]: o["value"] for o in svc.node_outputs(run["id"], "b")["outputs"]}
    assert down == {"kind": "DataFrame", "rows": 100}


def test_node_lib_materializes_only_on_app_import(tmp_path):
    """The vendored tree is dropped only when node code actually imports
    `app` — an unconditional copy would shadow nothing but still cost a
    copytree per node and litter workdirs."""
    from app.orchestrator import node_lib

    wd = tmp_path / "imports_app"
    wd.mkdir()
    node_lib.materialize(
        wd, "from app.routes.ai_chat_agent.bio_fetchers import x\n")
    assert (wd / "app/routes/ai_chat_agent/bio_fetchers.py").is_file()

    wd2 = tmp_path / "plain"
    wd2.mkdir()
    node_lib.materialize(wd2, "import json\n\ndef f():\n    return 1\n")
    assert not (wd2 / "app").exists()


def test_run_events_carry_owner(store, tmp_path, bus):
    """A per-user service must tag every event it emits — run lifecycle,
    per-node status AND the run.event stream that carries log text.
    Anything published untagged broadcasts to every /ws client."""
    svc = OrchestratorService(
        store, tmp_path, bus=bus, owner="u1",
        flags=OrchestratorFlags(max_parallel_nodes=2, log_flush_ms=0))
    try:
        run = svc.cast_doc(doc([data_node("a", 1)], []), "o.runbook")
        agg = wait_terminal(svc, run["id"])
        assert agg["status"] == "completed"
        assert len(bus.events) > 0
        assert set(bus.owners) == {"u1"}, (
            [t for t, o in zip(
                [t for _, t, _ in bus.events], bus.owners) if o != "u1"])
    finally:
        svc.shutdown()


def test_node_env_is_scrubbed(svc, monkeypatch):
    """Runbook code must not see the backend's deployment env — secrets,
    SORCERY_* config, credentialed proxy URLs. Only the runtime
    allowlist (PATH & friends) plus the SORCERY_* run bindings."""
    monkeypatch.setenv("SORCERY_TEST_DEPLOY_SECRET", "hunter2")
    monkeypatch.setenv("http_proxy", "http://u:p@proxy.local:3128")
    d = doc([{
        "id": "s", "kind": "script", "ref": "sys:script:bash",
        "params": {"code":
            'echo "SECRET=${SORCERY_TEST_DEPLOY_SECRET:-unset}"\n'
            'echo "PROXY=${http_proxy:-unset}"\n'
            'echo "__BASH_OUTPUT__ SECRET=${SORCERY_TEST_DEPLOY_SECRET:-unset}"\n'
            'echo "__BASH_OUTPUT__ PATH_IS=${PATH:+set}"\n'
            'echo "__BASH_OUTPUT__ RUN=${SORCERY_RUN_ID:+set}"\n'},
        "in": [], "out": [
            {"id": "SECRET", "dtype": "string"},
            {"id": "PATH_IS", "dtype": "string"},
            {"id": "RUN", "dtype": "string"},
        ], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "env.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    logs = svc.node_logs(run["id"], "s")
    text = "".join(logs["lines"])
    assert "hunter2" not in text          # never even echoed
    assert "u:p@" not in text             # proxy creds stripped
    assert "SECRET=unset" in text
    assert "PROXY=http://proxy.local:3128" in text
    outs = svc.node_outputs(run["id"], "s")["outputs"]
    by_port = {o["port"]: o for o in outs}
    assert by_port["SECRET"]["value"] == "unset"
    assert by_port["PATH_IS"]["value"] == "set"
    assert by_port["RUN"]["value"] == "set"   # SORCERY_RUN_ID still bound


def test_node_gets_runbook_context_env(svc, tmp_path):
    """SORCERY_RUNBOOK*/SORCERY_WS_ROOT reach the node so deliverables
    can anchor on absolute project paths instead of __work__ cwd."""
    rb = tmp_path / "proj" / "runbook" / "x.runbook"
    rb.parent.mkdir(parents=True)
    rb.write_text("{}")
    d = doc([{
        "id": "s", "kind": "script", "ref": "sys:script:bash",
        "params": {"code":
            'echo "__BASH_OUTPUT__ RB=$SORCERY_RUNBOOK"\n'
            'echo "__BASH_OUTPUT__ RBD=$SORCERY_RUNBOOK_DIR"\n'
            'echo "__BASH_OUTPUT__ WSR=$SORCERY_WS_ROOT"\n'
            'echo "__BASH_OUTPUT__ WD=$SORCERY_WORK_DIR"\n'},
        "in": [], "out": [
            {"id": "RB", "dtype": "string"}, {"id": "RBD", "dtype": "string"},
            {"id": "WSR", "dtype": "string"}, {"id": "WD", "dtype": "string"}],
        "ui": {}},
    ], [])
    (tmp_path / "rb.runbook").write_text(json.dumps(d))
    run = svc.cast_file(str(tmp_path / "rb.runbook"),
                        ws_root=str(tmp_path))
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    outs = {o["port"]: o.get("value")
            for o in svc.node_outputs(run["id"], "s")["outputs"]}
    assert outs["RB"] == str(tmp_path / "rb.runbook")
    assert outs["RBD"] == str(tmp_path)
    assert outs["WSR"] == str(tmp_path)
    assert "__work__" in outs["WD"]


def test_cast_node_trigger_kind_propagates(svc, tmp_path):
    """runbook_op passes trigger_kind='agent' — solo agent runs must
    not masquerade as manual clicks in run history."""
    d = doc([data_node("a", 1), {
        "id": "s", "kind": "script", "ref": "sys:script:bash",
        "params": {"code": 'echo "__BASH_OUTPUT__ DONE=yes"\n'},
        "in": [{"id": "x", "dtype": "int"}], "out": [], "ui": {}},
    ], [["a.value", "s.x"]])
    (tmp_path / "n.runbook").write_text(json.dumps(d))
    run = svc.cast_node(str(tmp_path / "n.runbook"), "s",
                        trigger_kind="agent", ws_root=str(tmp_path))
    assert run.get("trigger_kind") == "agent"
    assert run.get("trigger_detail") == "node:s"
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg


def test_unowned_service_stays_untagged(store, tmp_path, bus):
    """No owner → owner=None flows through (single-user/embedded mode
    keeps today's broadcast semantics)."""
    svc = OrchestratorService(
        store, tmp_path, bus=bus,
        flags=OrchestratorFlags(log_flush_ms=0))
    try:
        run = svc.cast_doc(doc([data_node("a", 1)], []), "u.runbook")
        agg = wait_terminal(svc, run["id"])
        assert agg["status"] == "completed"
        assert all(o is None for o in bus.owners)
    finally:
        svc.shutdown()


def test_bash_node_runs(svc):
    d = doc([{
        "id": "s", "kind": "script", "ref": "sys:script:bash",
        "params": {"code": 'GREETING="hi"\necho "$GREETING there"\n'
                           'echo "__BASH_OUTPUT__ DONE=yes"\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "b.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed"
    # stdout went to the artifact file
    logs = svc.node_logs(run["id"], "s")
    assert any("hi there" in l for l in logs["lines"])


@pytest.mark.skipif(not shutil.which("Rscript"), reason="no Rscript")
def test_r_node_runs(svc):
    d = doc([{
        "id": "r", "kind": "script", "ref": "sys:script:r",
        "params": {"code": 'X <- 6\ny <- X * 7\ncat(y)\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "r.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed"
    logs = svc.node_logs(run["id"], "r")
    assert any("42" in l for l in logs["lines"])


@pytest.mark.skipif(not shutil.which("Rscript"), reason="no Rscript")
def test_r_function_node_runs(svc):
    """function-style R (`fn <- function(...)` + function_name) — the
    epilogue makes the call like the python path: the wired arg is
    injected, defaults fill the rest, the returned named list binds
    outputs."""
    d = doc([
        data_node("a", 8),
        {"id": "r", "kind": "script", "ref": "sys:script:r",
         "params": {
             "code": ('hello <- function(n, who = "R") {\n'
                      '  for (i in 1:n) cat(paste("Hello", who, "\\n"))\n'
                      '  return(list(result = n))\n'
                      '}\n'),
             "function_name": "hello"},
         "in": [{"id": "n", "name": "n", "dtype": "int"}],
         "out": [{"id": "result", "name": "result", "dtype": "int"}],
         "ui": {}},
    ], [{"id": "e", "from": "a.value", "to": "r.n"}])
    run = svc.cast_doc(d, "rfn.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed"
    logs = svc.node_logs(run["id"], "r")
    assert sum("Hello R" in l for l in logs["lines"]) == 8


def test_r_uncalled_function_warns(svc):
    """`x <- function(...)` with no function_name runs top-level and the
    def is dead code — the compile warning is what tells the author to
    set the entry point (this is exactly the silent no-op the hub/agent
    used to ship)."""
    d = doc([{
        "id": "r", "kind": "script", "ref": "sys:script:r",
        "params": {"code": 'f <- function() {\n  cat("x")\n}\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    plan = svc.compile_doc(d)
    assert any(w["code"] == "never_called" for w in plan.warnings)


def test_failing_node_is_structured_error(svc):
    d = doc([{
        "id": "x", "kind": "script", "ref": "sys:script:python",
        "params": {"code": '@node\ndef f():\n    raise ValueError("kaboom")\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "f.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "failed"
    nr = svc.rt.node_run(run["id"], "x")
    assert nr["error"]["stage"] == "runtime"
    assert "kaboom" in (nr["error"]["stderr_tail"] + (nr["last_log"] or ""))


def test_downstream_skipped_on_failure(svc):
    d = doc([
        {"id": "bad", "kind": "script", "ref": "sys:script:python",
         "params": {"code": '@node\ndef f():\n    raise RuntimeError("x")\n'},
         "in": [], "out": [], "ui": {}},
        {"id": "after", "kind": "script", "ref": "sys:script:python",
         "params": {"code": '@node\ndef g(v):\n    return v\n'},
         "in": [], "out": [], "ui": {}},
    ], [{"id": "e", "from": "bad.result", "to": "after.v"}])
    run = svc.cast_doc(d, "sk.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "failed"
    assert agg["nodes"]["after"]["status"] == "skipped"


# ── retry / on_fail / when — the policy fields are live now ───────────────

def test_retry_recovers_second_attempt(svc, tmp_path):
    """retry: 1 → the flaky attempt's failure stays as history, the
    retry row carries the run to completed."""
    marker = tmp_path / "flaky_marker"
    d = doc([{
        "id": "flaky", "kind": "script", "ref": "sys:script:python",
        "retry": 1,
        "params": {"code":
                   'import os\n'
                   f'@node\ndef f():\n'
                   f'    if not os.path.exists({str(marker)!r}):\n'
                   f'        open({str(marker)!r}, "w").write("x")\n'
                   '        raise RuntimeError("first pass")\n'
                   '    return {"out": 7}\n'},
        "in": [], "out": [{"id": "out", "dtype": "int"}], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "retry.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    rows = [r for r in svc.rt.node_runs(run["id"]) if r["node_id"] == "flaky"]
    assert len(rows) == 2                     # failed attempt + retry
    assert sorted(r.get("attempt") or 1 for r in rows) == [1, 2]
    assert agg["nodes"]["flaky"]["status"] == "completed"


def test_retry_exhausts_then_fails(svc):
    d = doc([{
        "id": "always_bad", "kind": "script", "ref": "sys:script:python",
        "retry": 2,
        "params": {"code": '@node\ndef f():\n    raise RuntimeError("x")\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "rt2.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "failed"
    rows = [r for r in svc.rt.node_runs(run["id"])
            if r["node_id"] == "always_bad"]
    assert len(rows) == 3                     # attempt 1 + 2 retries


def test_on_fail_continue_runs_siblings(svc):
    """on_fail: continue — the run still reports failed, but the node's
    own policy (not the global default) lets independent nodes run."""
    d = doc([
        {"id": "bad", "kind": "script", "ref": "sys:script:python",
         "on_fail": "continue",
         "params": {"code": '@node\ndef f():\n    raise RuntimeError("x")\n'},
         "in": [], "out": [], "ui": {}},
        {"id": "sib", "kind": "script", "ref": "sys:script:python",
         "params": {"code": '@node\ndef g():\n    return {"o": 1}\n'},
         "in": [], "out": [{"id": "o", "dtype": "int"}], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "cont.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "failed"          # a node DID fail
    assert agg["nodes"]["bad"]["status"] == "failed"
    assert agg["nodes"]["sib"]["status"] == "completed"   # sibling ran


def test_on_fail_optional_run_completes(svc):
    """on_fail: optional — a best-effort node; its failure doesn't make
    the run failed."""
    d = doc([
        {"id": "opt", "kind": "script", "ref": "sys:script:python",
         "on_fail": "optional",
         "params": {"code": '@node\ndef f():\n    raise RuntimeError("x")\n'},
         "in": [], "out": [], "ui": {}},
        {"id": "sib", "kind": "script", "ref": "sys:script:python",
         "params": {"code": '@node\ndef g():\n    return {"o": 1}\n'},
         "in": [], "out": [{"id": "o", "dtype": "int"}], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "opt.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    assert agg["nodes"]["opt"]["status"] == "failed"
    assert agg["nodes"]["sib"]["status"] == "completed"


def test_when_on_failure_fires(svc):
    """when: on_failure — a cleanup node that runs only when a dep
    failed. 'skipped' deps count as bad (upstream produced nothing)."""
    d = doc([
        {"id": "bad", "kind": "script", "ref": "sys:script:python",
         "on_fail": "continue",
         "params": {"code": '@node\ndef f():\n    raise RuntimeError("x")\n'},
         "in": [], "out": [{"id": "out", "dtype": "any"}], "ui": {}},
        {"id": "cleanup", "kind": "script", "ref": "sys:script:python",
         "when": "on_failure",
         "params": {"code":
                    '@node\ndef g(v=None):\n    print("cleanup ran", v)\n'
                    '    return {"o": 0}\n'},
         "in": [{"id": "v", "dtype": "any"}], "out": [], "ui": {}},
    ], [{"id": "e", "from": "bad.out", "to": "cleanup.v"}])
    run = svc.cast_doc(d, "wf.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["nodes"]["cleanup"]["status"] == "completed", agg
    logs = svc.node_logs(run["id"], "cleanup")
    assert any("cleanup ran" in l for l in logs["lines"])


def test_when_never_skips(svc):
    d = doc([{
        "id": "nope", "kind": "script", "ref": "sys:script:python",
        "when": "never",
        "params": {"code":
                   '@node\ndef f():\n    print("should not print")\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "never.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed"
    assert agg["nodes"]["nope"]["status"] == "skipped"
    logs = svc.node_logs(run["id"], "nope")
    assert not any("should not print" in l for l in logs["lines"])


def test_bad_when_is_compile_error(svc):
    from app.orchestrator.models import OrchestratorError
    d = doc([{
        "id": "n", "kind": "script", "ref": "sys:script:python",
        "when": "whenever", "params": {"code": "x = 1"},
        "in": [], "out": [], "ui": {}},
    ], [])
    with pytest.raises(OrchestratorError):
        svc.cast_doc(d, "bw.runbook")


def test_dot_in_node_id_is_compile_error(svc):
    """ids parse as 'node.port' — a dot silently mis-wires edges."""
    from app.orchestrator.models import OrchestratorError
    d = doc([{
        "id": "a.b", "kind": "tool", "ref": "sys:data:int",
         "params": {"value": 1},
         "in": [], "out": [{"id": "value", "dtype": "int"}], "ui": {}},
    ], [])
    with pytest.raises(OrchestratorError):
        svc.cast_doc(d, "dot.runbook")


# ── artifact security / pickle round-trip ─────────────────────────────────

def test_pickle_artifact_roundtrips(svc):
    """A non-JSON-serializable output pickles to a file artifact — the
    downstream node's artifact_read() must unpickle it (the meta format
    fix), not hand it a path string."""
    d = doc([
        {"id": "a", "kind": "script", "ref": "sys:script:python",
         "params": {"code":
                    '@node\ndef f():\n    return {"s": {1, 2, 3}}\n'},
         "in": [], "out": [], "ui": {}},
        {"id": "b", "kind": "script", "ref": "sys:script:python",
         "params": {"code":
                    '@node\ndef g(s):\n'
                    '    print("got", type(s).__name__, sorted(s))\n'
                    '    assert isinstance(s, set), s\n'
                    '    return {"o": len(s)}\n'},
         "in": [], "out": [], "ui": {}},
    ], [
        {"id": "e", "from": "a.s", "to": "b.s"},
    ])
    run = svc.cast_doc(d, "pkl.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    logs = svc.node_logs(run["id"], "b")
    assert any("got set" in l for l in logs["lines"])


def test_outputs_json_outside_stage_rejected(svc, tmp_path):
    """A node claiming {"kind":"artifact","path":"/abs/outside"} must
    NOT move that file — commit only accepts paths inside the node's
    own stage dir."""
    victim = tmp_path / "victim.txt"
    victim.write_text("precious")
    d = doc([{
        "id": "n", "kind": "tool", "ref": "sys:data:int",
        "params": {"value": 1}, "in": [],
        "out": [{"id": "value", "dtype": "int"}], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "evil.runbook")
    wait_terminal(svc, run["id"])
    node = svc.compile_doc(d, "evil.runbook").node("n")
    stage = svc.artifacts.root / run["id"] / "__stage__" / "n"
    stage.mkdir(parents=True)
    # inside stage → commits; outside → rejected, source untouched
    inside = stage / "real.txt"
    inside.write_text("mine")
    svc.orch._commit_output(run["id"], node, "value",
                            {"kind": "artifact", "path": str(inside)}, stage)
    svc.orch._commit_output(run["id"], node, "value",
                            {"kind": "artifact", "path": str(victim)}, stage)
    assert victim.exists() and victim.read_text() == "precious"
    assert not inside.exists()            # moved into the store
    # exactly one row — for "mine"; the victim path was never committed
    import hashlib
    want = hashlib.sha256(b"mine").hexdigest()
    arts = svc.artifacts.for_node(run["id"], "n")
    got = [a for a in arts if a["checksum"] == want]
    assert len(got) == 1 and Path(got[0]["path"]).read_text() == "mine"


def test_node_logs_reject_traversal(svc):
    from app.orchestrator.models import OrchestratorError
    d = doc([{
        "id": "n", "kind": "script", "ref": "sys:script:bash",
        "params": {"code": "echo hi\n"}, "in": [], "out": [], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "lt.runbook")
    wait_terminal(svc, run["id"])
    for bad_run in ("..", "../x", "a/b", "", "a b"):
        with pytest.raises(OrchestratorError):
            svc.node_logs(bad_run, "n")
    for bad_node in ("..", "../etc", "a//b", ".", "a\\b", "\x00"):
        with pytest.raises(OrchestratorError):
            svc.node_logs(run["id"], bad_node)


def test_stop_kills_whole_process_group(svc):
    """Stop must reach grandchildren — a bash node spawning background
    children can't leave them running after the group kill."""
    d = doc([{
        "id": "parent", "kind": "script", "ref": "sys:script:bash",
        "params": {"code":
                   'sleep 30 &\n'
                   'CHILD=$!\n'
                   'echo "child=$CHILD"\n'
                   'sleep 30\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "pg.runbook")
    for _ in range(100):
        nr = svc.rt.node_run(run["id"], "parent")
        if nr and nr["status"] == "running":
            break
        time.sleep(0.05)
    svc.stop(run["id"])
    agg = wait_terminal(svc, run["id"], timeout=15)
    assert agg["status"] == "cancelled"
    pid = svc.rt.node_run(run["id"], "parent")["pid"]
    assert pid
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)                  # still alive?
        except (ProcessLookupError, PermissionError):
            break
        time.sleep(0.1)
    else:
        raise AssertionError(f"pid {pid} survived stop()")


# ── cancel ────────────────────────────────────────────────────────────────

def test_stop_mid_run(svc):
    d = doc([{
        "id": "slow", "kind": "script", "ref": "sys:script:bash",
        "params": {"code": "sleep 30\necho done\n"},
        "in": [], "out": [], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "slow.runbook")
    # wait until actually running, then stop
    for _ in range(100):
        if svc.rt.node_run(run["id"], "slow")["status"] == "running":
            break
        time.sleep(0.05)
    res = svc.stop(run["id"])
    assert res["id"] == run["id"]          # stop returns the run row
    agg = wait_terminal(svc, run["id"], timeout=15)
    assert agg["status"] == "cancelled"
    assert agg["nodes"]["slow"]["status"] == "cancelled"


# ── parallel multi-file runs ──────────────────────────────────────────────

def test_two_files_run_in_parallel(svc):
    mk = lambda tag: doc([{
        "id": "n", "kind": "script", "ref": "sys:script:bash",
        "params": {"code": f"sleep 0.3\necho {tag}\n"},
        "in": [], "out": [], "ui": {}}], [])
    r1 = svc.cast_doc(mk("one"), "f1.runbook")
    r2 = svc.cast_doc(mk("two"), "f2.runbook")
    assert r1["id"] != r2["id"]
    a1 = wait_terminal(svc, r1["id"])
    a2 = wait_terminal(svc, r2["id"])
    assert a1["status"] == "completed" and a2["status"] == "completed"
    # artifact namespaces isolated (run-scoped dirs, disjoint ids)
    assert svc.artifacts.path(r1["id"], "n", "x") != \
        svc.artifacts.path(r2["id"], "n", "x")
    # runs-for-file lookup
    assert {r["id"] for r in svc.runs_for("f1.runbook")} == {r1["id"]}


# ── cast_node (the per-node ▶ button) ─────────────────────────────────────

def test_cast_node_reuses_prior_artifacts(svc):
    d = doc([
        data_node("a", 99),
        {"id": "b", "kind": "script", "ref": "sys:script:python",
         "params": {"code": '@node\ndef f(v):\n    print("got", v)\n'
                           '    return {"w": v}\n'},
         "in": [], "out": [], "ui": {}},
    ], [{"id": "e", "from": "a.value", "to": "b.v"}])
    # run the full file first so b's input has a committed artifact
    first = svc.cast_doc(d, "cn.runbook")
    wait_terminal(svc, first["id"])
    # single-node plan — b's upstream edge resolves to a's artifact
    plan = svc.compile_doc(d, "cn.runbook")
    solo = svc.orch.cast_node(plan, "b", "cn.runbook")
    agg = wait_terminal(svc, solo["id"])
    assert agg["status"] == "completed", agg
    logs = svc.node_logs(solo["id"], "b")
    assert any("got 99" in l for l in logs["lines"])


# ── collapsed logging → ticks only ────────────────────────────────────────

def test_collapsed_node_gets_ticks_not_chunks(svc):
    d = doc([{
        "id": "chatty", "kind": "script", "ref": "sys:script:bash",
        "params": {"code": 'for i in $(seq 1 50); do echo line$i; done\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "c.runbook")
    svc.set_node_log_live(run["id"], "chatty", False)
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed"
    evs = list(svc.events(run["id"]))
    kinds = [e["kind"] for e in evs]
    assert "log" not in kinds
    assert "log_tick" in kinds
    # lazy tail still has all 50 lines
    logs = svc.node_logs(run["id"], "chatty")
    total = sum(len(pg["lines"]) for pg in [logs])
    off, total = logs["next_offset"], len(logs["lines"])
    while not logs["eof"]:
        logs = svc.node_logs(run["id"], "chatty", offset=off, limit=500)
        total += len(logs["lines"])
        off = logs["next_offset"]
    assert total == 50


# ── progress / display events ─────────────────────────────────────────────

def test_progress_events_flow(svc):
    d = doc([{
        "id": "n", "kind": "script", "ref": "sys:script:python",
        "params": {"code":
                   '@node\ndef f():\n    progress(50)\n    return 1\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "p.runbook")
    wait_terminal(svc, run["id"])
    prog = [e for e in svc.events(run["id"]) if e["kind"] == "progress"]
    assert prog and prog[0]["payload"]["pct"] == 50


def test_display_mime_bundle_flows(svc):
    """display() emits a MIME-bundle event the output panel renders."""
    d = doc([{
        "id": "n", "kind": "script", "ref": "sys:script:python",
        "params": {"code":
                   '@node\ndef f():\n    display({"k": 1})\n    return 1\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "d.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed"
    disp = [e for e in svc.events(run["id"]) if e["kind"] == "display"]
    assert disp and "application/json" in disp[0]["payload"]["bundle"]


def test_node_timeout_kills(svc):
    """Node timeout → SIGTERM grace → SIGKILL; stage=timeout."""
    from dataclasses import replace
    plan = svc.compile_doc(doc([{
        "id": "slow", "kind": "script", "ref": "sys:script:bash",
        "params": {"code": "sleep 30\n"},
        "in": [], "out": [], "ui": {}}], []), "to.runbook")
    n = plan.nodes[0]
    plan2 = replace(plan, nodes=(replace(
        n, policy={**n.policy, "timeout_s": 0.5}),))
    run = svc.orch.cast(plan2, "to.runbook")
    agg = wait_terminal(svc, run["id"], timeout=20)
    assert agg["status"] == "failed"
    nr = svc.rt.node_run(run["id"], "slow")
    assert nr["error"]["stage"] == "timeout"


def test_plan_immutable(svc):
    plan = svc.compile_doc(doc([data_node("a")], []), "p.runbook")
    import pytest
    with pytest.raises(Exception):
        plan.nodes[0].params["value"] = 999   # frozen + mappingproxy?


# ── registry write_file tool ──────────────────────────────────────────────

def test_file_source_node(svc, tmp_path):
    """sys:file:* — file source: path param → artifact copy on the
    'file' out-port."""
    src = tmp_path / "input.csv"
    src.write_text("a,b\n1,2\n")
    d = doc([{
        "id": "w", "kind": "tool", "ref": "sys:file:input",
        "params": {"path": str(src)},
        "in": [], "out": [{"id": "file", "dtype": "file"}], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "w.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed"
    arts = svc.artifacts.for_node(run["id"], "w")
    assert arts and arts[0]["port_id"] == "file"
    assert Path(arts[0]["path"]).read_text() == "a,b\n1,2\n"


def test_file_builtins_confined_to_workspace(svc, tmp_path):
    """With a ws_root set (the router always sets it), file nodes may
    only touch paths inside the workspace — absolute escapes, `..`
    walks, and symlink laundering all fail the node."""
    ws = tmp_path / "ws"
    ws.mkdir()
    inside = ws / "in.csv"
    inside.write_text("a\n1\n")
    outside = tmp_path / "secret.txt"
    outside.write_text("nope")
    link = ws / "link.txt"
    link.symlink_to(outside)            # inside the root, points out

    def fnode(path):
        return doc([{
            "id": "w", "kind": "tool", "ref": "sys:file:input",
            "params": {"path": path},
            "in": [], "out": [{"id": "file", "dtype": "file"}], "ui": {}},
        ], [])

    # inside + absolute, and relative-under-root — both legal
    for p in (str(inside), "in.csv"):
        run = svc.cast_doc(fnode(p), "w.runbook", ws_root=str(ws))
        agg = wait_terminal(svc, run["id"])
        assert agg["status"] == "completed", p

    # everything that resolves outside the root fails the node
    for p in ("../secret.txt", str(outside), "link.txt"):
        run = svc.cast_doc(fnode(p), "w.runbook", ws_root=str(ws))
        agg = wait_terminal(svc, run["id"])
        assert agg["status"] == "failed", p


def test_structure_wired_file_path(svc, tmp_path):
    """sys:data:structure — a wired `file_path` socket overrides the
    typed field, resolving to the FILE node's workspace path (the
    artifact copy lives outside the confined files API)."""
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "mol.pdb").write_text("ATOM\n")
    d = doc([
        {"id": "f", "kind": "tool", "ref": "sys:file:pdb",
         "params": {"path": "mol.pdb"},
         "in": [], "out": [{"id": "file", "dtype": "file:pdb"}],
         "ui": {}},
        {"id": "s", "kind": "tool", "ref": "sys:data:structure",
         "params": {"value": {"file_path": "typed-ignored.pdb",
                              "pdb_id": "", "file_type": "auto"}},
         "in": [{"id": "file_path", "dtype": "file"}],
         "out": [{"id": "value", "dtype": "structure"}], "ui": {}},
        {"id": "v", "kind": "tool", "ref": "sys:view:ngl",
         "params": {},
         "in": [{"id": "structures", "dtype": "structure",
                 "required": True, "multi": True}],
         "out": [{"id": "scene", "dtype": "dict"}], "ui": {}},
    ], [
        {"id": "e1", "from": "f.file", "to": "s.file_path"},
        {"id": "e2", "from": "s.value", "to": "v.structures"},
    ])
    run = svc.cast_doc(d, "v.runbook", ws_root=str(ws))
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    # the structure's emitted value carries the WIRED path, and the
    # viewer's scene spec propagates it
    val = json.loads(Path(
        svc.artifacts.for_node(run["id"], "s")[0]["path"]).read_text())
    assert val["file_path"] == "mol.pdb"
    scene = json.loads(Path(
        svc.artifacts.for_node(run["id"], "v")[0]["path"]).read_text())
    assert scene["structures"][0]["file_path"] == "mol.pdb"


def test_structure_wired_string_file_path(svc, tmp_path):
    """A String data node wired into file_path feeds its text — the
    inline artifact body reads as the path."""
    d = doc([
        {"id": "p", "kind": "tool", "ref": "sys:data:string",
         "params": {"value": "structs/2abc.cif"},
         "in": [], "out": [{"id": "value", "dtype": "string"}],
         "ui": {}},
        {"id": "s", "kind": "tool", "ref": "sys:data:structure",
         "params": {"value": {"file_path": ""}},
         "in": [{"id": "file_path", "dtype": "file"}],
         "out": [{"id": "value", "dtype": "structure"}], "ui": {}},
    ], [{"id": "e1", "from": "p.value", "to": "s.file_path"}])
    run = svc.cast_doc(d, "v.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    val = json.loads(Path(
        svc.artifacts.for_node(run["id"], "s")[0]["path"]).read_text())
    assert val["file_path"] == "structs/2abc.cif"


def test_structure_unwired_keeps_typed_path(svc):
    """No edge → the typed file_path is what the node emits."""
    d = doc([
        {"id": "s", "kind": "tool", "ref": "sys:data:structure",
         "params": {"value": {"file_path": "typed.pdb"}},
         "in": [{"id": "file_path", "dtype": "file"}],
         "out": [{"id": "value", "dtype": "structure"}], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "v.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    val = json.loads(Path(
        svc.artifacts.for_node(run["id"], "s")[0]["path"]).read_text())
    assert val["file_path"] == "typed.pdb"


def test_viewer_config_sockets(svc, tmp_path):
    """Viewer nodes take no textboxes — the NGL title is a wired socket.
    A String node feeds it; unwired keeps the legacy param."""
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "t.mcool").write_text("x")
    (ws / "mol.pdb").write_text("ATOM\n")

    def track(nid, fp="t.mcool"):
        return {"id": nid, "kind": "tool", "ref": "sys:data:track",
                "params": {"value": {"file_path": fp, "file_type": "cooler"}},
                "in": [{"id": "file_path", "dtype": "file"}],
                "out": [{"id": "value", "dtype": "track"}], "ui": {}}

    # higlass takes tracks only — no config sockets
    d = doc([
        track("tr"),
        {"id": "v", "kind": "tool", "ref": "sys:view:higlass",
         "params": {},
         "in": [{"id": "tracks", "dtype": "track", "multi": True}],
         "out": [{"id": "viewconf", "dtype": "dict"}], "ui": {}},
    ], [{"id": "e1", "from": "tr.value", "to": "v.tracks"}])
    run = svc.cast_doc(d, "v.runbook", ws_root=str(ws))
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    spec = json.loads(Path(
        svc.artifacts.for_node(run["id"], "v")[0]["path"]).read_text())
    assert spec["viewconf"]["views"]
    # local file → tile-server registration: server sentinel + tilesetUid,
    # never a bare filepath hglib can't fetch
    tr = spec["viewconf"]["views"][0]["tracks"]["center"][0]
    assert tr["server"] == "sorcery-tileserver"
    assert tr["tilesetUid"].startswith("local_")
    assert "filepath" not in tr

    # a track pointing at a missing file fails the node loudly — a bare
    # filepath viewconf just hangs hglib's "loading" state forever
    d = doc([
        track("tr2", fp="missing.mcool"),
        {"id": "v", "kind": "tool", "ref": "sys:view:higlass",
         "params": {},
         "in": [{"id": "tracks", "dtype": "track", "multi": True}],
         "out": [{"id": "viewconf", "dtype": "dict"}], "ui": {}},
    ], [{"id": "e1", "from": "tr2.value", "to": "v.tracks"}])
    run = svc.cast_doc(d, "v.runbook", ws_root=str(ws))
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "failed"
    assert "missing.mcool" in str(
        agg["nodes"]["v"].get("error") or agg["nodes"]["v"])

    # ngl: a wired String feeds title; the legacy param still applies
    # when the socket is bare
    def ngl(nid, sid, params, edges):
        return doc([
            {"id": "s", "kind": "tool", "ref": "sys:data:structure",
             "params": {"value": {"file_path": "mol.pdb"}},
             "in": [], "out": [{"id": "value", "dtype": "structure"}],
             "ui": {}},
            {"id": sid, "kind": "tool", "ref": "sys:data:string",
             "params": {"value": "Wired Title"},
             "in": [], "out": [{"id": "value", "dtype": "string"}],
             "ui": {}},
            {"id": nid, "kind": "tool", "ref": "sys:view:ngl",
             "params": params,
             "in": [{"id": "structures", "dtype": "structure",
                     "multi": True},
                    {"id": "title", "dtype": "string"}],
             "out": [{"id": "scene", "dtype": "dict"}], "ui": {}},
        ], edges)

    d2 = ngl("v2", "w", {"title": "Legacy Title"}, [
        {"id": "e1", "from": "s.value", "to": "v2.structures"},
        {"id": "e2", "from": "w.value", "to": "v2.title"},
    ])
    run2 = svc.cast_doc(d2, "v2.runbook", ws_root=str(ws))
    agg2 = wait_terminal(svc, run2["id"])
    assert agg2["status"] == "completed", agg2
    spec2 = json.loads(Path(
        svc.artifacts.for_node(run2["id"], "v2")[0]["path"]).read_text())
    assert spec2["title"] == "Wired Title"      # socket beats param

    d3 = ngl("v3", "w2", {"title": "Legacy Title"}, [
        {"id": "e1", "from": "s.value", "to": "v3.structures"},
    ])
    run3 = svc.cast_doc(d3, "v3.runbook", ws_root=str(ws))
    agg3 = wait_terminal(svc, run3["id"])
    assert agg3["status"] == "completed", agg3
    spec3 = json.loads(Path(
        svc.artifacts.for_node(run3["id"], "v3")[0]["path"]).read_text())
    assert spec3["title"] == "Legacy Title"     # unwired → param


def test_solo_cast_bundles_transitive_sys_ancestors(svc, tmp_path):
    """file → structure.file_path → viewer, Run on the viewer alone:
    the file node feeds the STRUCTURE, not the viewer — bundling only
    direct sys:data feeders leaves file_path unbound and the viewer
    gets an empty spec. Transitive sys:* ancestors must ride along,
    ordered (f before s before v)."""
    ws = tmp_path / "ws"
    ws.mkdir()
    (ws / "mol.pdb").write_text("ATOM\n")
    d = doc([
        {"id": "f", "kind": "tool", "ref": "sys:file:pdb",
         "params": {"path": "mol.pdb"},
         "in": [], "out": [{"id": "file", "dtype": "file:pdb"}], "ui": {}},
        {"id": "s", "kind": "tool", "ref": "sys:data:structure",
         "params": {"value": {"file_path": "", "pdb_id": ""}},
         "in": [{"id": "file_path", "dtype": "file"}],
         "out": [{"id": "value", "dtype": "structure"}], "ui": {}},
        {"id": "v", "kind": "tool", "ref": "sys:view:ngl",
         "params": {},
         "in": [{"id": "structures", "dtype": "structure",
                 "multi": True}],
         "out": [{"id": "scene", "dtype": "dict"}], "ui": {}},
    ], [
        {"id": "e1", "from": "f.file", "to": "s.file_path"},
        {"id": "e2", "from": "s.value", "to": "v.structures"},
    ])
    run = svc.cast_node_doc(d, "v", "v.runbook", ws_root=str(ws))
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    assert agg["nodes"]["f"]["status"] == "completed"  # bundled + ran
    scene = json.loads(Path(
        svc.artifacts.for_node(run["id"], "v")[0]["path"]).read_text())
    assert scene["structures"][0]["file_path"] == "mol.pdb"


def test_solo_cast_does_not_bundle_script_ancestors(svc):
    """Only inline sys:* builtins ride along — a script upstream is a
    real subprocess; solo-casting the consumer must not re-execute it."""
    d = doc([
        {"id": "py", "kind": "script", "ref": "sys:script:python",
         "params": {"code": "print(1)"},
         "in": [], "out": [{"id": "out", "dtype": "string"}], "ui": {}},
        {"id": "w", "kind": "tool", "ref": "sys:io:write",
         "params": {"path": "o.txt"},
         "in": [{"id": "data", "dtype": "any"}], "out": [], "ui": {}},
    ], [{"id": "e1", "from": "py.out", "to": "w.data"}])
    run = svc.cast_node_doc(d, "w", "w.runbook")
    agg = wait_terminal(svc, run["id"])
    assert "py" not in agg["nodes"]          # not bundled, not re-run
    assert agg["nodes"]["w"]["status"] == "completed"


def test_ngl_scene_bare_pdb_id_in_file_path(svc, tmp_path):
    """A 4-char accession in file_path — typed there or wired through a
    String node — is a protein id, not a workspace path."""
    d = doc([
        {"id": "p", "kind": "tool", "ref": "sys:data:string",
         "params": {"value": "1crn"},
         "in": [], "out": [{"id": "value", "dtype": "string"}], "ui": {}},
        {"id": "s", "kind": "tool", "ref": "sys:data:structure",
         "params": {"value": {"file_path": "", "pdb_id": ""}},
         "in": [{"id": "file_path", "dtype": "file"}],
         "out": [{"id": "value", "dtype": "structure"}], "ui": {}},
        {"id": "v", "kind": "tool", "ref": "sys:view:ngl",
         "params": {},
         "in": [{"id": "structures", "dtype": "structure",
                 "multi": True}],
         "out": [{"id": "scene", "dtype": "dict"}], "ui": {}},
    ], [
        {"id": "e1", "from": "p.value", "to": "s.file_path"},
        {"id": "e2", "from": "s.value", "to": "v.structures"},
    ])
    run = svc.cast_node_doc(d, "v", "v.runbook", ws_root=str(tmp_path))
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    scene = json.loads(Path(
        svc.artifacts.for_node(run["id"], "v")[0]["path"]).read_text())
    ent = scene["structures"][0]
    assert ent["pdb_id"] == "1crn"
    assert ent["file_path"] == ""


def test_ngl_scene_view_state_fields():
    """The Structure card's view keys pass through normalized — comma
    lists split, string bools coerce, junk dropped — and `look` hoists
    off the entry onto the scene."""
    spec = _ngl_scene([
        {"pdb_id": "1crn", "look": "studio", "sites_on": "true",
         "site_types": "hydrogenBond, bogus, piStacking",
         "site_surface": "gold", "auto_preset": "false",
         "assembly": "BU1"},
        {"pdb_id": "8xyz", "look": "publication"},
    ], {})
    assert spec["look"] == "studio"  # first valid entry look wins
    a, b = spec["structures"]
    assert a["sites_on"] is True
    assert a["site_types"] == ["hydrogenBond", "piStacking"]
    assert a["site_surface"] == "gold"
    assert a["auto_preset"] is False
    assert a["assembly"] == "BU1"
    assert "look" not in a and "look" not in b  # hoisted, not kept

    # the viewer node's own look param beats entry look
    spec = _ngl_scene([{"pdb_id": "1crn", "look": "studio"}],
                      {"look": "publication"})
    assert spec["look"] == "publication"

    # bad values drop quietly — absent keys mean viewer defaults
    spec = _ngl_scene([{"pdb_id": "1crn", "look": "neon",
                        "site_surface": "chrome", "site_types": "bogus"}],
                      {})
    assert "look" not in spec
    ent = spec["structures"][0]
    assert "site_surface" not in ent
    assert "site_types" not in ent


def test_io_write_confined_to_workspace(svc, tmp_path):
    ws = tmp_path / "ws"
    ws.mkdir()

    def wnode(path):
        return doc([
            data_node("a", "payload"),
            {"id": "w", "kind": "tool", "ref": "sys:io:write",
             "params": {"path": path},
             "in": [{"id": "data", "dtype": "any"}], "out": [], "ui": {}},
        ], [{"id": "e1", "from": "a.value", "to": "w.data"}])

    run = svc.cast_doc(wnode("out.txt"), "w.runbook", ws_root=str(ws))
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed"
    assert (ws / "out.txt").exists()          # relative = under the root

    run = svc.cast_doc(wnode("../escape.txt"), "w.runbook", ws_root=str(ws))
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "failed"
    assert not (tmp_path / "escape.txt").exists()


def test_compile_gate_blocks_cast(svc):
    bad = doc([
        {"id": "x", "kind": "tool", "ref": "x", "params": {},
         "in": [{"id": "p", "dtype": "int", "required": True}],
         "out": [], "ui": {}}], [])
    from app.orchestrator.models import OrchestratorError
    with pytest.raises(OrchestratorError):
        svc.cast_doc(bad, "bad.runbook")


# ── doc-level env (canvas toolbar python-env select) ──────────────────────

def test_doc_env_selects_python_interpreter(svc, tmp_path):
    """env.python on the doc must become argv[0] — a fake 'interpreter'
    proves dispatch honored it (the real wrapper never runs)."""
    fake = tmp_path / "fakepython"
    fake.write_text('#!/bin/sh\necho "FAKEPY intercept"\n')
    fake.chmod(0o755)
    d = doc([{
        "id": "n", "kind": "script", "ref": "sys:script:python",
        "params": {"code": "@node\ndef f():\n    print('real python')\n"},
        "in": [], "out": [], "ui": {}},
    ], [])
    d["env"] = {"python_env": "test:fake", "python": str(fake)}
    run = svc.cast_doc(d, "env.runbook")
    wait_terminal(svc, run["id"])
    logs = svc.node_logs(run["id"], "n")
    assert any("FAKEPY intercept" in l for l in logs["lines"])
    assert not any("real python" in l for l in logs["lines"])


def test_doc_env_python_leaves_bash_alone(svc):
    """doc env.python must not hijack a bash node's interpreter."""
    d = doc([{
        "id": "s", "kind": "script", "ref": "sys:script:bash",
        "params": {"code": 'echo "bash ran"\n'},
        "in": [], "out": [], "ui": {}},
    ], [])
    d["env"] = {"python": "/nonexistent/python"}
    run = svc.cast_doc(d, "bash_env.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    logs = svc.node_logs(run["id"], "s")
    assert any("bash ran" in l for l in logs["lines"])


def test_main_guard_does_not_double_run(svc):
    """A pasted script carrying `if __name__ == "__main__":` ran TWICE —
    the guard fires at import (argparse defaults → n=5), then the
    epilogue calls the entry fn with the wired input (n=3), so the
    console showed 1-5 then 1-3. Entry-fn mode suppresses the guard."""
    code = (
        "import argparse\n"
        "def hello(delay=1.0, n=5):\n"
        "    for i in range(n):\n"
        '        print(f"{i + 1}: hello")\n'
        'if __name__ == "__main__":\n'
        "    p = argparse.ArgumentParser()\n"
        '    p.add_argument("--delay", type=float, default=1.0)\n'
        '    p.add_argument("--n", type=int, default=5)\n'
        "    a = p.parse_args()\n"
        "    hello(a.delay, a.n)\n"
    )
    d = doc([
        data_node("n", 3),
        {"id": "m", "kind": "script", "ref": "sys:script:python",
         "params": {"code": code, "function_name": "hello"},
         "in": [{"id": "delay", "dtype": "float"},
                {"id": "n", "dtype": "int"}],
         "out": [], "ui": {}}],
        [{"id": "e1", "from": "n.value", "to": "m.n"}])
    run = svc.cast_doc(d, "guard.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    lines = svc.node_logs(run["id"], "m")["lines"]
    hellos = [l for l in lines if l.endswith(": hello")]
    assert hellos == ["1: hello", "2: hello", "3: hello"], hellos


def test_failed_run_carries_headline(svc):
    """runs.error was a dead column — nothing ever passed it to
    transition_run, so a red run couldn't say WHY outside per-node
    logs. The terminal transition now lifts the first failed node's
    headline onto the run row — the canvas problems popover and API
    readers can show the cause without digging."""
    d = doc([
        {"id": "bad", "kind": "script", "ref": "sys:script:python",
         "params": {"code": '@node\ndef f():\n'
                            '    raise RuntimeError("boom")\n'},
         "in": [], "out": [], "ui": {}},
    ], [])
    run = svc.cast_doc(d, "fail-err.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "failed"
    row = svc.rt.get_run(run["id"])
    err = row.get("error")
    if isinstance(err, str):
        err = json.loads(err)
    assert err and err["node_id"] == "bad"
    assert err["headline"]                  # '…exited N' (subprocess)
    # the exception text rides the NodeError's stderr_tail — the
    # run-level headline + node_id is what identifies the failure
    nr = [r for r in svc.rt.node_runs(run["id"])
          if r["node_id"] == "bad"][0]
    assert "boom" in str(nr.get("error") or {})


# ── NGL viewer auto-annotations (ProLIF inline in the viewer) ─────────────

def _struct_node(nid, **params):
    value = {"file_path": params.pop("file_path", "/w/prot.pdb")}
    value.update(params)
    return {"id": nid, "kind": "tool", "ref": "sys:data:structure",
            "params": {"value": value},
            "in": [], "out": [{"id": "value", "dtype": "structure"}],
            "ui": {}}


def _ngl_node(nid="v", **kw):
    return {"id": nid, "kind": "tool", "ref": "sys:view:ngl",
            "params": kw.pop("params", {}), "env": kw.pop("env", {}),
            "in": [{"id": "structures", "dtype": "structure",
                    "multi": True}],
            "out": [{"id": "scene", "dtype": "dict"}], "ui": {}}


def _scene(svc, run_id, nid="v"):
    return json.loads(Path(
        svc.artifacts.for_node(run_id, nid)[0]["path"]).read_text())


def test_ngl_auto_annotations_stubbed(svc, tmp_path, monkeypatch):
    """protein + ligand Structure nodes → the viewer runs the
    fingerprint itself. prolif_runtime.py is stubbed (writes a canned
    payload) — this test proves the supervisor's detect → subprocess →
    spec merge plumbing; the real compute is covered separately."""
    stub = tmp_path / "prolif_runtime.py"
    stub.write_text(
        "import json, sys\n"
        "json.dump({'version': 1, 'rows': [{'residue': 'LYS271A',"
        " 'sele': '271:A', 'type': 'HBDonor'}],"
        " 'network': {'badges': []}}, open(sys.argv[5], 'w'))\n")
    monkeypatch.setattr(
        "app.orchestrator.node_lib.prolif_runtime_src", lambda: stub)
    d = doc([
        _struct_node("p", file_path="/w/prot.pdb"),
        _struct_node("l", file_path="/w/lig.sdf", file_type="sdf"),
        _ngl_node(),
    ], [
        {"id": "e1", "from": "p.value", "to": "v.structures"},
        {"id": "e2", "from": "l.value", "to": "v.structures"},
    ])
    run = svc.cast_doc(d, "auto-ann.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    scene = _scene(svc, run["id"])
    assert scene["annotations"]["rows"][0]["residue"] == "LYS271A"
    assert "annotations_error" not in scene


def test_ngl_auto_annotations_off_and_no_ligand(svc, tmp_path,
                                                monkeypatch):
    """interactions:'off' → no subprocess, no annotations. And a
    protein-only scene annotates nothing — silently (no error key)."""
    boom = tmp_path / "prolif_runtime.py"
    boom.write_text("import sys; sys.exit('should not run')\n")
    monkeypatch.setattr(
        "app.orchestrator.node_lib.prolif_runtime_src", lambda: boom)
    d = doc([
        _struct_node("p", file_path="/w/prot.pdb"),
        _struct_node("l", file_path="/w/lig.sdf", file_type="sdf"),
        _ngl_node("v", params={"interactions": "off"}),
    ], [
        {"id": "e1", "from": "p.value", "to": "v.structures"},
        {"id": "e2", "from": "l.value", "to": "v.structures"},
    ])
    run = svc.cast_doc(d, "off.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed"
    scene = _scene(svc, run["id"])
    assert "annotations" not in scene and "annotations_error" not in scene

    d2 = doc([
        _struct_node("p", file_path="/w/prot.pdb"),
        _ngl_node("v"),
    ], [{"id": "e1", "from": "p.value", "to": "v.structures"}])
    run2 = svc.cast_doc(d2, "solo.runbook")
    agg2 = wait_terminal(svc, run2["id"])
    assert agg2["status"] == "completed"
    scene2 = _scene(svc, run2["id"])
    assert "annotations" not in scene2
    assert "annotations_error" not in scene2


def test_ngl_auto_annotations_failure_degrades(svc, tmp_path,
                                               monkeypatch):
    """A fingerprint that errors (missing prolif, unreadable file)
    must NOT fail the view — the scene commits with a note the viewer
    surfaces."""
    stub = tmp_path / "prolif_runtime.py"
    stub.write_text("import sys; sys.stderr.write('no module named "
                    "prolif\\n'); sys.exit(3)\n")
    monkeypatch.setattr(
        "app.orchestrator.node_lib.prolif_runtime_src", lambda: stub)
    d = doc([
        _struct_node("p", file_path="/w/prot.pdb"),
        _struct_node("l", file_path="/w/lig.sdf", file_type="sdf"),
        _ngl_node(),
    ], [
        {"id": "e1", "from": "p.value", "to": "v.structures"},
        {"id": "e2", "from": "l.value", "to": "v.structures"},
    ])
    run = svc.cast_doc(d, "err.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed"
    scene = _scene(svc, run["id"])
    assert "annotations" not in scene
    assert "no module named prolif" in scene["annotations_error"]


def test_ngl_auto_annotations_resname_mode(svc, tmp_path, monkeypatch):
    """A ligand_resname on the protein entry (or the viewer's own param)
    picks resname mode — argv[3] carries it and the ligand arg is '-'."""
    seen = tmp_path / "argv.txt"
    stub = tmp_path / "prolif_runtime.py"
    stub.write_text(
        "import json, sys\n"
        f"open({str(seen)!r}, 'w').write(' '.join(sys.argv))\n"
        "json.dump({'rows': [{'residue': 'P69', 'sele': '1:A',"
        " 'type': 'Hydrophobic'}], 'network': {'badges': []}},"
        " open(sys.argv[5], 'w'))\n")
    monkeypatch.setattr(
        "app.orchestrator.node_lib.prolif_runtime_src", lambda: stub)
    d = doc([
        _struct_node("p", file_path="/w/complex.pdb",
                     ligand_resname="P69"),
        _ngl_node(),
    ], [{"id": "e1", "from": "p.value", "to": "v.structures"}])
    run = svc.cast_doc(d, "resname.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    argv = seen.read_text().split()
    assert "/w/complex.pdb" in argv and "P69" in argv
    scene = _scene(svc, run["id"])
    assert scene["annotations"]["rows"][0]["residue"] == "P69"


_DOCKING_PY = "/opt/anaconda3/envs/docking-biostudio/bin/python"
_1IEP = Path(
    "/tmp/sorcery-trash/"
    "docking_autodock/test_run")


@pytest.mark.skipif(
    not Path(_DOCKING_PY).exists()
    or not (_1IEP / "1iep_receptorH.pdb").exists(),
    reason="needs the docking-biostudio conda env + 1iep fixtures")
def test_ngl_auto_annotations_real_env(svc):
    """End-to-end: real rdkit+prolif in the docking env — protein + sdf
    ligand Structure nodes → the scene carries rows AND the network."""
    d = doc([
        _struct_node("p", file_path=str(_1IEP / "1iep_receptorH.pdb")),
        _struct_node("l", file_path=str(_1IEP / "1iep_ligand.sdf"),
                     file_type="sdf"),
        _ngl_node("v", env={"python": _DOCKING_PY}),
    ], [
        {"id": "e1", "from": "p.value", "to": "v.structures"},
        {"id": "e2", "from": "l.value", "to": "v.structures"},
    ])
    run = svc.cast_doc(d, "real-ann.runbook")
    agg = wait_terminal(svc, run["id"], timeout=120)
    assert agg["status"] == "completed", agg
    scene = _scene(svc, run["id"])
    ann = scene["annotations"]
    assert len(ann["rows"]) >= 10
    assert ann["rows"][0]["ligand_xyz"] and ann["rows"][0]["protein_xyz"]
    net = ann["network"]
    assert net["badges"] and net["links"] and "<svg" in net["mol_svg"]


def test_node_lib_materializes_prolif_runtime(tmp_path):
    """`import prolif_runtime` in node code drops the vendored module
    into the workdir — same copy-on-import rule as `app`."""
    from app.orchestrator import node_lib
    wd = tmp_path / "p"
    wd.mkdir()
    node_lib.materialize(wd, "import prolif_runtime\n\n@node\ndef f():\n"
                             "    return {}\n")
    assert (wd / "prolif_runtime.py").is_file()
    wd2 = tmp_path / "none"
    wd2.mkdir()
    node_lib.materialize(wd2, "import json\n")
    assert not (wd2 / "prolif_runtime.py").exists()


def test_ngl_auto_annotations_detects_embedded_ligand(svc, tmp_path,
                                                      monkeypatch):
    """A protein PDB with a docked ligand annotates itself — no
    ligand_resname needed. The supervisor scans HETATM records, skips
    water/ions/buffers, and passes the biggest resname to the
    fingerprint (argv[3])."""
    pdb = tmp_path / "prot.pdb"
    pdb.write_text(
        "ATOM      1  N   ALA A   1      0.0 0.0 0.0  1.0 0.0           N\n"
        "ATOM      2  CA  ALA A   1      1.0 0.0 0.0  1.0 0.0           C\n"
        "HETATM    3  O   HOH A 201      0.0 0.0 0.0  1.0 0.0           O\n"
        "HETATM    4 ZN    ZN A 300      0.0 0.0 0.0  1.0 0.0          ZN\n"
        "HETATM    5  C1  LIG A 301      1.0 1.0 0.0  1.0 0.0           C\n"
        "HETATM    6  C2  LIG A 301      1.5 1.0 0.0  1.0 0.0           C\n"
        "HETATM    7  N1  LIG A 301      2.0 1.0 0.0  1.0 0.0           N\n"
        "HETATM    8  C3  LIG A 301      2.5 1.0 0.0  1.0 0.0           C\n"
        "HETATM    9  C4  LIG A 301      3.0 1.0 0.0  1.0 0.0           C\n"
        "END\n")
    seen = tmp_path / "argv.txt"
    stub = tmp_path / "prolif_runtime.py"
    stub.write_text(
        "import json, sys\n"
        f"open({str(seen)!r}, 'w').write(' '.join(sys.argv))\n"
        "json.dump({'rows': [{'residue': 'ALA1A', 'sele': '1:A',"
        " 'type': 'Hydrophobic'}], 'network': {'badges': []}},"
        " open(sys.argv[5], 'w'))\n")
    monkeypatch.setattr(
        "app.orchestrator.node_lib.prolif_runtime_src", lambda: stub)
    d = doc([
        _struct_node("p", file_path=str(pdb)),
        _ngl_node(),
    ], [{"id": "e1", "from": "p.value", "to": "v.structures"}])
    run = svc.cast_doc(d, "detect.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    argv = seen.read_text().split()
    assert "LIG" in argv          # auto-detected, not HOH/ZN
    scene = _scene(svc, run["id"])
    assert scene["annotations"]["rows"][0]["residue"] == "ALA1A"


def test_detect_ligand_resname_skips_solvent_and_buffers():
    from app.orchestrator.supervisor import Orchestrator
    text = (
        "HETATM    1  O   HOH A 201\n"
        "HETATM    2  NA   NA A 202\n"
        "HETATM    3  C1  GOL A 203\n"
        "HETATM    4  C1  STI A 301\n"
        "HETATM    5  C2  STI A 301\n"
        "HETATM    6  N1  STI A 301\n")
    assert Orchestrator._detect_ligand_resname(text) == "STI"
    assert Orchestrator._detect_ligand_resname(
        "HETATM    1  O   HOH A   1\n"
        "ATOM      2  N   ALA A   2\n") is None


def test_ngl_auto_annotations_pdb_id_fetches(svc, tmp_path, monkeypatch):
    """A Structure entry with only a pdb_id (no file_path) makes the
    supervisor fetch the coordinates into the workdir before running
    the fingerprint."""
    pdb = tmp_path / "7AAD.pdb"
    pdb.write_text(
        "ATOM      1  N   ALA A   1      0.0 0.0 0.0  1.0 0.0           N\n"
        "HETATM    2  C1  LG2 A 301      1.0 1.0 0.0  1.0 0.0           C\n"
        "HETATM    3  C2  LG2 A 301      1.5 1.0 0.0  1.0 0.0           C\n"
        "HETATM    4  N1  LG2 A 301      2.0 1.0 0.0  1.0 0.0           N\n"
        "END\n")
    from app.orchestrator import supervisor as sup
    async def fake_fetch(self, pdb_id, workdir):
        return str(pdb)
    monkeypatch.setattr(sup.Orchestrator, "_fetch_pdb", fake_fetch)
    seen = tmp_path / "argv.txt"
    stub = tmp_path / "prolif_runtime.py"
    stub.write_text(
        "import json, sys\n"
        f"open({str(seen)!r}, 'w').write(' '.join(sys.argv))\n"
        "json.dump({'rows': [{'residue': 'ALA1A', 'sele': '1:A',"
        " 'type': 'HBDonor'}], 'network': {'badges': []}},"
        " open(sys.argv[5], 'w'))\n")
    monkeypatch.setattr(
        "app.orchestrator.node_lib.prolif_runtime_src", lambda: stub)
    d = doc([
        {"id": "p", "kind": "tool", "ref": "sys:data:structure",
         "params": {"value": {"pdb_id": "7aad"}},
         "in": [], "out": [{"id": "value", "dtype": "structure"}],
         "ui": {}},
        _ngl_node(),
    ], [{"id": "e1", "from": "p.value", "to": "v.structures"}])
    run = svc.cast_doc(d, "pdbid.runbook")
    agg = wait_terminal(svc, run["id"])
    assert agg["status"] == "completed", agg
    argv = seen.read_text().split()
    assert str(pdb) in argv       # the fetched file fed the fingerprint
    assert "LG2" in argv          # auto-detected ligand resname
    scene = _scene(svc, run["id"])
    assert scene["annotations"]["rows"][0]["residue"] == "ALA1A"


# ── tier-1 demotion (runbook nodes run as the owner's OS account) ────────

def test_cast_refuses_unbound_owner_on_server_tier(store, tmp_path):
    """runas_required — server tier, owner has no bound OS account and
    the admin hasn't opted in — refuses every cast. An undemoted node
    would run as the backend uid and read every user's data."""
    from app.orchestrator.models import OrchestratorError
    s = OrchestratorService(store, tmp_path, runas_required=True)
    try:
        with pytest.raises(OrchestratorError, match="bound OS account"):
            s.cast_doc(doc([data_node("a", 1)], []), "x.runbook")
    finally:
        s.shutdown()


def test_demote_exec_same_uid_passthrough():
    """Bound to the backend's own account → argv untouched (nothing to
    drop — desktop/dev layout)."""
    import pwd
    from app.hub.spawn import demote_exec
    me = pwd.getpwuid(os.geteuid()).pw_name
    argv = ["python", "x.py"]
    assert demote_exec(argv, me) == argv


def test_demote_exec_unknown_account_fails_closed():
    from app.hub.spawn import demote_exec
    with pytest.raises(PermissionError):
        demote_exec(["python", "x.py"], "no-such-os-user-zzz")


def test_demote_exec_fails_closed_when_undemotable(monkeypatch):
    """No runuser and no sudo → refuse the spawn. NEVER return the bare
    argv — an undemoted node on a shared host IS the escalation."""
    from app.hub.spawn import demote_exec
    monkeypatch.setattr("app.hub.spawn._runuser", lambda: None)
    monkeypatch.setattr(shutil, "which", lambda n: None)
    monkeypatch.setattr(os, "geteuid", lambda: 0)
    with pytest.raises(PermissionError, match="cannot demote"):
        demote_exec(["python", "x.py"], "nobody")


def test_demote_exec_runuser_wrap_shape(monkeypatch):
    """root + runuser → `runuser -u <u> -- env -C <cwd> HOME=… argv` —
    env -C re-enters the workdir AFTER the uid switch so an
    unreachable dir fails closed."""
    from app.hub.spawn import demote_exec
    monkeypatch.setattr("app.hub.spawn._runuser",
                        lambda: "/usr/sbin/runuser")
    monkeypatch.setattr(os, "geteuid", lambda: 0)
    argv = demote_exec(["python", "x.py"], "nobody", cwd="/w")
    assert argv[:4] == ["/usr/sbin/runuser", "-u", "nobody", "--"]
    assert argv[4] == "env" and argv[5:7] == ["-C", "/w"]
    assert argv[-2:] == ["python", "x.py"]


def test_submit_demotes_via_spec_runas(monkeypatch, tmp_path):
    """spec['runas'] must reach demote_exec — the supervisor's only
    channel for the bound account."""
    import asyncio
    from app.orchestrator.executor.local import LocalSubprocessBackend
    seen = {}

    def fake_demote(argv, runas, cwd=None):
        seen["runas"] = runas
        return argv
    monkeypatch.setattr(
        "app.orchestrator.executor.local.demote_exec", fake_demote)

    async def go():
        be = LocalSubprocessBackend()
        h = await be.submit({
            "argv": ["true"], "workdir": str(tmp_path / "w"),
            "env": {}, "runas": "nobody"})
        await be.wait(h)
        be.release(h)
    asyncio.run(go())
    assert seen["runas"] == "nobody"
