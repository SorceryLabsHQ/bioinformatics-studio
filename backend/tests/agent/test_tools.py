# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Tool dispatch — every op runs through real services on tmp dirs and
returns the uniform {ok, result|error} envelope."""

import json
import threading
import time

import pytest

from app.agent.tools import dispatch


def call(ctx, name, **args):
    return dispatch(ctx, name, args)


class TestFileOp:
    def test_write_read_roundtrip(self, ctx, ws_id):
        r = call(ctx, "file_op", action="write", ws=ws_id, path="a.txt",
                 payload={"content": "hello"})
        assert r["ok"] and r["result"]["etag"]

        r = call(ctx, "file_op", action="read", ws=ws_id, path="a.txt")
        assert r["ok"]
        assert r["result"]["content"] == "hello"

    def test_etag_conflict_rejected(self, ctx, ws_id):
        call(ctx, "file_op", action="write", ws=ws_id, path="b.txt",
             payload={"content": "v1"})
        r = call(ctx, "file_op", action="write", ws=ws_id, path="b.txt",
                 payload={"content": "v2"}, etag="stale")
        assert not r["ok"] and r["error"]["code"] in (
            "op_failed", "bad_args", "etag_conflict")

    def test_search_and_ls(self, ctx, ws_id):
        call(ctx, "file_op", action="write", ws=ws_id, path="find-me.csv",
             payload={"content": "x"})
        r = call(ctx, "file_op", action="search", ws=ws_id, path="",
                 payload={"query": "find-me"})
        assert r["ok"] and any("find-me" in str(e) for e in r["result"])

        r = call(ctx, "file_op", action="ls", ws=ws_id, path="")
        names = [e["name"] for e in r["result"]]
        assert "find-me.csv" in names

    def test_agent_artifact_path_resolves(self, ctx, ws_id):
        """bio_fetch artifacts live under <data>/agent/<sid>/ — outside
        the workspace but agent-owned, so file_op can reach them."""
        from pathlib import Path as _P
        d = _P(ctx.store.data_dir) / "agent" / "s1" / "artifacts"
        d.mkdir(parents=True)
        (d / "bio_uniprot_x.json").write_text('{"a": 1}')
        r = call(ctx, "file_op", action="stat", ws=ws_id,
                 path="agent/s1/artifacts/bio_uniprot_x.json")
        assert r["ok"], r
        r = call(ctx, "file_op", action="read", ws=ws_id,
                 path="agent/s1/artifacts/bio_uniprot_x.json")
        assert r["ok"] and json.loads(r["result"]["content"]) == {"a": 1}

    def test_data_dir_outside_agent_stays_confined(self, ctx, ws_id):
        """only the agent/ subtree escapes the workspace root — a
        sibling data file must not leak through the same hatch."""
        from pathlib import Path as _P
        other = _P(ctx.store.data_dir) / "users" / "secret.txt"
        other.parent.mkdir(parents=True)
        other.write_text("x")
        r = call(ctx, "file_op", action="read", ws=ws_id,
                 path="users/secret.txt")
        assert not r["ok"]
        r = call(ctx, "file_op", action="read", ws=ws_id,
                 path=str(other))   # absolute, still outside agent/
        assert not r["ok"]

    def test_escape_rejected(self, ctx, ws_id):
        r = call(ctx, "file_op", action="read", ws=ws_id,
                 path="../../etc/passwd")
        assert not r["ok"]

    def test_unknown_action_typed_error(self, ctx, ws_id):
        r = call(ctx, "file_op", action="chmod", ws=ws_id, path="x")
        assert r["error"]["code"] == "unknown_action"

    def test_missing_file(self, ctx, ws_id):
        r = call(ctx, "file_op", action="read", ws=ws_id, path="nope.txt")
        assert not r["ok"]

    def test_nbk_write_redirects_to_notebook_op(self, ctx, ws_id):
        """the transcript bug — file_op must never hand-write the .nbk
        envelope, it redirects to the owning tool"""
        for ext in (".nbk", ".nbook"):
            r = call(ctx, "file_op", action="write", ws=ws_id,
                     path=f"w{ext}", payload={"content": "{}"})
            assert r["error"]["code"] == "bad_args"
            assert "notebook_op" in r["error"]["message"]

    def test_dict_content_without_b64_is_a_typed_error(self, ctx, ws_id):
        """was a raw KeyError('b64') — models sending {content:{…}}
        now get told the real contract"""
        r = call(ctx, "file_op", action="write", ws=ws_id, path="x.txt",
                 payload={"content": {"blocks": []}})
        assert r["error"]["code"] == "bad_args"
        assert "b64" in r["error"]["message"]


class FakeSess:
    def __init__(self, sid, owner):
        self.id, self.owner = sid, owner
        self.alive, self.pid = True, 1234
        self.rows, self.cols = 24, 80
        self.scrollback = [b"prompt$ "]
        self.writes = []

    def write(self, data):
        self.writes.append(data)
        self.scrollback.append(data)

    def resize(self, rows, cols):
        self.rows, self.cols = rows, cols


class FakeTerminal:
    def __init__(self):
        self.sessions = {}

    def get_or_create(self, sid, rows, cols, cwd, owner, runas, tmux):
        s = self.sessions.get(sid)
        if not s:
            s = FakeSess(sid, owner)
            self.sessions[sid] = s
        return s

    def list(self):
        return [{"id": s.id, "alive": s.alive, "pid": s.pid}
                for s in self.sessions.values()]

    def kill(self, sid):
        return self.sessions.pop(sid, None) is not None


class TestTerminalOp:
    def test_spawn_write_read_kill(self, ctx):
        ctx.terminal = FakeTerminal()
        r = call(ctx, "terminal_op", action="spawn", session="t1")
        assert r["ok"] and r["result"]["session"] == "t1"
        # agent shells are owned — not colliding with user sessions
        assert ctx.terminal.sessions["t1"].owner == "agent:s1"

        r = call(ctx, "terminal_op", action="write", session="t1",
                 payload={"text": "ls", "submit": True})
        assert r["ok"] and r["result"]["submitted"]
        assert ctx.terminal.sessions["t1"].writes[-1] == b"ls\n"

        r = call(ctx, "terminal_op", action="write", session="t1",
                 payload={"text": "staged", "submit": False})
        assert r["ok"] and not r["result"]["submitted"]
        # stage = no newline — the user's Enter, not ours
        assert ctx.terminal.sessions["t1"].writes[-1] == b"staged"

        r = call(ctx, "terminal_op", action="read", session="t1")
        assert r["ok"] and "staged" in r["result"]["scrollback"]

        r = call(ctx, "terminal_op", action="kill", session="t1")
        assert r["ok"]

    def test_other_owner_denied(self, ctx):
        ctx.terminal = FakeTerminal()
        ctx.terminal.sessions["user-shell"] = FakeSess("user-shell", "u1")
        r = call(ctx, "terminal_op", action="write", session="user-shell",
                 payload={"text": "x"})
        assert r["error"]["code"] == "gated"

    def test_missing_session_autospawns(self, ctx):
        # read/write on an unspawned name creates it — the spawn ritual
        # was pure friction for the agent (eval traces showed the
        # 'spawn it first' error class burning multiple steps per run)
        ctx.terminal = FakeTerminal()
        r = call(ctx, "terminal_op", action="read", session="ghost")
        assert r.get("ok") or "error" not in r
        assert ctx.terminal.sessions.get("ghost") is not None

    def test_unavailable(self, ctx):
        r = call(ctx, "terminal_op", action="list")
        assert r["error"]["code"] == "unavailable"


class FakeArtifacts:
    def __init__(self, root, rows=()):
        self.root = root
        self._rows = list(rows)

    def for_node(self, run_id, node_id, scope_path=""):
        return list(self._rows)


class FakeOrch:
    def __init__(self):
        self.casts = []
        self.node_casts = []
        self.artifacts = FakeArtifacts("/nonexistent/art-root")

    def cast_file(self, path, *, trigger_kind="manual", pins=None,
                  ws_root=None, node_timeout_s=None, origin=None):
        self.casts.append((path, trigger_kind, ws_root, node_timeout_s,
                           origin))
        return {"run": "r-1", "state": "queued"}

    def cast_node(self, path, node_id, pins=None, trigger_kind="manual",
                  ws_root=None, node_timeout_s=None, origin=None):
        self.node_casts.append((path, node_id, trigger_kind, ws_root,
                                node_timeout_s))
        return {"run": "r-2", "state": "queued"}

    def stop(self, run_id):
        return {"stopped": run_id}

    def status(self, run_id):
        return {"run": {"id": run_id}, "state": "running"}

    def runs_for(self, path):
        return [{"id": "r-1", "runbook_path": path}]

    def events(self, run_id, after_seq=0, limit=5000):
        return [{"seq": 1, "kind": "run_status", "payload": {"status": "running"}}]

    def node_logs(self, run_id, node_id, **kw):
        return {"lines": ["log line"], "offset": 0}

    def node_outputs(self, run_id, node_id, **kw):
        return {"outputs": [{"name": "out.csv", "path": "/x"}]}

    def delete_runs_for_path(self, runbook_path):
        self.resets = getattr(self, "resets", [])
        self.resets.append(runbook_path)
        return {"ok": True, "deleted": 3}


class TestRunbookOp:
    def test_cast_marks_agent_trigger(self, ctx, ws_id):
        ctx.orch = FakeOrch()
        ctx.files.write(ctx.files.resolve(ws_id, "p.runbook"), b"{}")
        r = call(ctx, "runbook_op", action="cast", ws=ws_id, path="p.runbook")
        assert r["ok"] and r["result"]["run"] == "r-1"
        assert ctx.orch.casts[0][1] == "agent"
        # ws_root reaches the run — node envs need SORCERY_WS_ROOT
        assert ctx.orch.casts[0][2] == str(ctx.workspaces.list()[0].path)
        # agent casts carry the default node-timeout cap
        assert ctx.orch.casts[0][3] == 3600.0

    def test_cast_node_marks_agent_trigger(self, ctx, ws_id):
        """Per-node ▶'s agent twin must attribute the same way — solo
        agent runs used to record trigger_kind='manual'."""
        ctx.orch = FakeOrch()
        ctx.files.write(ctx.files.resolve(ws_id, "p.runbook"), b"{}")
        r = call(ctx, "runbook_op", action="cast_node", ws=ws_id,
                 path="p.runbook", payload={"node_id": "n1"})
        assert r["ok"]
        path, node_id, kind, root, nts = ctx.orch.node_casts[0]
        assert node_id == "n1" and kind == "agent"
        assert root == str(ctx.workspaces.list()[0].path)
        assert nts == 3600.0

    def test_publish_copies_artifact_into_workspace(self, ctx, ws_id,
                                                    tmp_path):
        """Artifacts live outside the ws under the store root — publish
        is the sanctioned way to land one in the project."""
        import json as _json
        art_root = tmp_path / "art"
        f = art_root / "run_1" / "plot.png"
        f.parent.mkdir(parents=True)
        f.write_bytes(b"\x89PNG fake")

        ctx.orch = FakeOrch()
        ctx.orch.artifacts = FakeArtifacts(
            str(art_root),
            [{"port_id": "plot", "path": str(f),
              "dtype": "file", "bytes": 9, "id": "a1"}])
        ctx.files.write(ctx.files.resolve(ws_id, "p.runbook"), b"{}")
        r = call(ctx, "runbook_op", action="publish", ws=ws_id,
                 path="p.runbook", run="run_1",
                 payload={"node_id": "plots", "port": "plot",
                          "dest": "results/plot.png"})
        assert r["ok"], _json.dumps(r)
        dest = ctx.files.resolve(ws_id, "results/plot.png")
        assert dest.read_bytes() == b"\x89PNG fake"
        assert r["result"]["dest"] == str(dest)

    def test_publish_rejects_missing_args(self, ctx, ws_id):
        ctx.orch = FakeOrch()
        ctx.files.write(ctx.files.resolve(ws_id, "p.runbook"), b"{}")
        r = call(ctx, "runbook_op", action="publish", ws=ws_id,
                 path="p.runbook", run="run_1",
                 payload={"node_id": "plots"})
        assert r["error"]["code"] == "bad_args"
        r = call(ctx, "runbook_op", action="publish", ws=ws_id,
                 path="p.runbook", run="run_1",
                 payload={"node_id": "plots", "port": "plot",
                          "dest": "out/x"})
        assert r["error"]["code"] == "not_found"

    def test_publish_follows_path_string_value(self, ctx, ws_id,
                                               tmp_path):
        """A non-`file` port commits its VALUE (JSON holding the path
        string). Publishing must follow that string to the real file —
        a 152-byte JSON is never the deliverable the model meant."""
        import json as _json
        from pathlib import Path as _P
        art_root = tmp_path / "art"
        ws_root = _P(ctx.workspaces.list()[0].path)
        real = ws_root / "results" / "differential_expression" / "markers.csv"
        real.parent.mkdir(parents=True, exist_ok=True)
        real.write_text("gene,score\nTP53,9.1\n")
        val_f = art_root / "run_1" / "markers_csv"
        val_f.parent.mkdir(parents=True)
        val_f.write_text(_json.dumps(str(real)))

        ctx.orch = FakeOrch()
        ctx.orch.artifacts = FakeArtifacts(
            str(art_root),
            [{"port_id": "markers_csv", "path": str(val_f),
              "dtype": "string", "bytes": 80, "id": "a2"}])
        ctx.files.write(ctx.files.resolve(ws_id, "p.runbook"), b"{}")
        r = call(ctx, "runbook_op", action="publish", ws=ws_id,
                 path="p.runbook", run="run_1",
                 payload={"node_id": "markers", "port": "markers_csv",
                          "dest": "results/de/markers.csv"})
        assert r["ok"], _json.dumps(r)
        dest = ctx.files.resolve(ws_id, "results/de/markers.csv")
        assert dest.read_text() == "gene,score\nTP53,9.1\n"
        assert "note" not in (r["result"] or {})

    def test_publish_value_without_file_warns(self, ctx, ws_id,
                                              tmp_path):
        """A scalar port with no resolvable path still publishes the
        value-file — but the result must flag the dtype contract."""
        import json as _json
        art_root = tmp_path / "art"
        val_f = art_root / "run_1" / "n_cells"
        val_f.parent.mkdir(parents=True)
        val_f.write_text("14262")
        ctx.orch = FakeOrch()
        ctx.orch.artifacts = FakeArtifacts(
            str(art_root),
            [{"port_id": "n_cells", "path": str(val_f),
              "dtype": "int", "bytes": 5, "id": "a3"}])
        ctx.files.write(ctx.files.resolve(ws_id, "p.runbook"), b"{}")
        r = call(ctx, "runbook_op", action="publish", ws=ws_id,
                 path="p.runbook", run="run_1",
                 payload={"node_id": "qc", "port": "n_cells",
                          "dest": "results/n_cells.json"})
        assert r["ok"]
        assert "dtype 'file'" in (r["result"] or {}).get("note", "")

    def test_status_events(self, ctx):
        ctx.orch = FakeOrch()
        assert call(ctx, "runbook_op", action="status", run="r-1")["ok"]
        r = call(ctx, "runbook_op", action="events", run="r-1")
        assert r["result"][0]["kind"] == "run_status"

    def test_missing_run_arg(self, ctx):
        ctx.orch = FakeOrch()
        r = call(ctx, "runbook_op", action="status")
        assert r["error"]["code"] == "bad_args"

    def test_reset_wipes_all_runs_for_the_runbook(self, ctx, ws_id):
        """The canvas Reset button's agent twin — delete_runs_for_path
        refuses while a run is live, so the service-level 409 surfaces
        untouched."""
        ctx.orch = FakeOrch()
        ctx.files.write(ctx.files.resolve(ws_id, "p.runbook"), b"{}")
        r = call(ctx, "runbook_op", action="reset", ws=ws_id, path="p.runbook")
        assert r["ok"] and r["result"]["deleted"] == 3
        assert ctx.orch.resets[0].endswith("p.runbook")

    def test_reset_needs_a_runbook_path(self, ctx):
        ctx.orch = FakeOrch()
        r = call(ctx, "runbook_op", action="reset")
        assert r["error"]["code"] == "bad_args"

    def test_status_with_failures_writes_episodic_memory(self, ctx):
        class FailingOrch(FakeOrch):
            def status(self, run_id):
                return {"nodes": [
                    {"node_id": "score", "status": "failed",
                     "error": {"stderr_tail": "tb\nModuleNotFoundError: "
                               "No module named 'skbio'"}}]}
        ctx.orch = FailingOrch()
        assert call(ctx, "runbook_op", action="status", run="r-1")["ok"]
        from app.agent import memory
        hits = memory.recall(ctx.store, "skbio")
        assert len(hits) == 1 and hits[0]["type"] == "episodic"
        # repeated status polls dedupe on content
        call(ctx, "runbook_op", action="status", run="r-1")
        assert memory.stats(ctx.store)["count"] == 1


class TestDbQuery:
    def test_state_get_set(self, ctx):
        r = call(ctx, "db_query", db="state", operation="workspaces")
        assert r["ok"] and len(r["result"]) == 1

        r = call(ctx, "db_query", db="state", operation="set",
                 params={"key": "agent.last_run", "value": "r-1"})
        assert r["ok"]

        r = call(ctx, "db_query", db="state", operation="get",
                 params={"key": "agent.last_run"})
        assert r["result"]["value"] == "r-1"

    def test_state_set_restricted_keys(self, ctx):
        r = call(ctx, "db_query", db="state", operation="set",
                 params={"key": "auth.token", "value": "x"})
        assert r["error"]["code"] == "gated"

    def test_state_history_reads_chat_transcript(self, ctx):
        # @chat("id") mentions resolve through this op
        s = ctx.store.create_agent_session(title="old chat")
        ctx.store.append_agent_message(s["id"], "user", "first q")
        ctx.store.append_agent_message(s["id"], "assistant", "first a")
        r = call(ctx, "db_query", db="state", operation="history",
                 params={"session_id": s["id"]})
        assert r["ok"]
        assert r["result"]["session"]["title"] == "old chat"
        assert r["result"]["count"] == 2
        assert [m["content"] for m in r["result"]["messages"]] == [
            "first q", "first a"]

    def test_state_history_bad_args_and_unknown_session(self, ctx):
        r = call(ctx, "db_query", db="state", operation="history",
                 params={})
        assert r["error"]["code"] == "bad_args"
        r = call(ctx, "db_query", db="state", operation="history",
                 params={"session_id": "nope"})
        assert r["error"]["code"] == "not_found"

    def test_nodes_search(self, ctx):
        from app.orchestrator.nodepacks import CustomNodeStore
        CustomNodeStore(ctx.store).put_many([{
            "node_id": "n1", "title": "HiC Normalize",
            "description": "normalizes a cooler",
            "function_name": "hic_norm", "language": "python",
            "pack": "hic",
        }])
        r = call(ctx, "db_query", db="nodes", operation="search",
                 params={"query": "hic"})
        assert r["ok"] and r["result"][0]["node_id"] == "n1"

    def test_nodes_search_finds_builtins(self, ctx):
        """The sys:* palette is in the catalog — a 'variable'/'file'
        request must surface sys:data/sys:io, not nothing."""
        r = call(ctx, "db_query", db="nodes", operation="search",
                 params={"query": "string"})
        ids = [e["node_id"] for e in r["result"]]
        assert "sys:data:string" in ids
        assert r["result"][ids.index("sys:data:string")]["builtin"]

        r = call(ctx, "db_query", db="nodes", operation="search",
                 params={"query": "file"})
        assert any(e["node_id"] == "sys:io:write"
                   for e in r["result"])

        r = call(ctx, "db_query", db="nodes", operation="search",
                 params={"query": "molecule"})
        assert any(e["node_id"] == "sys:chem:ketcher"
                   for e in r["result"])

    def test_nodes_get_builtin(self, ctx):
        r = call(ctx, "db_query", db="nodes", operation="get",
                 params={"node_id": "sys:data:list"})
        assert r["ok"]
        assert r["result"]["out"][0]["dtype"] == "list"

    def test_nodes_builtin_first_then_installed(self, ctx):
        """system hits rank above installed packs — reuse the palette
        before reaching for a custom node"""
        from app.orchestrator.nodepacks import CustomNodeStore
        CustomNodeStore(ctx.store).put_many([{
            "node_id": "c1", "title": "String tool",
            "description": "a string helper", "pack": "mine",
        }])
        r = call(ctx, "db_query", db="nodes", operation="search",
                 params={"query": "string"})
        ids = [e["node_id"] for e in r["result"]]
        assert ids.index("sys:data:string") < ids.index("c1")

    def test_unknown_db_lists_valid(self, ctx):
        r = call(ctx, "db_query", db="magic", operation="x")
        assert r["error"]["code"] == "unknown_db"
        assert "nodes" in r["error"]["available"]

    def test_wrong_args_echo_the_op_signature(self, ctx):
        """models send flat kwargs (id/type) for structured ops — the
        error must name the real signature, not a raw TypeError"""
        r = call(ctx, "db_query", db="graph", operation="add_node",
                 params={"id": "p53", "type": "protein"})
        assert r["error"]["code"] == "bad_args"
        assert "node" in r["error"]["message"]      # the real param
        assert "id" in r["error"]["message"]        # what it sent


class TestCanvasApply:
    RB = {"format": "sorcery-runbook", "name": "t",
          "nodes": [{"id": "a", "kind": "script", "title": "A",
                     "ref": "sys:script:python"}],
          "edges": []}

    def _put(self, ctx, ws_id):
        ctx.files.write(ctx.files.resolve(ws_id, "p.runbook"),
                        json.dumps(self.RB).encode())

    def test_add_node_normalizes_sys_ref(self, ctx, ws_id):
        """A sys:* ref fills in the palette shape — ports, kind, title,
        param defaults — so the model only needs ref + params and the
        node is wireable + compilable."""
        self._put(ctx, ws_id)
        r = call(ctx, "canvas_apply", ws=ws_id, path="p.runbook", ops=[
            {"op": "add_node", "node": {
                "ref": "sys:data:string",
                "params": {"value": "hello"}}},
            {"op": "add_node", "node": {
                "ref": "sys:io:write",
                "params": {"path": "out/result.txt"}}},
        ])
        assert r["ok"]
        doc = json.loads(ctx.files.resolve(ws_id, "p.runbook").read_text())
        s, f = doc["nodes"][1], doc["nodes"][2]
        assert s["kind"] == "tool" and s["title"] == "String"
        assert s["out"] == [{"id": "value", "dtype": "string"}]
        assert s["params"]["value"] == "hello"
        assert f["in"] == [{"id": "data", "dtype": "any"}]
        assert f["out"][0]["dtype"] == "file"
        assert f["params"]["path"] == "out/result.txt"

    def test_add_node_promotes_type_as_ref(self, ctx, ws_id):
        """models mimic the saved doc's `type` field — a namespaced
        type IS the ref, so 'sys:data:string' must land as a fully-
        shaped node, not a port-less ghost that bad_sockets on wire-up"""
        self._put(ctx, ws_id)
        r = call(ctx, "canvas_apply", ws=ws_id, path="p.runbook", ops=[
            {"op": "add_node", "node": {
                "id": "s", "type": "sys:data:string",
                "params": {"value": "hello"}}},
        ])
        assert r["ok"]
        doc = json.loads(ctx.files.resolve(ws_id, "p.runbook").read_text())
        s = next(n for n in doc["nodes"] if n["id"] == "s")
        assert s["ref"] == "sys:data:string"
        assert s["out"] == [{"id": "value", "dtype": "string"}]
        assert s["type"] == "tool"

    def test_add_node_output_console_open(self, ctx, ws_id):
        """generated nodes stream their work — the Output console lands
        open (ui.output_open:true) so logs stream live while the node
        generates and runs; even a model-sent false is overridden, the
        prompt forbids the agent from closing consoles it generates"""
        self._put(ctx, ws_id)
        r = call(ctx, "canvas_apply", ws=ws_id, path="p.runbook", ops=[
            {"op": "add_node", "node": {
                "ref": "sys:data:string", "params": {"value": "x"}}},
            {"op": "add_node", "node": {
                "ref": "sys:io:write", "params": {"path": "o.txt"},
                "ui": {"output_open": False}}},
        ])
        assert r["ok"]
        doc = json.loads(ctx.files.resolve(ws_id, "p.runbook").read_text())
        s, f = doc["nodes"][1], doc["nodes"][2]
        assert s["ui"]["output_open"] is True
        assert f["ui"]["output_open"] is True

    def test_add_node_refless_is_bad_args(self, ctx, ws_id):
        self._put(ctx, ws_id)
        r = call(ctx, "canvas_apply", ws=ws_id, path="p.runbook", ops=[
            {"op": "add_node", "node": {"id": "x", "kind": "script"}},
        ])
        assert r["error"]["code"] == "bad_args"
        assert "ref" in r["error"]["message"]

    def test_add_node_redeclare_heals_ghost(self, ctx, ws_id):
        """a ref-less ghost node left by the old `type:` bug gets its
        ref filled on re-declare — same ref collides, empty ref heals"""
        self._put(ctx, ws_id)
        # plant a ghost the way the bug did (direct doc surgery)
        p = ctx.files.resolve(ws_id, "p.runbook")
        doc = json.loads(p.read_text())
        doc["nodes"].append({"id": "g", "params": {"value": "x"},
                             "ui": {}})
        p.write_text(json.dumps(doc))
        r = call(ctx, "canvas_apply", ws=ws_id, path="p.runbook", ops=[
            {"op": "add_node", "node": {
                "id": "g", "ref": "sys:data:string"}},
        ])
        assert r["ok"]
        doc = json.loads(p.read_text())
        g = next(n for n in doc["nodes"] if n["id"] == "g")
        assert g["ref"] == "sys:data:string"
        assert g["out"] == [{"id": "value", "dtype": "string"}]
        assert g["params"]["value"] == "x"   # original value kept

    def test_gate_rules_warn_when_unpickable(self, ctx, ws_id):
        """writing rules on a gate returns advisory warnings when a
        rule can't resolve — the model self-corrects instead of
        shipping a path that silently defers to a human"""
        self._put(ctx, ws_id)
        r = call(ctx, "canvas_apply", ws=ws_id, path="p.runbook", ops=[
            {"op": "add_node", "node": {
                "id": "g1", "ref": "sys:blueprint:gate"}},
            {"op": "set_param", "id": "g1", "key": "rules",
             "value": [{"op": "is", "value": "1"}]},
        ])
        assert r["ok"]
        warnings = r["result"].get("warnings") or []
        assert any("path" in w for w in warnings)
        assert any("node" in w and "in" in w for w in warnings)
        doc = json.loads(ctx.files.resolve(ws_id, "p.runbook").read_text())
        g = next(n for n in doc["nodes"] if n["id"] == "g1")
        assert g["params"]["rules"][0]["op"] == "is"

    def test_batched_ops_atomic_write(self, ctx, ws_id, bus):
        self._put(ctx, ws_id)
        r = call(ctx, "canvas_apply", ws=ws_id, path="p.runbook", ops=[
            {"op": "add_node", "node": {"id": "b", "ref": "sys:script:bash"}},
            {"op": "set_param", "id": "b", "key": "thresh", "value": 0.5},
            {"op": "add_edge", "edge": {"id": "e1", "from": "a", "to": "b"}},
        ])
        assert r["ok"]
        assert set(r["result"]["touched"]) == {"b", "e1"}

        doc = json.loads(ctx.files.resolve(ws_id, "p.runbook").read_text())
        assert len(doc["nodes"]) == 2
        assert doc["nodes"][1]["params"]["thresh"] == 0.5
        assert doc["edges"][0]["from"] == "a"

        # one canvas_sync, not three — the batch contract
        syncs = bus.of_type("canvas_sync")
        assert len(syncs) == 1
        assert syncs[0]["origin"] == "agent"

    def test_failed_op_writes_nothing(self, ctx, ws_id):
        self._put(ctx, ws_id)
        r = call(ctx, "canvas_apply", ws=ws_id, path="p.runbook", ops=[
            {"op": "set_param", "id": "ghost", "key": "x", "value": 1},
        ])
        assert r["error"]["code"] == "not_found"
        assert "ops[0]" in r["error"]["message"]

    def test_node_ref_aliases_and_dotted_keys(self, ctx, ws_id):
        """models pattern-transfer `target`/`param` from canvas_read —
        the op layer tolerates both, and dotted keys nest into params
        instead of writing a literal 'value.representation' key"""
        self._put(ctx, ws_id)
        r = call(ctx, "canvas_apply", ws=ws_id, path="p.runbook", ops=[
            {"op": "set_param", "target": "a",
             "param": "value.representation", "value": "surface"},
            {"op": "set_label", "target": "a", "label": "renamed"},
        ])
        assert r["ok"]
        doc = json.loads(ctx.files.resolve(ws_id, "p.runbook").read_text())
        node = doc["nodes"][0]
        assert node["params"]["value"]["representation"] == "surface"
        assert "value.representation" not in node["params"]
        assert node["title"] == "renamed"

    def test_del_param_dotted_path(self, ctx, ws_id):
        rb = {**self.RB,
              "nodes": [{"id": "a", "kind": "script",
                         "params": {"value": {"rep": "cartoon",
                                              "color": "x"}}}]}
        ctx.files.write(ctx.files.resolve(ws_id, "p.runbook"),
                        json.dumps(rb).encode())
        r = call(ctx, "canvas_apply", ws=ws_id, path="p.runbook", ops=[
            {"op": "del_param", "id": "a", "key": "value.rep"},
        ])
        assert r["ok"]
        doc = json.loads(ctx.files.resolve(ws_id, "p.runbook").read_text())
        assert doc["nodes"][0]["params"]["value"] == {"color": "x"}

    def test_canvas_read_scopes(self, ctx, ws_id):
        self._put(ctx, ws_id)
        r = call(ctx, "canvas_read", ws=ws_id, path="p.runbook",
                 scope="summary")
        assert r["ok"] and r["result"]["nodes"] == 1
        r = call(ctx, "canvas_read", ws=ws_id, path="p.runbook",
                 scope="node", target="a")
        assert r["result"]["title"] == "A"

    def test_canvas_read_node_targets(self, ctx, ws_id):
        """the @node mention grammar — 'path#id' strips to the id, a
        bare ref resolves a unique instance, an ambiguous ref errors
        with the candidate ids"""
        self._put(ctx, ws_id)
        # path#id — the file part is ignored (path arg is authority)
        r = call(ctx, "canvas_read", ws=ws_id, path="p.runbook",
                 scope="node", target="p.runbook#a")
        assert r["ok"] and r["result"]["title"] == "A"
        # bare ref of the unique instance
        ref = "sys:script:python"
        r = call(ctx, "canvas_read", ws=ws_id, path="p.runbook",
                 scope="node", target=ref)
        assert r["ok"] and r["result"]["id"] == "a"
        # ambiguous ref lists the candidate ids
        call(ctx, "canvas_apply", ws=ws_id, path="p.runbook", ops=[
            {"op": "add_node", "node": {"id": "b", "ref": ref}},
        ])
        r = call(ctx, "canvas_read", ws=ws_id, path="p.runbook",
                 scope="node", target=ref)
        assert not r["ok"] and r["error"]["code"] == "ambiguous"
        assert "a" in r["error"]["message"] and "b" in r["error"]["message"]
        # unknown target still 404s
        r = call(ctx, "canvas_read", ws=ws_id, path="p.runbook",
                 scope="node", target="nope")
        assert r["error"]["code"] == "not_found"

    def test_nbk_path_rejected_before_parse(self, ctx, ws_id):
        """an .nbk/.nbook is valid JSON — without the guard, apply would
        inject nodes[]/edges[] into a notebook envelope"""
        nbk = {"format": "sorcery-studio/notebook", "version": 1,
               "doc": {"type": "doc", "content": []}}
        for ext in (".nbk", ".nbook"):
            ctx.files.write(ctx.files.resolve(ws_id, f"w{ext}"),
                            json.dumps(nbk).encode())
            r = call(ctx, "canvas_apply", ws=ws_id, path=f"w{ext}",
                     ops=[{"op": "add_node", "node": {"id": "x"}}])
            assert r["error"]["code"] == "bad_doc"
            assert "notebook_op" in r["error"]["message"]
            r = call(ctx, "canvas_read", ws=ws_id, path=f"w{ext}",
                     scope="summary")
            assert r["error"]["code"] == "bad_doc"


class TestNotebookOp:
    """The .nbk tool — the model writes markdown, the tool owns the
    TipTap envelope."""

    def _read_doc(self, ctx, ws_id, path="w.nbk"):
        return json.loads(ctx.files.resolve(ws_id, path).read_text())

    def test_append_markdown_to_new_file_creates_envelope(self, ctx, ws_id):
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="w.nbk",
                 payload={"markdown": "## Whiskers\n\nA *cat* tale."})
        assert r["ok"], r
        env = self._read_doc(ctx, ws_id)
        assert env["format"] == "sorcery-studio/notebook"
        assert env["version"] == 1
        doc = env["doc"]
        assert doc["type"] == "doc"
        assert doc["content"][0]["type"] == "heading"
        assert doc["content"][0]["attrs"]["level"] == 2
        # italic mark made it through the inline parser
        italic = doc["content"][1]["content"][1]
        assert italic["text"] == "cat"
        assert italic["marks"] == [{"type": "italic"}]

    def test_read_returns_numbered_blocks_not_raw_json(self, ctx, ws_id):
        call(ctx, "notebook_op", action="append", ws=ws_id, path="w.nbk",
             payload={"markdown": "# T\n\npara one\n\n- a\n- b\n\n```py\nx=1\n```"})
        r = call(ctx, "notebook_op", action="read", ws=ws_id, path="w.nbk")
        blocks = r["result"]["blocks"]
        assert [b["type"] for b in blocks] == [
            "heading", "paragraph", "bulletList", "codeBlock"]
        assert blocks[1]["text"] == "para one"
        assert blocks[0]["level"] == 1
        assert blocks[3]["text"] == "x=1"
        assert [b["i"] for b in blocks] == [0, 1, 2, 3]

    def test_read_section_scopes_to_one_heading(self, ctx, ws_id):
        call(ctx, "notebook_op", action="append", ws=ws_id, path="w.nbk",
             payload={"markdown": "# Run A\n\nfirst\n\n### sub\n\nsub "
                                  "blocks stay\n\n# Run B\n\nsecond"})
        r = call(ctx, "notebook_op", action="read", ws=ws_id,
                 path="w.nbk", section="Run A")
        blocks = r["result"]["blocks"]
        # the heading + everything under it (incl. deeper headings)
        # up to the next same-or-higher-level heading
        assert [b["type"] for b in blocks] == [
            "heading", "paragraph", "heading", "paragraph"]
        assert blocks[0]["text"] == "Run A"
        assert "second" not in str(blocks)
        # indexes are doc positions — insert_after still works on them
        assert blocks[0]["i"] == 0
        r = call(ctx, "notebook_op", action="read", ws=ws_id,
                 path="w.nbk", section="Run B")
        assert r["result"]["blocks"][0]["i"] == 4
        r = call(ctx, "notebook_op", action="read", ws=ws_id,
                 path="w.nbk", section="No such heading")
        assert r["result"]["blocks"] == []

    def test_insert_after_and_delete_block(self, ctx, ws_id):
        call(ctx, "notebook_op", action="append", ws=ws_id, path="w.nbk",
             payload={"markdown": "# A\n\np1\n\np2"})
        r = call(ctx, "notebook_op", action="insert_after", ws=ws_id,
                 path="w.nbk",
                 payload={"index": 0, "markdown": "> note"})
        assert r["ok"] and r["result"]["at"] == 1
        doc = self._read_doc(ctx, ws_id)
        assert doc["doc"]["content"][1]["type"] == "blockquote"

        r = call(ctx, "notebook_op", action="delete_block", ws=ws_id,
                 path="w.nbk", payload={"index": 1})
        assert r["ok"] and r["result"]["removed"] == "blockquote"
        doc = self._read_doc(ctx, ws_id)
        assert len(doc["doc"]["content"]) == 3

        # bad index is a typed error, not a crash
        r = call(ctx, "notebook_op", action="delete_block", ws=ws_id,
                 path="w.nbk", payload={"index": 99})
        assert r["error"]["code"] == "bad_args"

    def test_index_top_level_and_string_coerced(self, ctx, ws_id):
        """glm hoists index next to action and sometimes sends it as a
        string — both forms land (the 'insert_after needs payload.index'
        retry-storm bug)."""
        call(ctx, "notebook_op", action="append", ws=ws_id, path="w.nbk",
             payload={"markdown": "p1\n\np2"})
        # top-level index
        r = call(ctx, "notebook_op", action="insert_after", ws=ws_id,
                 path="w.nbk", index=0, payload={"markdown": "**ins**"})
        assert r["ok"] and r["result"]["at"] == 1
        # string index
        r = call(ctx, "notebook_op", action="insert_after", ws=ws_id,
                 path="w.nbk", index="0", payload={"markdown": "*x*"})
        assert r["ok"] and r["result"]["at"] == 1
        r = call(ctx, "notebook_op", action="delete_block", ws=ws_id,
                 path="w.nbk", index="0")
        assert r["ok"] and r["result"]["removed"] == "paragraph"

    def test_update_rewrites_a_block_in_place(self, ctx, ws_id):
        """'make the dog story a heading' — one call, no insert+delete."""
        call(ctx, "notebook_op", action="append", ws=ws_id, path="w.nbk",
             payload={"markdown": "## Cow\n\ncow text\n\nA Dog's Tale"})
        # block 2 is the plain-paragraph title — retype it
        r = call(ctx, "notebook_op", action="update", ws=ws_id,
                 path="w.nbk", index=2,
                 payload={"markdown": "## A Dog's Tale"})
        assert r["ok"] and r["result"]["at"] == 2
        doc = self._read_doc(ctx, ws_id)
        blk = doc["doc"]["content"][2]
        assert blk["type"] == "heading" and blk["attrs"]["level"] == 2
        assert blk["content"][0]["text"] == "A Dog's Tale"
        # neighbors untouched
        assert doc["doc"]["content"][0]["type"] == "heading"
        assert len(doc["doc"]["content"]) == 3

        r = call(ctx, "notebook_op", action="update", ws=ws_id,
                 path="w.nbk", index=9, payload={"markdown": "x"})
        assert r["error"]["code"] == "bad_args"

    def test_markdown_tasks_links_strike(self, ctx, ws_id):
        call(ctx, "notebook_op", action="append", ws=ws_id, path="w.nbk",
             payload={"markdown":
                      "- [ ] todo\n- [x] done\n\n~~old~~ [site](https://x.io)"})
        doc = self._read_doc(ctx, ws_id)
        tl = doc["doc"]["content"][0]
        assert tl["type"] == "taskList"
        checks = [i["attrs"]["checked"] for i in tl["content"]]
        assert checks == [False, True]
        para = doc["doc"]["content"][1]["content"]
        assert para[0]["marks"] == [{"type": "strike"}]
        assert para[1]["text"] == " "
        assert para[2]["marks"] == [
            {"type": "link", "attrs": {"href": "https://x.io"}}]

    def test_read_digest_renders_marks_and_tasks(self, ctx, ws_id):
        call(ctx, "notebook_op", action="append", ws=ws_id, path="w.nbk",
             payload={"markdown": "## T\n\n**bold** `code`\n\n- [x] done"})
        r = call(ctx, "notebook_op", action="read", ws=ws_id,
                 path="w.nbk")
        blocks = r["result"]["blocks"]
        assert blocks[0]["type"] == "heading" and blocks[0]["level"] == 2
        assert blocks[1]["text"] == "**bold** `code`"
        assert blocks[2]["type"] == "taskList"
        assert "- [x] done" in blocks[2]["text"]

    def test_replace_rewrites_content_but_keeps_envelope(self, ctx, ws_id):
        call(ctx, "notebook_op", action="append", ws=ws_id, path="w.nbk",
             payload={"markdown": "old"})
        r = call(ctx, "notebook_op", action="replace", ws=ws_id,
                 path="w.nbk", payload={"markdown": "**new** only"})
        assert r["ok"]
        env = self._read_doc(ctx, ws_id)
        assert env["format"] == "sorcery-studio/notebook"
        content = env["doc"]["content"]
        assert len(content) == 1
        assert content[0]["content"][0]["marks"] == [{"type": "bold"}]

    def test_blocks_payload_and_text_shorthand(self, ctx, ws_id):
        """the exact shape the model invented — {'type':'text',
        'content': 'str'} — is normalized to a paragraph, not rejected"""
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="w.nbk",
                 payload={"blocks": [{"type": "text",
                                      "content": "a story"}]})
        assert r["ok"]
        env = self._read_doc(ctx, ws_id)
        assert env["doc"]["content"][0]["type"] == "paragraph"
        assert env["doc"]["content"][0]["content"][0]["text"] == "a story"

    def test_existing_non_notebook_file_is_refused(self, ctx, ws_id):
        ctx.files.write(ctx.files.resolve(ws_id, "data.nbk"),
                        b'{"not": "a notebook"}')
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="data.nbk", payload={"markdown": "x"})
        assert r["error"]["code"] == "not_notebook"

    def test_create_fails_if_exists(self, ctx, ws_id):
        call(ctx, "notebook_op", action="create", ws=ws_id, path="n.nbk",
             payload={"markdown": "# hi"})
        r = call(ctx, "notebook_op", action="create", ws=ws_id,
                 path="n.nbk")
        assert r["error"]["code"] == "exists"

    def _export(self, ctx, ws_id, rel, blob):
        """Drop an artifact export into the workspace — the file the
        ai_parse trigger's captures[].artifacts[].file points at."""
        p = ctx.files.resolve(ws_id, rel)
        p.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(blob, str):
            p.write_text(blob)
        else:
            p.write_bytes(blob)
        return p

    def test_ingest_json_export_becomes_blocks(self, ctx, ws_id):
        """The overwrite path: the export file's contents land as real
        notebook blocks, converted server-side — the model never
        re-types the data."""
        self._export(ctx, ws_id, "x_assets/abc.json",
                     json.dumps({"hits": [{"name": "a", "ic50": 3.1},
                                          {"name": "b", "ic50": 9.9}]}))
        call(ctx, "notebook_op", action="append", ws=ws_id, path="w.nbk",
             payload={"markdown": "## J — run 1"})
        r = call(ctx, "notebook_op", action="ingest", ws=ws_id,
                 path="w.nbk",
                 payload={"file": "x_assets/abc.json",
                          "label": "src.results"})
        assert r["ok"], r
        assert r["result"]["ingested"] == "x_assets/abc.json"
        doc = self._read_doc(ctx, ws_id)
        content = doc["doc"]["content"]
        types = [b["type"] for b in content]
        # label heading + the records table — the same shapes
        # blocks_for_capture emits for the deterministic recorder
        assert "heading" in types[1:] and "table" in types
        text = json.dumps(doc)
        assert "ic50" in text and "3.1" in text and "9.9" in text

    def test_ingest_decodes_pickle(self, ctx, ws_id):
        """The expensive-chat bug: a .pkl export no longer sends the
        agent on a terminal unpickling expedition — one ingest call
        and the values are notebook blocks."""
        import pickle
        self._export(ctx, ws_id, "x_assets/big.pkl",
                     pickle.dumps([{"lig": "L1", "score": -8.2},
                                   {"lig": "L2", "score": -7.1}]))
        r = call(ctx, "notebook_op", action="ingest", ws=ws_id,
                 path="w.nbk",
                 payload={"file": "x_assets/big.pkl", "label": "docks"})
        assert r["ok"], r
        text = json.dumps(self._read_doc(ctx, ws_id))
        assert "L1" in text and "-8.2" in text and "docks" in text

    def test_ingest_index_inserts_mid_doc(self, ctx, ws_id):
        self._export(ctx, ws_id, "a.json", '{"v": 1}')
        call(ctx, "notebook_op", action="append", ws=ws_id, path="w.nbk",
             payload={"markdown": "# head\n\nfooter"})
        r = call(ctx, "notebook_op", action="ingest", ws=ws_id,
                 path="w.nbk", index=0, payload={"file": "a.json"})
        assert r["ok"] and r["result"]["at"] == 1
        doc = self._read_doc(ctx, ws_id)
        # ingested under the heading — the footer stays last
        assert doc["doc"]["content"][-1]["content"][0]["text"] == \
            "footer"

    def test_ingest_image_becomes_image_block(self, ctx, ws_id):
        """an exported .png lands as an image block pointing at the
        asset — never as bytes through the model."""
        self._export(ctx, ws_id, "x_assets/plot.png",
                     b"\x89PNG\r\n\x1a\n" + b"0" * 64)
        r = call(ctx, "notebook_op", action="ingest", ws=ws_id,
                 path="w.nbk",
                 payload={"file": "x_assets/plot.png", "label": "plot"})
        assert r["ok"], r
        doc = self._read_doc(ctx, ws_id)
        kinds = [b["type"] for b in doc["doc"]["content"]]
        assert "nbkImage" in kinds
        img = next(b for b in doc["doc"]["content"]
                   if b["type"] == "nbkImage")
        assert img["attrs"]["src"].startswith("w_assets/")

    def test_ingest_bad_args(self, ctx, ws_id):
        r = call(ctx, "notebook_op", action="ingest", ws=ws_id,
                 path="w.nbk", payload={"label": "x"})
        assert r["error"]["code"] == "bad_args"
        r = call(ctx, "notebook_op", action="ingest", ws=ws_id,
                 path="w.nbk",
                 payload={"file": "nope/missing.json"})
        assert r["error"]["code"] in ("not_found", "bad_path")

    def test_block_structure_srcs_relativized(self, ctx, ws_id):
        """payload.block builds the nbkStructure the / menu makes —
        src arrives ws-relative, stores notebook-relative."""
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="runs/w.nbk",
                 payload={"block": {"kind": "structure",
                                    "src": "runs/data/1abc.pdb"}})
        assert r["ok"], r
        blk = self._read_doc(ctx, ws_id, "runs/w.nbk")["doc"]["content"][0]
        assert blk["type"] == "nbkStructure"
        assert blk["attrs"]["src"] == "data/1abc.pdb"
        assert blk["attrs"]["locked"] is True
        # a file outside the notebook dir keeps the ws-root form
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="runs/w.nbk",
                 payload={"block": {"kind": "structure",
                                    "src": "elsewhere/2xyz.pdb"}})
        blk = self._read_doc(ctx, ws_id, "runs/w.nbk")["doc"]["content"][1]
        assert blk["attrs"]["src"] == "/elsewhere/2xyz.pdb"
        # pdb_id only
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="runs/w.nbk",
                 payload={"block": {"kind": "structure",
                                    "pdb_id": "8VB1"}})
        blk = self._read_doc(ctx, ws_id, "runs/w.nbk")["doc"]["content"][2]
        assert blk["attrs"]["pdb_id"] == "8VB1"
        # neither src nor pdb_id → typed error
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="runs/w.nbk", payload={"block": {"kind": "structure"}})
        assert r["error"]["code"] == "bad_args"

    def test_block_specs_cover_the_slash_menu(self, ctx, ws_id):
        """Every interactive block the editor offers has a spec."""
        specs = [
            {"kind": "image", "src": "img.png", "alt": "gel"},
            {"kind": "file_table", "src": "data/reads.csv"},
            {"kind": "query", "sql": "SELECT 1", "sources": ["d.db"]},
            {"kind": "db_import",
             "sources": ["a.csv", {"path": "b.tsv", "table": "t2"}]},
            {"kind": "datasheet", "columns": ["Reagent", "µL"],
             "rows": [["buffer", "12.5"], ["enzyme", 1]]},
            {"kind": "calc", "calc": "dilution",
             "inputs": {"c1": 10, "v1": 5}},
            {"kind": "buffer", "recipe": "tbst", "vol_ml": 250},
            {"kind": "timer", "label": "incubate", "minutes": 30},
            {"kind": "sequence", "src": "seqs/gene.fasta"},
            {"kind": "entity", "src": "registry/aspirin.entity.json"},
            {"kind": "node_output", "path": "p.runbook",
             "node_id": "n1", "title": "hits"},
        ]
        want = ["nbkImage", "fileTable", "queryBlock", "dbImport",
                "datasheet", "calcBlock", "bufferBlock", "timerBlock",
                "sequenceBlock", "paragraph", "nbkNodeOutput"]
        for s in specs:
            r = call(ctx, "notebook_op", action="append", ws=ws_id,
                     path="w.nbk", payload={"block": s})
            assert r["ok"], (s, r)
        content = self._read_doc(ctx, ws_id)["doc"]["content"]
        assert [b["type"] for b in content] == want
        # spot-check the attrs each view actually reads
        assert content[2]["attrs"]["sql"] == "SELECT 1"
        assert content[2]["attrs"]["sources"] == ["d.db"]
        assert content[3]["attrs"]["sources"][1]["table"] == "t2"
        assert content[4]["attrs"]["columns"][1]["title"] == "µL"
        assert content[4]["attrs"]["rows"][1] == ["enzyme", "1"]
        assert content[5]["attrs"]["calc"] == "dilution"
        assert content[6]["attrs"]["recipe"] == "tbst"
        assert content[7]["attrs"]["totalSec"] == 1800
        assert content[7]["attrs"]["remaining"] == 1800
        # entity chip is inline — wrapped in a paragraph
        chip = content[9]["content"][0]
        assert chip["type"] == "entityChip"
        assert content[10]["attrs"]["node_id"] == "n1"
        assert content[10]["attrs"]["mode"] == "live"

    def test_block_columns_of_markdown(self, ctx, ws_id):
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="w.nbk",
                 payload={"block": {"kind": "columns",
                                    "columns": ["# left\n\ntext",
                                                "- a\n- b"]}})
        assert r["ok"], r
        cols = self._read_doc(ctx, ws_id)["doc"]["content"][0]
        assert cols["type"] == "nbkColumns"
        assert len(cols["content"]) == 2
        assert cols["content"][0]["type"] == "nbkColumn"
        assert cols["content"][1]["content"][0]["type"] == "bulletList"
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="w.nbk",
                 payload={"block": {"kind": "columns",
                                    "columns": ["only one"]}})
        assert r["error"]["code"] == "bad_args"

    def test_block_spec_forms_and_errors(self, ctx, ws_id):
        """{"block": ...} inside blocks[] and the bare {type: kind, ...}
        guess both land; raw nodes with attrs still pass verbatim."""
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="w.nbk",
                 payload={"blocks": [
                     {"block": {"kind": "image", "src": "a.png"}},
                     {"type": "nbkStructure", "src": "x.pdb"},
                     {"type": "nbkImage",
                      "attrs": {"src": "verbatim.png"}},
                     {"type": "text", "content": "tail"},
                 ]})
        assert r["ok"], r
        content = self._read_doc(ctx, ws_id)["doc"]["content"]
        assert [b["type"] for b in content] == [
            "nbkImage", "nbkStructure", "nbkImage", "paragraph"]
        # raw attrs pass through untouched — no src rewriting
        assert content[2]["attrs"] == {"src": "verbatim.png"}
        # unknown kind names the valid set
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="w.nbk",
                 payload={"block": {"kind": "hologram"}})
        assert r["error"]["code"] == "bad_args"
        assert "structure" in r["error"]["message"]
        # bad enum values name the enum
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="w.nbk",
                 payload={"block": {"kind": "calc", "calc": "alchemy"}})
        assert r["error"]["code"] == "bad_args"
        assert "dilution" in r["error"]["message"]
        r = call(ctx, "notebook_op", action="append", ws=ws_id,
                 path="w.nbk",
                 payload={"block": {"kind": "buffer",
                                    "recipe": "secret-sauce"}})
        assert "pbs1x" in r["error"]["message"]

    def test_read_digest_shows_custom_block_refs(self, ctx, ws_id):
        call(ctx, "notebook_op", action="append", ws=ws_id,
             path="w.nbk",
             payload={"blocks": [
                 {"block": {"kind": "structure", "pdb_id": "8VB1"}},
                 {"block": {"kind": "query",
                            "sql": "SELECT * FROM hits"}}]})
        r = call(ctx, "notebook_op", action="read", ws=ws_id,
                 path="w.nbk")
        blocks = r["result"]["blocks"]
        assert blocks[0]["custom"] is True
        assert blocks[0]["ref"] == "8VB1"
        assert blocks[1]["ref"] == "SELECT * FROM hits"


class TestStudioControl:
    def test_command_suspends_as_pending(self, ctx):
        """Every action returns a Pending the loop awaits — the event
        payload (action/target/payload) rides display verbatim."""
        from app.agent.tools.base import Pending
        p = call(ctx, "studio_control", action="open", target="settings",
                 payload={"section": "appearance"})
        assert isinstance(p, Pending) and p.kind == "studio"
        assert p.display["action"] == "open"
        assert p.display["target"] == "settings"
        assert p.display["payload"] == {"section": "appearance"}
        assert p.owner == ctx.user_id

    def test_call_action_accepted(self, ctx):
        """the domain escape hatch — ngl surfaces take {op, ...} ops"""
        from app.agent.tools.base import Pending
        ctx.supports_vision = True  # snapshot gates on the model spec
        p = call(ctx, "studio_control", action="call",
                 target="ngl:v1", payload={"op": "snapshot"})
        assert isinstance(p, Pending)
        assert p.display["payload"]["op"] == "snapshot"

    def test_call_target_lifted_from_payload(self, ctx):
        """models stuff the target inside payload — the tool lifts it
        out instead of bouncing 'call needs a target'"""
        from app.agent.tools.base import Pending
        ctx.supports_vision = True
        p = call(ctx, "studio_control", action="call",
                 payload={"op": "rock",
                          "target": "ngl:testing.runbook#n1"})
        assert isinstance(p, Pending)
        assert p.display["target"] == "ngl:testing.runbook#n1"
        assert "target" not in p.display["payload"]

    def test_unknown_action(self, ctx):
        r = call(ctx, "studio_control", action="teleport")
        assert r["error"]["code"] == "unknown_action"


class TestAgentOp:
    def test_todo_batch_validates_before_writing(self, ctx):
        from app.agent.gate import call_class, decide
        payload = {"add": ["read", {"text": "filter"}]}
        args = {"action": "todo", "payload": payload}
        assert call_class("agent_op", args) == "mutate"
        assert decide({"permission_mode": "scribe"}, "agent_op", args).decision == "deny"
        r = call(ctx, "agent_op", **args)
        assert r["ok"] and [i["text"] for i in r["result"]] == ["read", "filter"]
        bad = call(ctx, "agent_op", action="todo", payload={"add": ["normalize", {}]})
        assert not bad["ok"]
        items = call(ctx, "agent_op", action="todo", payload={})["result"]
        assert len(items) == 2

    def test_todo_unknown_payload_and_missing_ids_fail(self, ctx):
        for payload in ({"items": ["read"]}, {"action": "done", "id": "missing"},
                        {"action": "start", "id": "missing"},
                        {"action": "reopen", "id": "missing"},
                        {"action": "list", "add": ["read"]}):
            assert not call(ctx, "agent_op", action="todo", payload=payload)["ok"]
        assert call(ctx, "agent_op", action="todo", payload={})["result"] == []

    def test_todo_cycle(self, ctx):
        r = call(ctx, "agent_op", action="todo",
                 payload={"action": "add", "text": "qc the bam"})
        assert r["ok"]
        tid = r["result"]["id"]

        r = call(ctx, "agent_op", action="todo", payload={"action": "list"})
        assert r["result"][0]["text"] == "qc the bam"

        call(ctx, "agent_op", action="todo",
             payload={"action": "done", "id": tid})
        r = call(ctx, "agent_op", action="todo", payload={"action": "list"})
        assert r["result"][0]["done"]

    def test_todo_verb_aliases_do_not_fall_back_to_list(self, ctx):
        """Models send op/operation/type or a bare {text}; reading only
        `action` turned those adds into a silent empty `list`."""
        for payload in ({"op": "add", "text": "a"},
                        {"operation": "create", "content": "b"},
                        {"text": "c"}):
            r = call(ctx, "agent_op", action="todo", payload=payload)
            assert r["ok"] and r["result"]["id"], payload
        r = call(ctx, "agent_op", action="todo", payload={"op": "list"})
        assert [i["text"] for i in r["result"]] == ["a", "b", "c"]
        tid = r["result"][0]["id"]
        call(ctx, "agent_op", action="todo",
             payload={"op": "start", "id": tid})
        r = call(ctx, "agent_op", action="todo", payload={})
        assert r["result"][0]["status"] == "running"

    def test_notify_publishes(self, ctx, bus):
        call(ctx, "agent_op", action="notify",
             payload={"text": "run finished"})
        # notify now lands in the notification center — the row is the
        # truth, notification.upsert on the bus is the live signal
        assert bus.of_type("agent.notify") == []
        up = bus.of_type("notification.upsert")
        assert up and up[0]["kind"] == "agent"
        assert up[0]["body"] == "run finished"
        row = ctx.store.get_notification(up[0]["id"])
        assert row and row["title"] == "Agent"

    def test_wait_sleeps_and_reports(self, ctx):
        t0 = time.monotonic()
        r = call(ctx, "agent_op", action="wait",
                 payload={"seconds": 1.2, "reason": "poll the job"})
        assert r["ok"], r
        assert 1.0 <= r["result"]["waited_s"] <= 2.0
        assert time.monotonic() - t0 >= 1.1
        assert "woke_early" not in r["result"]

    def test_wait_needs_seconds(self, ctx):
        r = call(ctx, "agent_op", action="wait", payload={})
        assert r["error"]["code"] == "bad_args"
        assert "cron" in r["error"]["message"]   # steers long waits right

    def test_wait_wakes_early_on_new_user_message(self, ctx):
        """The poll ends the moment the human speaks — a held-open
        wait must never swallow a steer."""
        sess = ctx.store.create_agent_session(title="t")
        ctx.session_id = sess["id"]
        ctx.store.append_agent_message(sess["id"], "user", "go")
        woke = threading.Event()

        def send_mid_wait():
            time.sleep(0.6)
            ctx.store.append_agent_message(
                sess["id"], "user", "stop — actually do Y")
            woke.set()

        t0 = time.monotonic()
        th = threading.Thread(target=send_mid_wait)
        th.start()
        r = call(ctx, "agent_op", action="wait", payload={"seconds": 30})
        th.join()
        assert r["ok"]
        assert r["result"]["woke_early"] == "new user message — answer it"
        assert time.monotonic() - t0 < 5     # didn't sleep the 30s out

    def test_wait_progress_notes(self, ctx):
        """ctx.progress is the countdown channel — the tool card's
        'waiting — Ns left' line rides it."""
        notes = []
        ctx.progress = notes.append
        call(ctx, "agent_op", action="wait", payload={"seconds": 1.5})
        assert notes and any("waiting" in n for n in notes)

    def test_wait_is_read_class(self):
        """polling must not trip the permission gate — a read, like
        every other op that changes nothing."""
        from app.agent.tools.base import op_class
        assert op_class("agent_op", "wait") == "read"


class TestEnvelope:
    def test_unknown_tool(self, ctx):
        r = dispatch(ctx, "no_such_tool", {})
        assert r["error"]["code"] == "unknown_tool"
        assert "file_op" in r["error"]["message"]


class TestAskUser:
    def test_question_aliases_accepted(self, ctx):
        """small models send query/prompt/text — take the alias
        rather than failing the turn on a rename"""
        ctx.pending_ask = lambda p: p
        for key in ("question", "query", "prompt", "text"):
            r = call(ctx, "ask_user", **{key: "which file?"})
            assert r.display["question"] == "which file?"
            assert r.kind == "question"

    def test_missing_question_echoes_schema_and_got_keys(self, ctx):
        r = call(ctx, "ask_user", not_a_key="x")
        assert r["error"]["code"] == "bad_args"
        assert "question" in r["error"]["message"]
        assert "not_a_key" in r["error"]["message"]  # model sees what it sent


class TestToolSchemas:
    def test_archmage_hides_ask_user(self):
        """Autonomy mode must not offer a human-blocking tool — the
        gate denies it too, but the schema shouldn't invite the call."""
        from app.agent.tools import tool_schemas
        arch = {t["function"]["name"]
                for t in tool_schemas({"permission_mode": "archmage"})}
        adept = {t["function"]["name"]
                 for t in tool_schemas({"permission_mode": "adept"})}
        assert "ask_user" not in arch
        assert "ask_user" in adept


class TestRunbookEnvHint:
    """A run that dies on a missing module is an environment gap — the
    status result tells the model to report it and stop, not to install
    packages or open a terminal (the live transcript went to a shell)."""

    FAILED = {
        "state": "failed",
        "nodes": [
            {"node_id": "n1", "status": "completed", "error": None},
            {"node_id": "n2", "status": "failed", "error": {
                "stderr_tail": "Traceback...\nModuleNotFoundError: "
                               "No module named 'rdkit'\n"}},
            {"node_id": "n3", "status": "failed", "error": {
                "stderr_tail": "ImportError: cannot import name 'x'"}},
        ],
    }

    def _status(self, ctx, payload):
        from types import SimpleNamespace
        ctx.orch = SimpleNamespace(status=lambda run_id: payload)
        return call(ctx, "runbook_op", action="status", run="run_x")

    def test_missing_module_adds_a_report_dont_repair_hint(self, ctx):
        r = self._status(ctx, self.FAILED)
        assert r["ok"]
        h = r["result"]["hint"]
        assert "n2 (missing module 'rdkit')" in h and "n3" in h
        assert "n1" not in h                       # completed node
        assert "terminal" in h and "stop" in h.lower()
        assert r["result"]["state"] == "failed"    # status itself intact

    def test_ordinary_failures_get_no_hint(self, ctx):
        r = self._status(ctx, {"state": "failed", "nodes": [
            {"node_id": "n1", "status": "failed", "error": {
                "stderr_tail": "ZeroDivisionError: division by zero"}}]})
        assert "hint" not in r["result"]

    def test_healthy_runs_are_untouched(self, ctx):
        r = self._status(ctx, {"state": "completed", "nodes": [
            {"node_id": "n1", "status": "completed", "error": None}]})
        assert "hint" not in r["result"]
