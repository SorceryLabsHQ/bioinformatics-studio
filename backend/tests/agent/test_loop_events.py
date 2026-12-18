# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Loop observability — agent.tool_start / agent.tool payloads,
interrupted rows on Stop, transient-retry events, the exec claim,
and seen_id. Same scripted-provider harness as test_loop.py."""

import asyncio

from app.agent.loop import AgentRunner
from app.agent.providers import ModelRegistry
from app.agent.providers.base import ModelInfo, StreamEvent, ToolCall

from agent.fakes import FakeProvider, run


def _runner(provider):
    reg = ModelRegistry(providers=[provider])
    # make every spec tool-capable without a daemon probe
    reg._cache["q:test"] = (ModelInfo(
        name="q:test", provider="ollama",
        context_length=32768, supports_tools=True), 1e18)
    return AgentRunner(reg)


def _session(store, model="q:test"):
    return store.create_agent_session(title="t", model=model)["id"]


def _call(name, cid, **args):
    """A tool_call event with a STABLE call id — FakeProvider.call
    always emits 'c1', which can't tell two calls in a step apart."""
    return StreamEvent(kind="tool_call",
                       call=ToolCall(name=name, args=args, id=cid))


def _lifecycle_types(bus):
    return [t for _, t, _ in bus.events
            if t in ("agent.tool_start", "agent.tool")]


class TestToolStartEvent:
    def test_fires_before_each_serial_dispatch(self, ctx, store, bus,
                                               ws_id):
        """Mutating calls stay serial — each agent.tool_start lands
        immediately before its own agent.tool."""
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting("agent.flags", {"permission_mode": "archmage"})
        runner = _runner(FakeProvider([
            [_call("file_op", "cA", action="write", ws=ws_id,
                   path="a.txt", payload={"content": "1"}),
             _call("file_op", "cB", action="write", ws=ws_id,
                   path="b.txt", payload={"content": "2"}),
             FakeProvider.done()],
            [FakeProvider.text("done"), FakeProvider.done()],
        ]))

        run(runner._turn(ctx))

        starts = bus.of_type("agent.tool_start")
        assert len(starts) == 2
        for s, cid, path in zip(starts, ("cA", "cB"), ("a.txt", "b.txt")):
            assert s["session_id"] == sid
            assert s["call_id"] == cid
            assert s["name"] == "file_op"
            assert s["input"]["path"] == path
        # strict alternation: a start always precedes ITS result
        assert _lifecycle_types(bus) == [
            "agent.tool_start", "agent.tool",
            "agent.tool_start", "agent.tool"]

    def test_fires_for_every_call_in_a_parallel_read_batch(
            self, ctx, store, bus, ws_id):
        """Read-class calls in one step dispatch together — BOTH
        tool_start events land before the first result, so the UI can
        show both spinners while the reads run concurrently."""
        sid = _session(store)
        ctx.session_id = sid
        ctx.files.write(ctx.files.resolve(ws_id, "a.txt"), b"A")
        ctx.files.write(ctx.files.resolve(ws_id, "b.txt"), b"B")
        runner = _runner(FakeProvider([
            [_call("file_op", "rA", action="stat", ws=ws_id,
                   path="a.txt"),
             _call("file_op", "rB", action="stat", ws=ws_id,
                   path="b.txt"),
             FakeProvider.done()],
            [FakeProvider.text("both read"), FakeProvider.done()],
        ]))

        run(runner._turn(ctx))

        starts = bus.of_type("agent.tool_start")
        tools = bus.of_type("agent.tool")
        assert [s["call_id"] for s in starts] == ["rA", "rB"]
        assert [t["call_id"] for t in tools] == ["rA", "rB"]
        for s in starts:
            assert s["session_id"] == sid and s["name"] == "file_op"
            assert s["input"]["action"] == "stat"
            assert s["input"]["path"] in ("a.txt", "b.txt")
        # all starts precede all results — starts are pre-dispatch
        assert _lifecycle_types(bus) == [
            "agent.tool_start", "agent.tool_start",
            "agent.tool", "agent.tool"]


class TestToolEventPayload:
    def test_dispatched_tool_event_has_call_id_ok_and_duration(
            self, ctx, store, bus, ws_id):
        sid = _session(store)
        ctx.session_id = sid
        ctx.files.write(ctx.files.resolve(ws_id, "x.txt"), b"data")
        runner = _runner(FakeProvider([
            [_call("file_op", "c9", action="stat", ws=ws_id,
                   path="x.txt"),
             FakeProvider.done()],
            [FakeProvider.text("ok"), FakeProvider.done()],
        ]))

        run(runner._turn(ctx))

        ev = bus.of_type("agent.tool")[-1]
        assert ev["session_id"] == sid
        assert ev["call_id"] == "c9"
        assert ev["name"] == "file_op"
        assert ev["ok"] is True
        assert isinstance(ev["duration_ms"], int)
        assert ev["duration_ms"] >= 0
        assert ev["message"]["role"] == "tool"

    def test_orphan_tool_row_carries_no_duration(self, ctx, store, bus):
        """Cancel parked on an ask — the orphan-sweep row never ran,
        so it keeps call_id/ok but has no duration_ms."""
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([[
            FakeProvider.call("ask_user", question="which genome?"),
            FakeProvider.done(),
        ]]))

        async def go():
            runner.enqueue(ctx)
            await asyncio.sleep(0.1)     # parked on the ask
            assert runner.stop_turn(sid)
            task = runner._tasks.get(sid)
            if task:
                await task
            await asyncio.sleep(0)

        run(go())

        tools = bus.of_type("agent.tool")
        assert tools, "the orphan sweep still publishes tool rows"
        ev = tools[-1]
        assert ev["call_id"] == "c1"
        assert ev["ok"] is False
        assert "duration_ms" not in ev


class TestInterruptedRows:
    def test_stop_mid_stream_persists_partial_before_stopped(
            self, ctx, store, bus):
        """Tokens the user watched stream are data — a cancel keeps
        them as an interrupted assistant row, then '_Stopped._'."""
        sid = _session(store)
        ctx.session_id = sid
        hang = asyncio.Event()

        class Hang(FakeProvider):
            async def stream(self, *a, **k):
                yield FakeProvider.text("partial ")
                yield FakeProvider.text("answer")
                await hang.wait()      # never resolves — cancelled

        runner = _runner(Hang([[]]))

        async def go():
            runner.enqueue(ctx)
            await asyncio.sleep(0.05)  # let the turn start streaming
            assert runner.stop_turn(sid)
            task = runner._tasks.get(sid)
            if task:
                await task
            await asyncio.sleep(0)

        run(go())

        msgs = store.list_agent_messages(sid)
        assert msgs[-1]["content"] == "_Stopped._"
        partial = msgs[-2]
        assert partial["role"] == "assistant"
        assert (partial.get("meta") or {}).get("interrupted") is True
        assert partial["content"] == "partial answer"
        # persisted order == broadcast order
        rows = bus.of_type("agent.message")
        assert rows[-1]["content"] == "_Stopped._"
        assert rows[-2]["content"] == "partial answer"

    def test_stop_during_tool_adds_no_interrupted_row(
            self, ctx, store):
        """Stopped mid-tool (here: parked on an ask) — the segment's
        text already persisted with its tool_calls row, so no second
        'interrupted' assistant row may appear."""
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([[
            FakeProvider.call("ask_user", question="which genome?"),
            FakeProvider.done(),
        ]]))

        async def go():
            runner.enqueue(ctx)
            await asyncio.sleep(0.1)     # parked on the ask
            assert runner.stop_turn(sid)
            task = runner._tasks.get(sid)
            if task:
                await task
            await asyncio.sleep(0)

        run(go())

        rows = store.list_agent_messages(sid)
        assert not any((r.get("meta") or {}).get("interrupted")
                       for r in rows)
        assert rows[0]["role"] == "assistant"
        assert rows[0]["tool_calls"]
        assert rows[-1]["content"] == "_Stopped._"


class TestRetryEvents:
    def test_transient_error_fires_retry_then_completes(
            self, ctx, store, bus, monkeypatch):
        """A transient pre-content error (z.ai 429) earns a counted
        retry with a bus-visible countdown, then the turn finishes
        normally."""
        import app.agent.loop as loop_mod
        # wait = min(2**n, CAP) + random() — cap 0 + no jitter = instant
        monkeypatch.setattr(loop_mod, "RETRY_CAP_SECS", 0)
        monkeypatch.setattr(loop_mod.random, "random", lambda: 0.0)
        sid = _session(store)
        ctx.session_id = sid
        prov = FakeProvider([
            [FakeProvider.error("z.ai 429: rate limit")],
            [FakeProvider.text("recovered"), FakeProvider.done()],
        ])
        runner = _runner(prov)

        run(runner._turn(ctx))

        retries = bus.of_type("agent.retry")
        assert len(retries) == 1
        r = retries[0]
        assert r["session_id"] == sid
        assert r["attempt"] == 1
        assert isinstance(r["wait_secs"], float)
        assert r["wait_secs"] == 0.0
        assert "429" in r["reason"]
        assert prov.calls == 2
        last = store.list_agent_messages(sid)[-1]
        assert last["role"] == "assistant"
        assert last["content"] == "recovered"

    def test_permanent_429_exhausts_retries_into_error_row(
            self, ctx, store, bus, monkeypatch):
        """Retries are bounded — after RETRY_MAX re-streams the turn
        ends with an honest model-error assistant row."""
        import app.agent.loop as loop_mod
        monkeypatch.setattr(loop_mod, "RETRY_MAX", 2)
        monkeypatch.setattr(loop_mod, "RETRY_CAP_SECS", 0)
        monkeypatch.setattr(loop_mod.random, "random", lambda: 0.0)
        sid = _session(store)
        ctx.session_id = sid
        prov = FakeProvider([
            [FakeProvider.error("z.ai 429: rate limit")],
        ])
        runner = _runner(prov)

        run(runner._turn(ctx))

        retries = bus.of_type("agent.retry")
        assert [r["attempt"] for r in retries] == [1, 2]
        # first pass + RETRY_MAX retry passes
        assert prov.calls == 3
        last = store.list_agent_messages(sid)[-1]
        assert last["role"] == "assistant"
        assert "z.ai 429" in last["content"]


class TestExecClaim:
    def test_claim_held_while_running_released_on_stop(
            self, ctx, store):
        """The write-ahead marker: live while the turn runs (restart
        recovery reads attempts), deleted when the drive settles —
        even on a user stop."""
        sid = _session(store)
        ctx.session_id = sid
        key = f"agent.exec.{sid}"
        hang = asyncio.Event()

        class Hang(FakeProvider):
            async def stream(self, *a, **k):
                yield FakeProvider.text("working")
                await hang.wait()

        runner = _runner(Hang([[]]))
        assert store.get_setting(key) is None

        async def go():
            runner.enqueue(ctx)
            await asyncio.sleep(0.05)
            claim = store.get_setting(key)
            assert claim is not None, "a running turn must hold its claim"
            assert claim["attempts"] >= 1
            assert "started_at" in claim
            runner.stop_turn(sid)
            task = runner._tasks.get(sid)
            if task:
                await task
            await asyncio.sleep(0)

        run(go())
        assert store.get_setting(key) is None

    def test_completed_drive_releases_the_claim(self, ctx, store):
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([[
            FakeProvider.text("done"), FakeProvider.done(),
        ]]))
        run(runner._drive(ctx))
        assert store.get_setting(f"agent.exec.{sid}") is None


class TestSeenId:
    def test_seen_id_tracks_the_last_row_shown(self, ctx, store, ws_id):
        """Highest message id fed to the model — after a two-step turn
        that's the tool row (the last row in step 2's history read),
        not the assistant reply appended after it."""
        sid = _session(store)
        ctx.session_id = sid
        ctx.files.write(ctx.files.resolve(ws_id, "x.txt"), b"data")
        user = store.append_agent_message(sid, "user", "check it")
        runner = _runner(FakeProvider([
            [FakeProvider.call("file_op", action="stat", ws=ws_id,
                               path="x.txt"),
             FakeProvider.done()],
            [FakeProvider.text("there"), FakeProvider.done()],
        ]))

        assert runner.seen_id(sid) == 0
        assert runner.seen_id("never-ran") == 0
        run(runner._turn(ctx))

        msgs = store.list_agent_messages(sid)
        assert runner.seen_id(sid) == msgs[-2]["id"]
        assert runner.seen_id(sid) > user["id"]
