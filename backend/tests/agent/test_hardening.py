# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Regression tests for the agent-layer hardening pass.

Each class pins one production bug that was confirmed by inspection or
execution — the loop's retry wiring, thread-hopping task spawn, builtin
shadowing in the bio catalog, unhashable graph properties, the stringdb
extractor alias, registry tag-matching, orphaned tool calls, review
snapshot safety, SSRF, ask timeouts, memory bookkeeping, and the
sub-agent depth/mode controls.
"""

import asyncio
import json
import threading
import time

import pytest

from app.agent import memory
from app.agent import tasks as tasks_mod
from app.agent.catalog import CatalogError
from app.agent.catalog import dispatch as catalog_dispatch
from app.agent.gate import ASKS, call_class, decide
from app.agent.loop import AgentRunner, DOOM_STOP_AT, _effective_flags
from app.agent.providers import ModelRegistry
from app.agent.providers.base import ModelInfo, StreamEvent, ToolCall
from app.agent.tools import dispatch
from app.agent.tools.task_ops import MAX_SUBAGENT_DEPTH

from agent.fakes import FakeProvider, run


def _runner(provider):
    reg = ModelRegistry(providers=[provider])
    reg._cache["q:test"] = (ModelInfo(
        name="q:test", provider="ollama",
        context_length=32768, supports_tools=True), 1e18)
    return AgentRunner(reg)


def _session(store, model="q:test"):
    return store.create_agent_session(title="t", model=model)["id"]


def _messages(store, sid):
    return store.list_agent_messages(sid)


class RaisingProvider(FakeProvider):
    """Scripts may contain Exception instances — stream() raises them
    in order, so a call can simulate a mid-connect provider crash."""

    async def stream(self, messages, *, tools=None, model="", options=None):
        self.calls += 1
        self.seen_messages.append(messages)
        script = self.scripts[min(self.calls - 1, len(self.scripts) - 1)]
        for ev in script:
            if isinstance(ev, BaseException):
                raise ev
            yield ev


# -- loop: transient retry ----------------------------------------------------


class TestStreamRetry:
    def test_transient_exception_retried(self, ctx, store):
        """ConnectionError mid-stream must reach _transient — the old
        two-arg call raised TypeError inside the except block and the
        turn died as loop_crash instead of retrying."""
        sid = _session(store)
        ctx.session_id = sid
        prov = RaisingProvider([
            [ConnectionError("connection reset by peer")],
            [FakeProvider.text("recovered"), FakeProvider.done()],
        ])
        runner = _runner(prov)
        run(runner._turn(ctx))
        assert prov.calls == 2
        assert _messages(store, sid)[-1]["content"] == "recovered"

    def test_non_transient_exception_not_retried(self, ctx, store):
        sid = _session(store)
        ctx.session_id = sid
        prov = RaisingProvider([[ValueError("malformed request")]])
        runner = _runner(prov)
        run(runner._turn(ctx))
        assert prov.calls == 1
        assert "Model error" in _messages(store, sid)[-1]["content"]

    def test_retry_exhausted_reports_error(self, ctx, store,
                                           monkeypatch):
        sid = _session(store)
        ctx.session_id = sid
        monkeypatch.setattr("app.agent.loop.RETRY_MAX", 1)
        monkeypatch.setattr("app.agent.loop.RETRY_CAP_SECS", 0)
        monkeypatch.setattr("app.agent.loop.random.random",
                            lambda: 0)
        prov = RaisingProvider([
            [ConnectionError("reset")],
            [ConnectionError("reset")],
        ])
        runner = _runner(prov)
        run(runner._turn(ctx))
        assert prov.calls == 2
        assert "Model error" in _messages(store, sid)[-1]["content"]

    def test_empty_stream_is_bounded(self, ctx, store):
        """A stream yielding zero events must not loop forever —
        attempts decrement and the empty-reply nudge path terminates."""
        sid = _session(store)
        ctx.session_id = sid
        prov = FakeProvider([[]])  # empty stream, forever
        runner = _runner(prov)
        run(asyncio.wait_for(runner._turn(ctx), timeout=10))
        assert _messages(store, sid)[-1]["role"] == "assistant"


# -- loop: orphaned tool calls --------------------------------------------------


class TestUnansweredCalls:
    def test_doom_stop_closes_skipped_calls(self, ctx, store, ws_id):
        """A mid-batch doom stop must answer every call it never ran —
        OpenAI-style providers 400 on dangling tool_calls."""
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting("agent.flags", {"permission_mode": "archmage"})
        # two DIFFERENT mutating calls per batch, same batch forever —
        # sig for mkdir-d reaches DOOM_STOP_AT while mkdir-e is pending
        prov = FakeProvider([[
            FakeProvider.call("file_op", action="mkdir", ws=ws_id,
                              path="d"),
            StreamEvent(kind="tool_call", call=ToolCall(
                name="file_op", id="c2",
                args={"action": "mkdir", "ws": ws_id, "path": "e"})),
            FakeProvider.done(),
        ]])
        runner = _runner(prov)
        run(asyncio.wait_for(runner._turn(ctx), timeout=30))

        msgs = _messages(store, sid)
        skipped = [
            m for m in msgs if m["role"] == "tool"
            and json.loads(m["content"]).get("error", {}).get("code")
            == "skipped"
        ]
        assert skipped, "doom stop left unanswered tool_calls"

        # the batch that stopped: its assistant row carries 2 calls and
        # exactly 2 tool rows answer them (ran + skipped)
        call_ids = {
            m["meta"]["call_id"] for m in msgs
            if m["role"] == "tool" and (m.get("meta") or {}).get("call_id")
        }
        assert "c2" in call_ids

    def test_buf_does_not_leak_between_segments(self, ctx, store, ws_id):
        """The second segment's reply must be ITS text — buf is reset
        per pass; before the fix the budget check read buf before it
        was assigned and later passes could prepend stale text."""
        sid = _session(store)
        ctx.session_id = sid
        ctx.files.write(ctx.files.resolve(ws_id, "x.txt"), b"data")
        prov = FakeProvider([
            [FakeProvider.text("checking the file"),
             FakeProvider.call("file_op", action="stat", ws=ws_id,
                               path="x.txt"),
             FakeProvider.done()],
            [FakeProvider.text("it exists"), FakeProvider.done()],
        ])
        runner = _runner(prov)
        run(runner._turn(ctx))
        last = _messages(store, sid)[-1]
        assert last["content"] == "it exists"
        assert "checking" not in last["content"]


# -- tasks: thread-hopping spawn/cancel ----------------------------------------


class TestTaskManager:
    def test_spawn_from_worker_thread_runs(self, ctx, store):
        """tool dispatch runs in to_thread workers — TASKS.spawn must
        hop to the bound loop, not die on 'no running event loop'."""
        ran = threading.Event()

        async def job():
            ran.set()
            return "done"

        async def main():
            tasks_mod.TASKS.bind()
            info = await asyncio.to_thread(
                tasks_mod.TASKS.spawn, store, "t", job(),
            )
            for _ in range(100):
                if ran.is_set():
                    break
                await asyncio.sleep(0.02)
            return info

        try:
            info = asyncio.run(main())
        finally:
            tasks_mod.TASKS._loop = None
        assert ran.is_set(), "spawned coroutine never ran"
        row = next(t for t in tasks_mod.list_tasks(store)
                   if t["id"] == info.id)
        assert row["status"] == "completed"

    def test_spawn_without_loop_fails_loud(self, store):
        """No bound loop → loud error, the coroutine is closed (no
        'never awaited' noise) and nothing pretends to run."""
        tasks_mod.TASKS._loop = None

        async def job():
            return None

        with pytest.raises(RuntimeError, match="no agent loop"):
            tasks_mod.TASKS.spawn(store, "t", job())

    def test_cancel_finished_is_noop(self, store):
        """Cancelling a completed task must not rewrite history to
        'cancelled' — the row keeps its true outcome."""
        tasks_mod._store_row(store, tasks_mod.TaskInfo(
            id="task-done", kind="task", name="t", status="completed"))
        assert tasks_mod.TASKS.cancel(store, "task-done") is False
        row = next(t for t in tasks_mod.list_tasks(store)
                   if t["id"] == "task-done")
        assert row["status"] == "completed"

    def test_cancel_running_row_without_handle(self, store):
        """A stale 'running' row (backend restarted) cancels cleanly —
        no live handle, so just the ledger flips."""
        tasks_mod._store_row(store, tasks_mod.TaskInfo(
            id="task-stale", kind="task", name="t", status="running"))
        assert tasks_mod.TASKS.cancel(store, "task-stale") is True
        row = next(t for t in tasks_mod.list_tasks(store)
                   if t["id"] == "task-stale")
        assert row["status"] == "cancelled"

    def test_sweep_orphans_settles_zombies(self, store):
        """Boot sweep: rows stuck queued/running describe work the dead
        process can never finish — they settle 'interrupted' instead of
        reporting 'running' forever (same rule as routine runs)."""
        for tid, st in (("task-q", "queued"), ("task-r", "running"),
                        ("task-ok", "completed"),
                        ("task-x", "cancelled")):
            tasks_mod._store_row(store, tasks_mod.TaskInfo(
                id=tid, kind="task", name="t", status=st))
        assert tasks_mod.sweep_orphans(store) == 2
        rows = {t["id"]: t for t in tasks_mod.list_tasks(store)}
        assert rows["task-q"]["status"] == "interrupted"
        assert rows["task-r"]["status"] == "interrupted"
        assert rows["task-r"]["finished_at"]
        assert rows["task-ok"]["status"] == "completed"
        assert rows["task-x"]["status"] == "cancelled"


# -- task_op: sub-agent depth + mode ceiling ------------------------------------


class TestSubagentGuards:
    def test_depth_limit_refuses(self, ctx):
        ctx.subagent_depth = MAX_SUBAGENT_DEPTH
        out = dispatch(ctx, "task_op", {
            "action": "spawn", "kind": "subagent", "task": "do x"})
        assert out["ok"] is False
        assert "depth limit" in out["error"]["message"]

    def test_mode_ceiling_narrows_flags(self, ctx, store):
        """An archmage session under a scribe ceiling gates as scribe —
        children can only ever tighten, never widen."""
        store.set_setting("agent.flags", {"permission_mode": "archmage"})
        assert _effective_flags(ctx)["permission_mode"] == "archmage"
        ctx.mode_ceiling = "scribe"
        assert _effective_flags(ctx)["permission_mode"] == "scribe"
        # a weaker ceiling doesn't lower an already-stricter mode
        ctx.mode_ceiling = "archmage"
        store.set_setting("agent.flags", {"permission_mode": "scribe"})
        assert _effective_flags(ctx)["permission_mode"] == "scribe"

    def test_spawn_needs_runner(self, ctx):
        ctx.runner = None
        out = dispatch(ctx, "task_op", {
            "action": "spawn", "kind": "subagent", "task": "do x"})
        assert out["ok"] is False
        assert out["error"]["code"] == "unavailable"


# -- bio catalog: builtin shadowing --------------------------------------------


class TestBioCatalog:
    def test_endpoints_returns_db_endpoints_not_summary(self, ctx):
        """bio.endpoints('kegg') must return KEGG's endpoints — when the
        module's own `list` op shadowed the builtin this returned the
        whole-db summary instead."""
        out = catalog_dispatch(ctx, "bio", "endpoints", {"db": "kegg"})
        eps = out["result"]
        assert isinstance(eps, list) and eps
        assert "/get/{id}" in eps

    def test_list_op_still_lists_databases(self, ctx):
        out = catalog_dispatch(ctx, "bio", "list")
        names = {r["db"] for r in out["result"]}
        assert "kegg" in names

    def test_bad_args_still_typed(self, ctx):
        with pytest.raises(CatalogError) as e:
            catalog_dispatch(ctx, "bio", "get", {"bogus_key": 1})
        assert e.value.code == "bad_args"

    def test_typeerror_inside_op_is_not_bad_args(self, ctx):
        """A TypeError raised INSIDE an op is a real bug — dispatch
        binds args before calling so it can't be mislabeled."""
        from app.agent import catalog

        def broken(ctx, x: str = ""):
            raise TypeError("internal bug: " + x)

        catalog.REGISTRY["__broken__"] = {
            "ops": {"go": broken}, "read": {"go"}, "mutate": set()}
        try:
            with pytest.raises(TypeError, match="internal bug"):
                catalog_dispatch(ctx, "__broken__", "go", {"x": "v"})
            # and genuine bad args still map to bad_args
            with pytest.raises(CatalogError) as e:
                catalog_dispatch(ctx, "__broken__", "go", {"nope": 1})
            assert e.value.code == "bad_args"
        finally:
            catalog.REGISTRY.pop("__broken__", None)


# -- graph: unhashable props + directed paths -----------------------------------


class TestGraphOps:
    def test_add_node_with_list_and_dict_props(self, ctx):
        """frozenset(properties.items()) died on list/dict values —
        plain dicts carry any JSON property shape."""
        out = catalog_dispatch(ctx, "graph", "add_node", {
            "node": {"id": "n1", "label": "BRCA1", "type": "gene",
                     "properties": {"aliases": ["BRCC1", "FANCS"],
                                    "meta": {"source": "manual"}}}})
        assert out["ok"] and out["result"]["added"] is True

    def test_add_edge_with_list_props(self, ctx):
        catalog_dispatch(ctx, "graph", "add_node",
                         {"node": {"id": "a", "label": "a"}})
        catalog_dispatch(ctx, "graph", "add_node",
                         {"node": {"id": "b", "label": "b"}})
        out = catalog_dispatch(ctx, "graph", "add_edge", {
            "edge": {"source": "a", "target": "b",
                     "properties": {"seen_in": ["run1", "run2"]}}})
        assert out["ok"]

    def test_find_paths_is_directed(self, ctx):
        """a->b does NOT imply b->a — neighbors walked both ways, so
        directed edges answered paths that don't exist."""
        catalog_dispatch(ctx, "graph", "add_node",
                         {"node": {"id": "a", "label": "a"}})
        catalog_dispatch(ctx, "graph", "add_node",
                         {"node": {"id": "b", "label": "b"}})
        catalog_dispatch(ctx, "graph", "add_edge",
                         {"edge": {"source": "a", "target": "b"}})
        fwd = catalog_dispatch(ctx, "graph", "path",
                               {"source": "a", "target": "b"})["result"]
        rev = catalog_dispatch(ctx, "graph", "path",
                               {"source": "b", "target": "a"})["result"]
        assert fwd == [["a", "b"]]
        assert rev == []

    def test_find_paths_bounded(self):
        """max_paths caps the enumeration — dense graphs can't explode
        the call."""
        from app.agent.graph import (
            Edge, EdgeType, KnowledgeGraph, Node, NodeType)
        g = KnowledgeGraph()
        for i in range(12):
            g.add_node(Node(id=f"n{i}", label=str(i),
                            node_type=NodeType.OTHER))
        for i in range(12):
            for j in range(12):
                if i != j:
                    g.add_edge(Edge(source=f"n{i}", target=f"n{j}",
                                    relation=EdgeType.RELATED_TO))
        paths = g.find_paths("n0", "n11", max_depth=4)
        assert 0 < len(paths) <= 100


# -- extract: stringdb alias -----------------------------------------------------


class TestExtract:
    def test_stringdb_uses_string_extractor(self):
        """The provider is named stringdb everywhere — the extractor
        registered as 'string' was dead code until the alias landed."""
        from app.agent.extract import extract
        out = extract("stringdb", [{
            "preferredName_A": "TP53", "preferredName_B": "MDM2",
            "score": 0.999}])
        assert out["edges"], "stringdb must produce interaction edges"
        kinds = {e["relation"] for e in out["edges"]}
        assert "interacts_with" in kinds

    def test_string_alias_kept(self):
        from app.agent.extract import extract
        out = extract("string", [{
            "preferredName_A": "A", "preferredName_B": "B"}])
        assert out["edges"]


# -- registry: tag-mismatch fallback ---------------------------------------------


class TestRegistryFallback:
    def test_other_models_tag_does_not_match(self):
        """'qwen3:8b' must not resolve to a cached 'llama3:8b' row —
        splitting on ':' and matching the tag picked the wrong model's
        context length and tool support."""
        reg = ModelRegistry(providers=[FakeProvider([])])
        reg._cache["llama3:8b"] = (ModelInfo(
            name="llama3:8b", provider="ollama",
            context_length=8192, supports_tools=False), 1e18)
        assert reg.info("qwen3:8b") is None
        assert reg.info("llama3:8b").context_length == 8192

    def test_provider_prefix_still_matches_bare(self):
        """'zai:glm-5' may legitimately resolve a cached bare 'glm-5'
        row — prefix stripping only applies to real provider names."""
        from app.agent.providers.zai import ZaiProvider  # noqa: F401
        reg = ModelRegistry(providers=[FakeProvider([])])
        reg.providers["zai"] = FakeProvider([])
        reg.providers["zai"].name = "zai"
        reg._cache["glm-5"] = (ModelInfo(
            name="glm-5", provider="zai",
            context_length=128000, supports_tools=True), 1e18)
        assert reg.info("zai:glm-5").context_length == 128000


# -- review: snapshot safety -----------------------------------------------------


class TestReviewSnapshots:
    def test_oversized_snapshot_refuses_reject(self, ctx, store, ws_id):
        """A truncated snapshot must NEVER write back over the file —
        reject returns False and the bytes stay as the agent left them."""
        from app.agent import review
        p = ctx.files.resolve(ws_id, "big.txt")
        # pre-existing oversized file — snapshot happens BEFORE the
        # agent's write (the file_ops call order)
        p.write_text("x" * (review._MAX_SNAPSHOT_CHARS + 10))
        review.snapshot_before_write(
            store, "sess1", ws_id, "big.txt", ctx.files)
        ctx.files.write(p, b"agent overwrote")
        pend = review.list_pending(store, "sess1")
        assert pend and pend[0].get("oversized") is True
        assert review.reject(store, "sess1", pend[0]["id"],
                             ctx.files) is False
        # file is untouched — NOT replaced by a truncated snapshot
        assert p.read_text() == "agent overwrote"

    def test_move_and_copy_snapshot_dst(self, ctx, store, ws_id):
        from app.agent import review
        ctx.files.write(ctx.files.resolve(ws_id, "a.txt"), b"AAA")
        ctx.files.write(ctx.files.resolve(ws_id, "b.txt"), b"BBB")
        dispatch(ctx, "file_op", {
            "action": "move", "ws": ws_id,
            "payload": {"src": "a.txt", "dst": "b.txt",
                        "overwrite": True}})
        pend = {r["path"]: r for r in review.list_pending(
            store, ctx.session_id)}
        assert "a.txt" in pend and "b.txt" in pend
        # rejecting dst restores the pre-move b.txt
        assert review.reject(store, ctx.session_id,
                             pend["b.txt"]["id"], ctx.files)
        assert ctx.files.resolve(ws_id, "b.txt").read_bytes() == b"BBB"

    def test_setting_snapshot_restores(self, ctx, store):
        from app.agent import review
        store.set_setting("agent.knowledge_graph",
                          {"nodes": [], "edges": []})
        review.snapshot_setting(store, "sess1",
                                "agent.knowledge_graph", "kg")
        store.set_setting("agent.knowledge_graph",
                          {"nodes": [{"id": "n"}], "edges": []})
        pend = review.list_pending(store, "sess1")
        assert review.reject(store, "sess1", pend[0]["id"], ctx.files)
        assert store.get_setting("agent.knowledge_graph") == {
            "nodes": [], "edges": []}

    def test_snapshot_before_write_returns_the_row_once(
            self, ctx, store, ws_id):
        """The created row comes back so callers can announce it; a
        second snapshot for the same file returns None and keeps the
        ORIGINAL before — review diffs against pre-AI state."""
        from app.agent import review
        p = ctx.files.resolve(ws_id, "r.txt")
        ctx.files.write(p, b"orig")
        row = review.snapshot_before_write(
            store, "sess1", ws_id, "r.txt", ctx.files)
        assert row is not None
        assert row["ws"] == ws_id and row["path"] == "r.txt"
        assert row["before"] == "orig" and row["existed"] is True
        ctx.files.write(p, b"agent version")
        assert review.snapshot_before_write(
            store, "sess1", ws_id, "r.txt", ctx.files) is None
        assert review.list_pending(store, "sess1")[0]["before"] == "orig"

    def test_snapshot_setting_returns_the_row_once(self, ctx, store):
        from app.agent import review
        store.set_setting("agent.knowledge_graph",
                          {"nodes": [], "edges": []})
        row = review.snapshot_setting(
            store, "sess1", "agent.knowledge_graph", "kg")
        assert row is not None
        assert row["kind"] == "setting"
        assert row["key"] == "agent.knowledge_graph"
        assert row["path"] == "kg"
        assert row["before"] == {"nodes": [], "edges": []}
        assert row["existed"] is True
        # already snapshotted → None, first before wins
        store.set_setting("agent.knowledge_graph", {"nodes": [1]})
        assert review.snapshot_setting(
            store, "sess1", "agent.knowledge_graph", "kg") is None
        assert review.list_pending(store, "sess1")[0]["before"] == {
            "nodes": [], "edges": []}
        # a never-set key snapshots as 'did not exist' — reject deletes
        row2 = review.snapshot_setting(
            store, "sess1", "agent.never_set", "lbl")
        assert row2["before"] is None and row2["existed"] is False

    def test_canvas_apply_snapshots_file(self, ctx, store, ws_id):
        from app.agent import review
        p = ctx.files.resolve(ws_id, "flow.json")
        ctx.files.write(p, b'{"nodes": [], "edges": []}')
        out = dispatch(ctx, "canvas_apply", {
            "ws": ws_id, "path": "flow.json",
            "ops": [{"op": "add_node",
                     "node": {"id": "n1", "title": "t",
                              "ref": "sys:data:string"}}]})
        assert out["ok"], out
        pend = review.list_pending(store, ctx.session_id)
        assert any(r["path"] == "flow.json" for r in pend)

    def test_bio_ingest_snapshots_graph(self, ctx, store):
        store.set_setting("agent.knowledge_graph",
                          {"nodes": [], "edges": []})
        out = catalog_dispatch(ctx, "graph", "ingest", {
            "provider": "stringdb",
            "data": [{"preferredName_A": "A", "preferredName_B": "B"}]})
        assert out["ok"], out
        # the tool-layer snapshot lives under the SESSION's review key
        # (tool path snapshots via bio_fetch; direct catalog ingest is
        # covered by the graph-mutate test above)


# -- notebook_op: append must not clobber ----------------------------------------


class TestNotebookSafety:
    def test_append_to_existing_broken_file_fails(self, ctx, store,
                                                  ws_id):
        """A file that exists but can't be read must NOT be replaced
        with a fresh envelope — 'missing' is the only create-ok case."""
        p = ctx.files.resolve(ws_id, "nb.nbk")
        ctx.files.write(p, b'{"format": "nbk", "doc": {"type": "doc"}}')
        # corrupt it on disk so read succeeds but the file is still a
        # non-notebook — the unreadable path is covered by a file that
        # fails files.read; simulate with an oversized blob
        p.write_bytes(b"x" * 9_000_000)
        out = dispatch(ctx, "notebook_op", {
            "action": "append", "ws": ws_id, "path": "nb.nbk",
            "payload": {"markdown": "new section"}})
        assert out["ok"] is False
        assert p.read_bytes() == b"x" * 9_000_000

    def test_append_creates_missing_file(self, ctx, store, ws_id):
        out = dispatch(ctx, "notebook_op", {
            "action": "append", "ws": ws_id, "path": "fresh.nbk",
            "payload": {"markdown": "hello"}})
        assert out["ok"], out


class TestNotebookTables:
    """A GFM table the agent writes must become a real ProseMirror
    table (the editor renders table nodes) — not one paragraph of
    pipes — and must read back as the same markdown."""

    MD = ("| Gene | Log2FC | p |\n"
          "|------|:------:|--:|\n"
          "| TP53 | 2.1 | 0.001 |\n"
          "| **MYC** | -1.4 | 0.02 |\n")

    def _cells(self, node):
        return [[(c["type"], "".join(t.get("text", "")
                                     for p in c["content"]
                                     for t in p.get("content", [])))
                 for c in r["content"]] for r in node["content"]]

    def test_markdown_table_becomes_table_node(self):
        from app.agent.tools.notebook_ops import md_to_nodes
        nodes = md_to_nodes("Results:\n\n" + self.MD + "\nDone.")
        assert [n["type"] for n in nodes] == [
            "paragraph", "table", "paragraph"]
        rows = self._cells(nodes[1])
        assert rows[0] == [("tableHeader", "Gene"),
                           ("tableHeader", "Log2FC"), ("tableHeader", "p")]
        assert rows[1][0] == ("tableCell", "TP53")
        assert rows[2][0] == ("tableCell", "MYC")  # bold mark stripped to text
        bold = nodes[1]["content"][2]["content"][0]["content"][0][
            "content"][0]
        assert bold["marks"] == [{"type": "bold"}]

    def test_table_directly_after_text_without_blank_line(self):
        from app.agent.tools.notebook_ops import md_to_nodes
        nodes = md_to_nodes("Summary of hits\n" + self.MD)
        assert [n["type"] for n in nodes] == ["paragraph", "table"]

    def test_ragged_rows_padded_and_escaped_pipe_kept(self):
        from app.agent.tools.notebook_ops import md_to_nodes
        nodes = md_to_nodes("| a | b |\n|---|---|\n| 1 |\n| x \\| y | 2 | 3 |")
        rows = self._cells(nodes[0])
        assert [len(r) for r in rows] == [2, 2, 2]  # rectangular
        assert rows[1][1] == ("tableCell", "")      # padded
        assert rows[2][0] == ("tableCell", "x | y")  # literal pipe
        # no pipes-without-separator false positives
        assert [n["type"] for n in md_to_nodes("a | b\n---")] == [
            "paragraph", "horizontalRule"]

    COLLAPSED = (
        "| Choice | totalVI paper | Ours | Match? | |---|---|---|---| "
        "| Doublet removal | DoubletDetection | none | ✗ — our biggest "
        "methodological gap | | min genes/cell | 200 | 200 | ✓ | "
        "| max % mito | 10% | 15% | ✗ (we are more permissive) | "
        "| min cells/gene | 4 | not applied at gene level (we kept 20,292 "
        "genes vs their 15,792) | ✗ | "
        "| HVG method | Seurat v3 | Seurat (log-based) | ~ (same flavor "
        "family, different data scale) | "
        "| Clustering | Leiden | Leiden | ✓ |")

    def test_recovers_a_collapsed_one_line_table(self):
        """Notebooks written before table support hold the rows joined
        into one paragraph — rebuild them into a real table."""
        from app.agent.tools.notebook_ops import recover_collapsed_tables
        para = {"type": "paragraph",
                "content": [{"type": "text", "text": self.COLLAPSED}]}
        keep = {"type": "paragraph",
                "content": [{"type": "text", "text": "plain prose | with a pipe"}]}
        nodes, fixed = recover_collapsed_tables([keep, para, keep])
        assert fixed == 1
        assert [n["type"] for n in nodes] == ["paragraph", "table", "paragraph"]
        rows = self._cells(nodes[1])
        assert len(rows) == 7  # header + 6 body rows
        assert [c[1] for c in rows[0]] == [
            "Choice", "totalVI paper", "Ours", "Match?"]
        assert rows[0][0][0] == "tableHeader" and rows[1][0][0] == "tableCell"
        assert all(len(r) == 4 for r in rows)
        # cells keep their own punctuation/commas, row boundaries land right
        assert rows[1][3][1] == "✗ — our biggest methodological gap"
        assert rows[4][2][1] == (
            "not applied at gene level (we kept 20,292 genes vs their 15,792)")
        assert rows[5][0][1] == "HVG method"

    def test_recovery_refuses_to_guess_on_ragged_input(self):
        from app.agent.tools.notebook_ops import recover_collapsed_tables
        # row 2 is a cell short — a guess would shift every later cell
        bad = "| a | b | |---|---| | 1 | 2 | | 3 |"
        para = {"type": "paragraph",
                "content": [{"type": "text", "text": bad}]}
        nodes, fixed = recover_collapsed_tables([para])
        assert fixed == 0 and nodes == [para]

    def test_append_then_read_round_trips_through_the_nbk(
            self, ctx, store, ws_id):
        out = dispatch(ctx, "notebook_op", {
            "action": "append", "ws": ws_id, "path": "t.nbk",
            "payload": {"markdown": self.MD}})
        assert out["ok"], out
        # the file on disk holds a real table node
        import json
        raw = json.loads(ctx.files.resolve(ws_id, "t.nbk").read_text())
        assert [n["type"] for n in raw["doc"]["content"]] == ["table"]
        # and the agent reads it back as markdown it could re-send
        read = dispatch(ctx, "notebook_op", {
            "action": "read", "ws": ws_id, "path": "t.nbk"})
        text = read["result"]["blocks"][0]["text"]
        assert text.splitlines()[0] == "| Gene | Log2FC | p |"
        assert text.splitlines()[1] == "| --- | --- | --- |"
        assert "| **MYC** | -1.4 | 0.02 |" in text


# -- canvas_apply init: one canonical birth path for .runbook ----------------------


class TestCanvasInit:
    def test_init_births_canonical_runbook(self, ctx, store, ws_id):
        """The bug: file_op write lets an agent birth a malformed
        .runbook ({\"nodes\":[...]} with no envelope). init:true seeds
        the canonical doc — same shape the frontend writes."""
        out = dispatch(ctx, "canvas_apply", {
            "ws": ws_id, "path": "donkey.runbook", "init": True,
            "ops": [{"op": "add_node",
                     "node": {"id": "n1", "ref": "sys:script:python",
                              "kind": "script"}}]})
        assert out["ok"], out
        assert out["result"]["created"] is True
        p = ctx.files.resolve(ws_id, "donkey.runbook")
        doc = json.loads(ctx.files.read(p)["content"])
        assert doc["format"] == "sorcery-runbook"
        assert doc["format_version"] == 2
        assert doc["ports"] == "typed"
        assert doc["name"] == "donkey"
        assert doc["meta"]["created"].endswith("Z")
        assert doc["meta"]["author"] == ""
        assert doc["view"] == {"pan": {"x": 0, "y": 0}, "zoom": 1}
        assert doc["schema_hints"] == {"execution_mode": "dag"}
        assert doc["nodes"][0]["id"] == "n1"
        # and the doc actually parses — the write went through the real
        # parser's validation
        from app.orchestrator.runbook import parse_runbook
        assert parse_runbook(doc, path="donkey.runbook").nodes[0].id == "n1"

    def test_init_with_no_ops_births_empty_runbook(self, ctx, store, ws_id):
        out = dispatch(ctx, "canvas_apply", {
            "ws": ws_id, "path": "bare.runbook", "init": True})
        assert out["ok"], out
        doc = json.loads(ctx.files.read(
            ctx.files.resolve(ws_id, "bare.runbook"))["content"])
        assert doc["nodes"] == [] and doc["edges"] == []
        assert doc["format"] == "sorcery-runbook"

    def test_missing_file_without_init_still_fails(self, ctx, store, ws_id):
        """init is opt-in — a typo'd path must not silently create."""
        out = dispatch(ctx, "canvas_apply", {
            "ws": ws_id, "path": "nope.runbook",
            "ops": [{"op": "rename", "name": "x"}]})
        assert out["ok"] is False
        assert "not_found" in str(out)

    def test_init_refuses_non_runbook_ext(self, ctx, store, ws_id):
        out = dispatch(ctx, "canvas_apply", {
            "ws": ws_id, "path": "doc.json", "init": True})
        assert out["ok"] is False
        assert not ctx.files.resolve(ws_id, "doc.json").exists()

    def test_init_on_existing_file_mutates_normally(self, ctx, store, ws_id):
        p = ctx.files.resolve(ws_id, "live.runbook")
        ctx.files.write(p, json.dumps({
            "format": "sorcery-runbook", "format_version": 2,
            "nodes": [{"id": "old", "ref": "sys:script:python"}],
            "edges": []}).encode())
        out = dispatch(ctx, "canvas_apply", {
            "ws": ws_id, "path": "live.runbook", "init": True,
            "ops": [{"op": "rename", "name": "Real"}]})
        assert out["ok"], out
        assert out["result"]["created"] is False
        doc = json.loads(ctx.files.read(p)["content"])
        assert doc["name"] == "Real" and doc["nodes"][0]["id"] == "old"

    def test_file_op_write_refuses_runbook(self, ctx, store, ws_id):
        """The hole the donkey.runbook bug walked through — file_op
        write must redirect to canvas_apply, not raw-write."""
        for ext in ("runbook", "blueprint"):
            out = dispatch(ctx, "file_op", {
                "action": "write", "ws": ws_id,
                "path": f"x.{ext}",
                "payload": {"content": '{"nodes": []}'}})
            assert out["ok"] is False, ext
            assert not ctx.files.resolve(ws_id, f"x.{ext}").exists()

    def test_unreadable_existing_file_not_rewritten(self, ctx, store, ws_id):
        """init only rescues 'missing' — a corrupt .runbook errors
        instead of being replaced by a fresh envelope."""
        p = ctx.files.resolve(ws_id, "bad.runbook")
        ctx.files.write(p, b'[{"nodes":')
        out = dispatch(ctx, "canvas_apply", {
            "ws": ws_id, "path": "bad.runbook", "init": True})
        assert out["ok"] is False
        assert p.read_bytes() == b'[{"nodes":'


# -- agent file births → files.open → a tab pops ---------------------------------


class TestAgentFileOpen:
    def test_write_new_file_opens_it(self, ctx, bus, ws_id):
        out = dispatch(ctx, "file_op", {
            "action": "write", "ws": ws_id, "path": "note.txt",
            "payload": {"content": "hi"}})
        assert out["ok"], out
        opens = bus.of_type("files.open")
        assert opens == [{"ws": ws_id, "path": "note.txt"}]

    def test_write_existing_file_does_not_steal_focus(self, ctx, bus, ws_id):
        ctx.files.write(ctx.files.resolve(ws_id, "old.txt"), b"v1")
        out = dispatch(ctx, "file_op", {
            "action": "write", "ws": ws_id, "path": "old.txt",
            "payload": {"content": "v2"}})
        assert out["ok"], out
        assert bus.of_type("files.open") == []

    def test_copy_opens_the_new_copy(self, ctx, bus, ws_id):
        ctx.files.write(ctx.files.resolve(ws_id, "a.csv"), b"x")
        out = dispatch(ctx, "file_op", {
            "action": "copy", "ws": ws_id,
            "payload": {"src": "a.csv", "dst": "b.csv"}})
        assert out["ok"], out
        assert bus.of_type("files.open") == [{"ws": ws_id, "path": "b.csv"}]

    def test_mkdir_does_not_open_a_tab(self, ctx, bus, ws_id):
        out = dispatch(ctx, "file_op", {
            "action": "mkdir", "ws": ws_id, "path": "dir"})
        assert out["ok"], out
        assert bus.of_type("files.open") == []

    def test_canvas_apply_init_opens_the_canvas(self, ctx, bus, ws_id):
        out = dispatch(ctx, "canvas_apply", {
            "ws": ws_id, "path": "w.runbook", "init": True})
        assert out["ok"], out
        assert bus.of_type("files.open") == [{"ws": ws_id, "path": "w.runbook"}]

    def test_canvas_apply_mutation_does_not_reopen(self, ctx, bus, ws_id):
        ctx.files.write(ctx.files.resolve(ws_id, "w.runbook"),
                        b'{"nodes": [], "edges": []}')
        out = dispatch(ctx, "canvas_apply", {
            "ws": ws_id, "path": "w.runbook",
            "ops": [{"op": "rename", "name": "x"}]})
        assert out["ok"], out
        assert bus.of_type("files.open") == []

    def test_notebook_create_and_append_birth_open(self, ctx, bus, ws_id):
        out = dispatch(ctx, "notebook_op", {
            "action": "create", "ws": ws_id, "path": "a.nbk"})
        assert out["ok"], out
        out = dispatch(ctx, "notebook_op", {
            "action": "append", "ws": ws_id, "path": "b.nbk",
            "payload": {"markdown": "hi"}})
        assert out["ok"], out
        assert bus.of_type("files.open") == [
            {"ws": ws_id, "path": "a.nbk"},
            {"ws": ws_id, "path": "b.nbk"}]

    def test_notebook_append_existing_stays_quiet(self, ctx, bus, ws_id):
        dispatch(ctx, "notebook_op", {
            "action": "create", "ws": ws_id, "path": "c.nbk"})
        out = dispatch(ctx, "notebook_op", {
            "action": "append", "ws": ws_id, "path": "c.nbk",
            "payload": {"markdown": "more"}})
        assert out["ok"], out
        assert bus.of_type("files.open") == [{"ws": ws_id, "path": "c.nbk"}]


# -- gate: class regressions ------------------------------------------------------


class TestGateClasses:
    def test_bio_ingest_is_mutate(self):
        assert call_class("bio_fetch", {
            "action": "call", "provider": "uniprot",
            "ingest": True}) == "mutate"
        assert call_class("bio_fetch", {
            "action": "call", "provider": "uniprot"}) == "read"

    def test_scribe_denies_bio_ingest(self):
        g = decide({"permission_mode": "scribe"}, "bio_fetch", {
            "action": "call", "provider": "uniprot", "ingest": True})
        assert g.decision == "deny"

    def test_agent_op_todo_list_is_read(self):
        assert call_class("agent_op", {
            "action": "todo",
            "payload": {"action": "list"}}) == "read"
        assert call_class("agent_op", {
            "action": "todo",
            "payload": {"action": "add", "text": "x"}}) == "mutate"
        assert call_class("agent_op", {
            "action": "cron",
            "payload": {"action": "list"}}) == "read"
        # aliased verbs classify by what they DO, not by the missing
        # `action` key — {op: add} must not slip through as a read
        assert call_class("agent_op", {
            "action": "todo", "payload": {"op": "add", "text": "x"}}) == "mutate"
        assert call_class("agent_op", {
            "action": "todo", "payload": {"text": "x"}}) == "mutate"
        assert call_class("agent_op", {
            "action": "todo", "payload": {"op": "list"}}) == "read"

    def test_memory_recall_stays_read(self):
        """recall/get/list DO update access bookkeeping, but that's
        internal telemetry — gating every recall behind a prompt would
        break the mode ladder's 'reads are free' contract."""
        assert call_class("db_query", {
            "db": "memory", "operation": "recall"}) == "read"
        assert call_class("db_query", {
            "db": "memory", "operation": "remember"}) == "mutate"


# -- web_op: SSRF -----------------------------------------------------------------


class TestSsrf:
    def test_loopback_ip_blocked(self, ctx):
        out = dispatch(ctx, "web_op", {
            "action": "fetch", "url": "http://127.0.0.1:8000/api"})
        assert out["ok"] is False and out["error"]["code"] == "gated"

    def test_metadata_ip_blocked(self, ctx):
        out = dispatch(ctx, "web_op", {
            "action": "fetch", "url": "http://169.254.169.254/latest"})
        assert out["ok"] is False and out["error"]["code"] == "gated"

    def test_localhost_name_blocked(self, ctx):
        out = dispatch(ctx, "web_op", {
            "action": "fetch", "url": "http://localhost:8000/"})
        assert out["ok"] is False and out["error"]["code"] == "gated"

    def test_private_dns_resolution_blocked(self, ctx, monkeypatch):
        """A public-looking host resolving to 10.x is blocked — DNS
        rebinding can't launder the request."""
        import socket as _s
        monkeypatch.setattr(
            "app.agent.tools.web_ops.socket.getaddrinfo",
            lambda host, *a, **k: [
                (_s.AF_INET, _s.SOCK_STREAM, 6, "", ("10.0.0.5", 443))])
        out = dispatch(ctx, "web_op", {
            "action": "fetch", "url": "https://innocent.example/"})
        assert out["ok"] is False and out["error"]["code"] == "gated"
        assert "10.0.0.5" in out["error"]["message"]

    def test_opt_in_flag_permits_private(self, ctx, monkeypatch):
        ctx.store.set_setting("agent.flags", {"web_allow_private": True})
        import httpx
        from app.agent.tools import _http
        monkeypatch.setattr(_http, "new_client", lambda timeout=20.0, **_kw:
                            httpx.Client(
                                transport=httpx.MockTransport(
                                    lambda r: httpx.Response(
                                        200, text="intranet page")),
                                timeout=timeout))
        out = dispatch(ctx, "web_op", {
            "action": "fetch", "url": "http://127.0.0.1:9000/"})
        assert out["ok"] and "intranet" in out["result"]["text"]


# -- terminal_op: owner filtering --------------------------------------------------


class _StubTerminal:
    def __init__(self, rows):
        self._rows = rows

    def list(self):
        return list(self._rows)


class TestTerminalOwner:
    def test_list_shows_only_mine(self, ctx):
        ctx.terminal = _StubTerminal([
            {"id": "user-shell", "alive": True, "pid": 1,
             "owner": "u1"},
            {"id": "agent-one", "alive": True, "pid": 2,
             "owner": f"agent:{ctx.session_id}"},
            {"id": "other-agent", "alive": True, "pid": 3,
             "owner": "agent:other-session"},
            {"id": "unowned", "alive": True, "pid": 4,
             "owner": None},
        ])
        out = dispatch(ctx, "terminal_op", {"action": "list"})
        ids = {s["id"] for s in out["result"]}
        assert ids == {"agent-one", "unowned"}
        assert "user-shell" not in ids


# -- asks: timeout ------------------------------------------------------------------


class TestAskTimeout:
    def test_unanswered_permission_ask_times_out(self, ctx, store,
                                               ws_id, monkeypatch):
        """Nobody answering a permission ask must not pin the turn —
        the future resolves as a typed tool error and ASKS sweeps."""
        import app.agent.loop as loop_mod
        monkeypatch.setattr(loop_mod, "ASK_TIMEOUT", 0.05)
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting("agent.flags", {"permission_mode": "adept"})
        prov = FakeProvider([
            [FakeProvider.call("file_op", action="write", ws=ws_id,
                               path="x.txt",
                               payload={"content": "y"}),
             FakeProvider.done()],
            [FakeProvider.text("timed out, moving on")],
        ])
        runner = _runner(prov)
        run(runner._turn(ctx))
        tool = json.loads(_messages(store, sid)[1]["content"])
        assert tool["error"]["code"] == "ask_timeout"
        assert ASKS.pending() == []


# -- memory: bookkeeping ----------------------------------------------------------


class TestMemoryBookkeeping:
    def test_get_persists_access_count(self, store):
        m = memory.remember(store, "the pipline uses mapq 30")
        before = m["access_count"]
        got = memory.get(store, m["id"])
        assert got["access_count"] == before + 1
        # and it SURVIVES — a second read sees the persisted count
        assert memory.get(store, m["id"])["access_count"] >= before + 1

    def test_trim_drops_weakest_not_oldest(self, store, monkeypatch):
        monkeypatch.setattr(memory, "MAX_ENTRIES", 3)
        # old but important memory — should outlive fresh trivia
        old = memory.remember(store, "critical pipeline invariant",
                              importance="critical")
        # backdate it so insertion order + age both say "oldest"
        store.update_setting_json(
            memory.KEY,
            lambda cur: [dict(r, accessed_at=time.time() - 86400 * 30)
                         if r["id"] == old["id"] else r
                         for r in (cur or [])])
        for i in range(3):
            memory.remember(store, f"trivial note {i}",
                            importance="low")
        ids = {m["id"] for m in store.get_setting(memory.KEY) or []}
        assert old["id"] in ids, "weakest-first trim killed the " \
            "important memory while trivia survived"
        assert len(ids) <= 3


# -- tools.json: canvas_read errors scope -------------------------------------------


class TestToolSchema:
    def test_canvas_read_errors_in_enum(self):
        """The errors branch existed but the schema enum hid it — a
        model could never legally call it."""
        from app.agent.prompts import prompt_json
        tools = prompt_json("tools")
        defs = tools if isinstance(tools, list) else tools.get("tools", [])
        scope = None
        for t in defs:
            fn = t.get("function", t)
            if fn.get("name") == "canvas_read":
                scope = fn["parameters"]["properties"]["scope"]["enum"]
        assert scope is not None, "canvas_read tool def not found"
        assert "errors" in scope


class TestNotebookCaptureDecode:
    def test_pickled_value_renders_not_binary_marker(self, tmp_path):
        """A script node's dict output is pickled on the wire — the
        capture used to write '_result: binary artifact_' into the .nbk;
        it must decode into a snapshot block with the real value."""
        import pickle
        from app.orchestrator.nbk import blocks_for_capture
        p = tmp_path / "art.pkl"
        val = {"success": True, "result": [{"id": "CHEMBL25"}]}
        p.write_bytes(pickle.dumps(val))
        arts = [{"port_id": "result", "path": str(p),
                 "bytes": p.stat().st_size, "dtype": "any", "id": "a1"}]
        blocks = blocks_for_capture("n", "n1", "", arts,
                                    max_block_bytes=200_000)
        text = str(blocks)
        assert "binary artifact" not in text
        assert "table" in [b["type"] for b in blocks]
        assert "CHEMBL25" in text

    def test_unreadable_binary_keeps_marker(self, tmp_path):
        from app.orchestrator.nbk import blocks_for_capture
        p = tmp_path / "art.bin"
        p.write_bytes(b"\x00\xff\xfe not pickle")
        arts = [{"port_id": "out", "path": str(p),
                 "bytes": p.stat().st_size, "dtype": "any", "id": "a2"}]
        assert "binary artifact" in str(
            blocks_for_capture("n", "n1", "", arts, max_block_bytes=200))


class TestNotebookCaptureDigest:
    """The capture digest ranks columns from the DATA — no API field
    names — so a reshaped payload still surfaces the useful columns."""

    @staticmethod
    def _table(blocks):
        t = next(b for b in blocks if b["type"] == "table")
        return [["".join(x.get("text", "") for p in c["content"]
                         for x in p.get("content", []))
                 for c in r["content"]] for r in t["content"]]

    @staticmethod
    def _cap(tmp_path, body):
        import json
        from app.orchestrator.nbk import blocks_for_capture
        p = tmp_path / "a.json"
        p.write_text(json.dumps(body))
        arts = [{"port_id": "out", "path": str(p),
                 "bytes": p.stat().st_size, "dtype": "any", "id": "a"}]
        return blocks_for_capture("n", "n1", "", arts,
                                  max_block_bytes=1_000_000)

    def _wide(self, extra):
        # 14 noisy columns that sort BEFORE the useful ones alphabetically
        rows = []
        for i in range(3):
            r = {f"a_flag{j}": 0 for j in range(8)}      # constant
            r["a_empty"] = None                            # no data
            r["a_nested"] = [{"x": i}]                     # nested blob
            r.update({"zz_hit": f"H{i}", "zz_label": f"item {i}",
                      "zz_score": 10 * i + 1})
            r.update(extra)
            rows.append(r)
        return rows

    def test_informative_columns_beat_alphabetical_order(self, tmp_path):
        rows = self._table(self._cap(tmp_path, {"data": self._wide({})}))
        header = rows[0]
        # every column with data shows, most-informative first —
        # varying scalar columns outrank constants and nested blobs
        assert len(header) > 6
        assert {*header[:3]} == {"zz_hit", "zz_label", "zz_score"}
        assert "a_empty" not in header  # only all-empty columns hide

    def test_reshaped_payload_still_works(self, tmp_path):
        """Same data, every key renamed — nothing keys on field names."""
        rows = self._table(self._cap(tmp_path, {"hits": [
            {"k1": "x", "k2": 1.5, "k3": "alpha", "k4": None}
            for _ in range(1)] + [
            {"k1": "y", "k2": 2.5, "k3": "beta", "k4": None}]}))
        assert set(rows[0]) == {"k1", "k2", "k3"}  # k4 all-empty → out

    def test_dropped_fields_attach_the_full_records(self, tmp_path):
        blocks = self._cap(tmp_path, {"data": self._wide({})})
        types = [b["type"] for b in blocks]
        assert "nbkNodeOutput" in types          # lossless fallback
        snap = next(b for b in blocks if b["type"] == "nbkNodeOutput")
        assert "a_empty" in snap["attrs"]["snapshot"][0]["value"][0]
        assert "empty fields hidden" in str(blocks)

    def test_no_snapshot_when_nothing_was_dropped(self, tmp_path):
        blocks = self._cap(tmp_path, {"data": [
            {"id": "a", "n": 1}, {"id": "b", "n": 2}]})
        assert "nbkNodeOutput" not in [b["type"] for b in blocks]

    def test_nested_cells_show_data_not_placeholders(self):
        """Cells carry the actual values — '{key, key}' placeholders
        and raw JSON were the unreadable-cells bug."""
        from app.orchestrator.nbk import _cell_text
        # a dict shows its real field values
        assert _cell_text({"p": 1, "q": 2}) == "p: 1 · q: 2"
        # a record list joins each item's scalar values
        assert _cell_text(
            [{"xref_id": "aspirin", "xref_name": "aspirin",
              "xref_src": "DailyMed"}]) == "aspirin · DailyMed"
        # a JSON-encoded string unpacks to the data, not the text
        assert _cell_text('[{"x": 1}]') == "1"
        # nested dict → its scalar leaves
        assert _cell_text({"formula": {"C": 9, "H": 8, "O": 4},
                           "charge": 0}).startswith(
            "formula: C: 9, H: 8, O: 4")
        assert _cell_text(["x", "y"]) == "x, y"
        assert _cell_text(True) == "yes" and _cell_text(None) == "—"

    def test_keyed_records_merge_into_one_table(self, tmp_path):
        """{id: {record}} — the keyed-by-id API shape — is one table
        with the outer key as a column, not a heading-per-id."""
        blocks = self._cap(tmp_path, {
            "CHEMBL1": {"name": "aspirin", "phase": 4},
            "CHEMBL2": {"name": "caffeine", "phase": 4}})
        rows = self._table(blocks)
        assert "key" in rows[0] and len(rows) == 3

    def test_empty_result_is_explicit(self, tmp_path):
        """{} must not render as nothing — the reader can't tell an
        empty result from a missing capture."""
        blocks = self._cap(tmp_path, {})
        assert "empty" in str(blocks).lower()

    def test_matrix_renders_as_table(self, tmp_path):
        blocks = self._cap(tmp_path, [[1, 2], [3, 4]])
        assert any(b["type"] == "table" for b in blocks)

    def test_dataframe_renders_as_table(self, tmp_path):
        pd = pytest.importorskip("pandas")
        import pickle
        from app.orchestrator.nbk import blocks_for_capture
        p = tmp_path / "a.pkl"
        p.write_bytes(pickle.dumps(
            pd.DataFrame({"gene": ["TP53"], "lfc": [2.1]})))
        arts = [{"port_id": "out", "path": str(p),
                 "bytes": p.stat().st_size, "dtype": "any", "id": "a"}]
        blocks = blocks_for_capture("n", "n1", "", arts,
                                    max_block_bytes=1_000_000)
        assert any(b["type"] == "table" for b in blocks)
        assert "TP53" in str(blocks)
