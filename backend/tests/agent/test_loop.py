# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""AgentRunner — the turn loop end to end with a scripted provider:
streaming deltas, tool dispatch + persisted transcript, doom guard,
provider errors, permission asks resolved through ASKS."""

import asyncio
import json

import pytest

from app.agent.gate import ASKS
from app.agent.loop import AgentRunner, DOOM_STOP_AT
from app.agent.providers import ModelRegistry
from app.agent.providers.base import StreamEvent

from agent.fakes import FakeProvider, run


def _runner(provider):
    reg = ModelRegistry(providers=[provider])
    # make every spec tool-capable without a daemon probe
    from app.agent.providers.base import ModelInfo
    reg._cache["q:test"] = (ModelInfo(
        name="q:test", provider="ollama",
        context_length=32768, supports_tools=True), 1e18)
    return AgentRunner(reg)


def _vision(runner):
    """Upgrade the cached q:test spec to vision-capable — otherwise
    studio snapshot ops fail closed with no_vision."""
    from app.agent.providers.base import ModelInfo
    runner.registry._cache["q:test"] = (ModelInfo(
        name="q:test", provider="ollama", context_length=32768,
        supports_tools=True, supports_vision=True), 1e18)


def _session(store, model="q:test"):
    s = store.create_agent_session(title="t", model=model)
    return s["id"]


def _messages(store, sid):
    return store.list_agent_messages(sid)


class TestToolResultTranscript:
    def test_small_results_are_stored_verbatim(self):
        from app.agent.loop import _tool_content
        r = {"ok": True, "result": [1, 2, 3]}
        assert json.loads(_tool_content(r)) == r

    def test_oversized_results_stay_valid_json_with_a_preview(self):
        from app.agent.loop import _tool_content, TOOL_RESULT_CAP
        big = {"ok": True, "result": ["x" * 100] * 1000}   # ~100k chars
        out = _tool_content(big)
        assert len(out) <= TOOL_RESULT_CAP
        env = json.loads(out)                    # parses — not sliced mid-JSON
        assert env["truncated"] is True and env["ok"] is True
        assert env["total_chars"] > TOOL_RESULT_CAP
        assert env["preview"].startswith('{"ok": true')
        assert "narrow" in env["note"]

    def test_escaping_heavy_payloads_still_fit_the_cap(self):
        from app.agent.loop import _tool_content, TOOL_RESULT_CAP
        nasty = {"ok": False, "error": {"message": '"\\\n' * 30000}}
        out = _tool_content(nasty)
        assert len(out) <= TOOL_RESULT_CAP
        assert json.loads(out)["ok"] is False


class TestPlainTurn:
    def test_streamed_reply_persists_and_broadcasts(self, ctx, store, bus):
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([[
            FakeProvider.text("hello "),
            FakeProvider.text("world"),
            FakeProvider.done(eval_tokens=7),
        ]]))

        run(runner._turn(ctx))

        msgs = _messages(store, sid)
        assert msgs[-1]["role"] == "assistant"
        assert msgs[-1]["content"] == "hello world"
        assert msgs[-1]["meta"]["usage"]["eval_tokens"] == 7

        deltas = bus.of_type("agent.delta")
        assert [d["text"] for d in deltas] == ["hello ", "world"]
        assert bus.of_type("agent.message")[-1]["content"] == "hello world"

    def test_step_timing_is_persisted_on_every_assistant_row(
            self, ctx, store, bus):
        """Each model step records where its time went — prompt build,
        time-to-first-token, stream — on the tool-call row AND the final
        reply, so slowness is measurable from the transcript alone."""
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([[
            FakeProvider.call("file_op", action="ls", ws="", path="."),
            FakeProvider.done(),
        ], [
            FakeProvider.text("done"),
        ]]))

        run(runner._turn(ctx))

        asst = [m for m in _messages(store, sid) if m["role"] == "assistant"]
        assert len(asst) == 2
        for m in asst:
            t = m["meta"]["timing"]
            assert set(t) == {"build_ms", "ttft_ms", "stream_ms"}
            assert all(isinstance(v, int) and v >= 0 for v in t.values())
            assert t["ttft_ms"] <= t["stream_ms"]

    def test_turn_end_fires_after_settle(self, ctx, store, bus):
        """Assistant rows persist mid-turn, so the UI's 'turn over'
        signal must be a dedicated event fired once the drive ends —
        exactly once, after the final row."""
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([[
            FakeProvider.call("file_op", action="ls", ws="", path="."),
            FakeProvider.done(),
        ], [
            FakeProvider.text("done"),
        ]]))

        run(runner._drive(ctx))

        ends = bus.of_type("agent.turn_end")
        assert len(ends) == 1 and ends[0]["session_id"] == sid
        rows = bus.of_type("agent.message")
        assert rows[-1]["role"] == "assistant"

    def test_reasoning_persists_into_row_meta(self, ctx, store, bus):
        """thinking deltas still stream live AND land in the row's
        meta — history replays the reasoning block after reload"""
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([[
            StreamEvent(kind="thinking", text="hmm "),
            StreamEvent(kind="thinking", text="let me answer"),
            FakeProvider.text("42"),
            FakeProvider.done(),
        ]]))

        run(runner._turn(ctx))

        msgs = _messages(store, sid)
        assert msgs[-1]["role"] == "assistant"
        assert msgs[-1]["meta"]["thinking"] == "hmm let me answer"
        # duration persisted too — "Thought for Ns" replays on reload
        assert msgs[-1]["meta"]["thinking_secs"] >= 0
        # live events still fired — the UI streams, then the row wins
        assert [d["text"] for d in bus.of_type("agent.thinking")] == [
            "hmm ", "let me answer"]
        # reasoning never becomes content — it isn't fed back as text
        assert "hmm" not in msgs[-1]["content"]

    def test_provider_error_becomes_assistant_row(self, ctx, store):
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([[
            FakeProvider.error("ollama unreachable"),
        ]]))
        run(runner._turn(ctx))
        last = _messages(store, sid)[-1]
        assert last["role"] == "assistant"
        assert "ollama unreachable" in last["content"]


class TestToolTurn:
    def test_tool_call_runs_and_replays(self, ctx, store, ws_id):
        sid = _session(store)
        ctx.session_id = sid
        ctx.files.write(ctx.files.resolve(ws_id, "x.txt"), b"data")
        runner = _runner(FakeProvider([
            [FakeProvider.call("file_op", action="stat", ws=ws_id,
                               path="x.txt"),
             FakeProvider.done()],
            [FakeProvider.text("file exists"), FakeProvider.done()],
        ]))

        run(runner._turn(ctx))
        msgs = _messages(store, sid)

        # assistant(tool_calls) -> tool(result) -> assistant(text)
        roles = [m["role"] for m in msgs]
        assert roles == ["assistant", "tool", "assistant"]
        assert msgs[0]["tool_calls"][0]["function"]["name"] == "file_op"
        tool_result = json.loads(msgs[1]["content"])
        assert tool_result["ok"]
        assert tool_result["result"]["name"] == "x.txt"

        # the second provider call SAW the tool result — replay works
        second = runner.registry.providers["ollama"].seen_messages[1]
        assert any(m["role"] == "tool" for m in second)

    def test_reasoning_attaches_per_segment(self, ctx, store, ws_id):
        """a tool turn has two assistant rows — each carries only the
        reasoning that produced it, not the whole turn's trace"""
        sid = _session(store)
        ctx.session_id = sid
        ctx.files.write(ctx.files.resolve(ws_id, "x.txt"), b"data")
        runner = _runner(FakeProvider([
            [StreamEvent(kind="thinking", text="check the file first"),
             FakeProvider.call("file_op", action="stat", ws=ws_id,
                               path="x.txt"),
             FakeProvider.done()],
            [StreamEvent(kind="thinking", text="it exists, report"),
             FakeProvider.text("file exists"), FakeProvider.done()],
        ]))

        run(runner._turn(ctx))
        msgs = _messages(store, sid)
        assert [m["role"] for m in msgs] == [
            "assistant", "tool", "assistant"]
        assert msgs[0]["meta"]["thinking"] == "check the file first"
        assert msgs[2]["meta"]["thinking"] == "it exists, report"
        assert "thinking" not in (msgs[1].get("meta") or {})

    def test_system_prompt_first_and_modes(self, ctx, store, bus):
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting("agent.flags", {"permission_mode": "scribe"})
        runner = _runner(FakeProvider([[FakeProvider.text("x")]]))
        run(runner._turn(ctx))
        first = runner.registry.providers["ollama"].seen_messages[0][0]
        assert first["role"] == "system"
        assert "Scribe" in first["content"]

    def test_scribe_denies_mutation_mid_turn(self, ctx, store, ws_id):
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting("agent.flags", {"permission_mode": "scribe"})
        ctx.files.write(ctx.files.resolve(ws_id, "x.txt"), b"data")
        runner = _runner(FakeProvider([
            [FakeProvider.call("file_op", action="write", ws=ws_id,
                               path="x.txt", payload={"content": "hax"})],
            [FakeProvider.text("blocked, proposing plan")],
        ]))
        run(runner._turn(ctx))
        tool = json.loads(_messages(store, sid)[1]["content"])
        assert tool["error"]["code"] == "gated"
        assert "scribe" in tool["error"]["message"]
        # the file is untouched — gate denied before dispatch
        assert ctx.files.resolve(ws_id, "x.txt").read_bytes() == b"data"


class TestDoomGuard:
    def test_repeated_identical_call_stops(self, ctx, store, ws_id):
        sid = _session(store)
        ctx.session_id = sid
        ctx.files.write(ctx.files.resolve(ws_id, "x.txt"), b"data")
        store.set_setting("agent.flags", {"permission_mode": "archmage"})
        # the provider asks for the SAME mutating call forever — reads
        # are exempt (exploration); mutations are the doom signal
        runner = _runner(FakeProvider([[
            FakeProvider.call("file_op", action="mkdir", ws=ws_id,
                              path="d"),
        ]]))
        run(runner._turn(ctx))
        msgs = _messages(store, sid)
        tools = [m for m in msgs if m["role"] == "tool"]
        guards = [m for m in tools if (m.get("meta") or {}).get("name") == "_guard"]
        assert guards, "a steer message should be injected"
        assert msgs[-1]["role"] == "assistant"
        assert "safety limit" in msgs[-1]["content"]
        # no infinite loop — bounded by DOOM_STOP_AT
        real_tools = [m for m in tools
                      if (m.get("meta") or {}).get("name") != "_guard"]
        assert len(real_tools) <= DOOM_STOP_AT

    def test_identical_reads_are_exploration_not_doom(
            self, ctx, store, ws_id, monkeypatch):
        """CONTROL_PLANE §3c — repeated identical reads during
        exploration are normal; only MAX_STEPS bounds them, and no
        steer/guard row is injected."""
        import app.agent.loop as loop_mod
        monkeypatch.setattr(loop_mod, "MAX_STEPS", 30)   # opt-in cap
        sid = _session(store)
        ctx.session_id = sid
        ctx.files.write(ctx.files.resolve(ws_id, "x.txt"), b"data")
        runner = _runner(FakeProvider([[
            FakeProvider.call("file_op", action="stat", ws=ws_id,
                              path="x.txt"),
            FakeProvider.done(prompt_tokens=1, eval_tokens=1),
        ]]))
        run(runner._turn(ctx))
        msgs = _messages(store, sid)
        guards = [m for m in msgs if (m.get("meta") or {}).get("name")
                  == "_guard"]
        assert not guards, "reads must never trigger doom steering"
        assert msgs[-1]["role"] == "assistant"
        assert "safety limit" in msgs[-1]["content"]

    def test_token_budget_stops_the_turn(self, ctx, store, ws_id,
                                         monkeypatch):
        """Cumulative spend over the turn budget ends the turn with an
        honest note — not a silent burn."""
        import app.agent.loop as loop_mod
        monkeypatch.setattr(loop_mod, "TURN_TOKEN_BUDGET", 10)
        sid = _session(store)
        ctx.session_id = sid
        ctx.files.write(ctx.files.resolve(ws_id, "x.txt"), b"data")
        runner = _runner(FakeProvider([[
            FakeProvider.call("file_op", action="stat", ws=ws_id,
                              path="x.txt"),
            FakeProvider.done(prompt_tokens=6, eval_tokens=6),
        ]]))
        run(runner._turn(ctx))
        msgs = _messages(store, sid)
        assert "budget" in msgs[-1]["content"]


class TestSmallModelHardening:
    """Weak-model hardening: output decontamination, empty-reply
    nudges, model fallback."""

    def test_role_leak_signatures_stripped(self, ctx, store):
        from app.agent.loop import _clean_output
        assert _clean_output(
            "Assistant: here is the answer\nHuman: wait\n--8<--\nreal"
        ) == "real"

    def test_empty_reply_gets_one_nudge(self, ctx, store):
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([
            [FakeProvider.text("")],      # empty first reply
            [FakeProvider.text("recovered")],
        ]))
        run(runner._turn(ctx))
        msgs = _messages(store, sid)
        nudges = [m for m in msgs
                  if (m.get("meta") or {}).get("system_nudge")]
        assert len(nudges) == 1, "empty reply should nudge exactly once"
        assert nudges[0]["role"] == "user"
        assert msgs[-1]["content"] == "recovered"

    def test_cap_exhausted_empty_reply_escalates_then_fails(
            self, ctx, store, bus):
        """finish_reason=length with an empty buffer means reasoning ate
        the whole output budget — the loop retries ONCE at a bigger
        cap, never nudges, then fails honestly."""
        sid = _session(store)
        ctx.session_id = sid
        provider = FakeProvider([[
            StreamEvent(kind="thinking", text="very long chain…"),
            StreamEvent(kind="finish", text="length"),
            FakeProvider.done(eval_tokens=8192),
        ]])
        runner = _runner(provider)
        run(runner._turn(ctx))
        msgs = _messages(store, sid)
        nudges = [m for m in msgs
                  if (m.get("meta") or {}).get("system_nudge")]
        assert not nudges, "cap exhaustion must not trigger a nudge"
        # one escalated retry (same script → fails again) — not a
        # blind re-issue of the identical call
        assert provider.calls == 2
        retries = bus.of_type("agent.retry")
        assert retries and "cap" in retries[0]["reason"]
        last = msgs[-1]
        assert last["role"] == "assistant"
        assert (last.get("meta") or {}).get("error")
        assert "budget" in last["content"]
        # the hidden reasoning is preserved on the row, not lost
        assert "very long chain" in (
            (last.get("meta") or {}).get("thinking") or "")

    def test_cap_escalation_recovers_a_late_reply(self, ctx, store):
        """The escalated second call gets a bigger output budget —
        when reasoning then leaves room, the reply lands normally."""
        sid = _session(store)
        ctx.session_id = sid
        provider = FakeProvider([
            [StreamEvent(kind="thinking", text="chain…"),
             StreamEvent(kind="finish", text="length"),
             FakeProvider.done(eval_tokens=8192)],
            [FakeProvider.text("finally, the answer"),
             FakeProvider.done()],
        ])
        runner = _runner(provider)
        run(runner._turn(ctx))
        assert provider.calls == 2
        assert _messages(store, sid)[-1]["content"] == \
            "finally, the answer"

    def test_noncap_empty_reply_still_nudges(self, ctx, store):
        """finish_reason=stop (or absent) + empty = a hiccup, the
        original nudge path still applies."""
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([
            [StreamEvent(kind="finish", text="stop")],
            [FakeProvider.text("recovered")],
        ]))
        run(runner._turn(ctx))
        msgs = _messages(store, sid)
        assert msgs[-1]["content"] == "recovered"

    def test_missing_model_falls_back(self, ctx, store):
        from app.agent.providers.base import ModelInfo
        sid = _session(store, model="q:gone")
        ctx.session_id = sid
        store.set_setting("agent.flags",
                          {"fallback_models": ["q:fallback"]})
        runner = _runner(FakeProvider([
            [FakeProvider.error("model 'q:gone' not found")],
            [FakeProvider.text("via fallback")],
        ]))
        # cache the fallback model as tool-capable too
        runner.registry._cache["q:fallback"] = (ModelInfo(
            name="q:fallback", provider="ollama",
            context_length=32768, supports_tools=True), 1e18)
        run(runner._turn(ctx))
        msgs = _messages(store, sid)
        assert msgs[-1]["content"] == "via fallback"
        assert msgs[-1]["meta"]["model"] == "q:fallback"

    def test_routine_model_overrides_the_session_model(self, ctx, store):
        """A mention run lands in the user's chat, which keeps its own
        model — the routine's configured model still drives the turn,
        or 'the model I set on the agent' silently means nothing."""
        sid = _session(store, model="q:session-model")
        ctx.session_id = sid
        ctx.routine = {"routine_id": "r1", "run_id": "run1",
                       "model": "q:test"}
        runner = _runner(FakeProvider([
            [FakeProvider.text("hi")]]))
        run(runner._turn(ctx))
        msgs = _messages(store, sid)
        assert msgs[-1]["meta"]["model"] == "q:test"


class TestAsks:
    def test_permission_ask_resolves(self, ctx, store, bus, ws_id):
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting("agent.flags", {"permission_mode": "adept"})
        ctx.files.write(ctx.files.resolve(ws_id, "x.txt"), b"data")
        runner = _runner(FakeProvider([
            [FakeProvider.call("file_op", action="write", ws=ws_id,
                               path="x.txt",
                               payload={"content": "new"})],
            [FakeProvider.text("wrote it")],
        ]))

        async def approve_soon():
            for _ in range(200):
                pend = [a for a in ASKS.pending()
                        if a["kind"] == "permission"]
                if pend:
                    break
                await asyncio.sleep(0.02)
            assert pend, "permission ask never opened"
            ASKS.resolve(pend[0]["id"], {"approved": True})

        async def both():
            await asyncio.gather(runner._turn(ctx), approve_soon())
        run(both())

        assert ctx.files.resolve(ws_id, "x.txt").read_bytes() == b"new"
        assert bus.of_type("agent.permission"), "ask must publish"

    def test_rejection_steers_not_crashes(self, ctx, store, ws_id):
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting("agent.flags", {"permission_mode": "adept"})
        runner = _runner(FakeProvider([
            [FakeProvider.call("file_op", action="write", ws=ws_id,
                               path="x.txt",
                               payload={"content": "x"})],
            [FakeProvider.text("understood — using parquet")],
        ]))

        async def reject_soon():
            for _ in range(200):
                pend = ASKS.pending()
                if pend:
                    break
                await asyncio.sleep(0.02)
            assert pend, "ask never opened"
            ASKS.reject(pend[0]["id"], "use parquet instead")

        async def both():
            await asyncio.gather(runner._turn(ctx), reject_soon())
        run(both())

        tool = json.loads(_messages(store, sid)[1]["content"])
        assert tool["error"]["code"] == "denied_by_user"
        assert "parquet" in tool["error"]["message"]

    def test_always_grant_suppresses_repeat_asks(self, ctx, store,
                                                 ws_id):
        """'Always' on the first ask must settle every later call the
        permission class covers — even a DIFFERENT path must not
        re-prompt (the live 'keeps asking' bug was path-scoped grants)."""
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting("agent.flags", {"permission_mode": "adept"})
        runner = _runner(FakeProvider([
            [FakeProvider.call("file_op", action="write", ws=ws_id,
                               path="x.txt", payload={"content": "1"}),
             FakeProvider.call("file_op", action="write", ws=ws_id,
                               path="y.txt", payload={"content": "2"}),
             FakeProvider.done()],
            [FakeProvider.text("done")],
        ]))
        opened = 0

        async def approve_always():
            nonlocal opened
            for _ in range(400):
                pend = [a for a in ASKS.pending()
                        if a["kind"] == "permission"]
                if pend:
                    opened += 1
                    ASKS.resolve(pend[0]["id"],
                                 {"approved": True, "always": True})
                await asyncio.sleep(0.01)

        async def both():
            t = asyncio.create_task(runner._turn(ctx))
            a = asyncio.create_task(approve_always())
            await t
            a.cancel()
        run(both())

        assert opened == 1, f"always must suppress repeats ({opened})"
        assert ctx.files.resolve(ws_id, "x.txt").read_bytes() == b"1"
        assert ctx.files.resolve(ws_id, "y.txt").read_bytes() == b"2"

    def test_studio_command_round_trip(self, ctx, store, bus):
        """studio_control suspends until the UI POSTs a StudioResult —
        the reply lands verbatim in the persisted tool row."""
        from app.agent.tools.studio_ops import STUDIO
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([
            [FakeProvider.call("studio_control", action="state"),
             FakeProvider.done()],
            [FakeProvider.text("checked")],
        ]))

        async def answer_when_open():
            for _ in range(400):
                pend = STUDIO.pending()
                if pend:
                    assert pend[0]["action"] == "state"
                    STUDIO.resolve(pend[0]["id"], {
                        "ok": True, "target": "state",
                        "result": {"surfaces": {"x": 1}}},
                        owner=ctx.user_id)
                    return
                await asyncio.sleep(0.01)
            raise AssertionError("studio command never opened")

        async def both():
            await asyncio.gather(runner._turn(ctx), answer_when_open())
        run(both())

        evs = bus.of_type("studio_command")
        assert evs and evs[0]["action"] == "state"
        tool = [m for m in _messages(store, sid) if m["role"] == "tool"]
        assert json.loads(tool[-1]["content"])["result"]["surfaces"] \
            == {"x": 1}

    def test_studio_no_ui_times_out_honestly(self, ctx, store,
                                             monkeypatch):
        sid = _session(store)
        ctx.session_id = sid
        # 'call' is mutate-classed — archmage skips the permission ask
        store.set_setting("agent.flags", {"permission_mode": "archmage"})
        monkeypatch.setattr("app.agent.loop.STUDIO_REPLY_TIMEOUT", 0.05)
        runner = _runner(FakeProvider([
            [FakeProvider.call("studio_control", action="call",
                               target="ngl:v1",
                               payload={"op": "snapshot"}),
             FakeProvider.done()],
            [FakeProvider.text("no ui")],
        ]))
        _vision(runner)  # else the snapshot gate fails closed
        run(runner._turn(ctx))
        tool = [m for m in _messages(store, sid) if m["role"] == "tool"]
        assert json.loads(tool[-1]["content"])["error"]["code"] \
            == "no_surface"

    def test_studio_ui_error_folds_to_tool_error(self, ctx, store):
        from app.agent.tools.studio_ops import STUDIO
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting("agent.flags", {"permission_mode": "archmage"})
        runner = _runner(FakeProvider([
            [FakeProvider.call("studio_control", action="call",
                               target="ngl:v1",
                               payload={"op": "snapshot"}),
             FakeProvider.done()],
            [FakeProvider.text("x")],
        ]))
        _vision(runner)

        async def answer_err():
            for _ in range(400):
                pend = STUDIO.pending()
                if pend:
                    STUDIO.resolve(pend[0]["id"], {
                        "ok": False,
                        "error": {"code": "target_not_found",
                                  "message": "no target ngl:v1"}},
                        owner=ctx.user_id)
                    return
                await asyncio.sleep(0.01)

        async def both():
            await asyncio.gather(runner._turn(ctx), answer_err())
        run(both())
        tool = [m for m in _messages(store, sid) if m["role"] == "tool"]
        r = json.loads(tool[-1]["content"])
        assert r["error"]["code"] == "target_not_found"
        assert "ngl:v1" in r["error"]["message"]

    def test_studio_snapshot_no_vision_fails_closed(self, ctx, store):
        """snapshot on a text-only model → no_vision, and no Pending is
        ever published for the UI to answer."""
        from app.agent.tools.studio_ops import STUDIO
        sid = _session(store)
        ctx.session_id = sid
        # archmage skips the ask; the vision gate runs before dispatch
        store.set_setting("agent.flags", {"permission_mode": "archmage"})
        runner = _runner(FakeProvider([
            [FakeProvider.call("studio_control", action="call",
                               target="ngl:v1",
                               payload={"op": "snapshot"}),
             FakeProvider.done()],
            [FakeProvider.text("can't see it")],
        ]))
        run(runner._turn(ctx))
        assert STUDIO.pending() == []
        tool = [m for m in _messages(store, sid) if m["role"] == "tool"]
        r = json.loads(tool[-1]["content"])
        assert r["error"]["code"] == "no_vision"
        assert "text-only" in r["error"]["message"]

    def test_studio_call_op_classes(self):
        """read-only viewer ops class read; everything else under
        `call` stays mutate so adept still asks."""
        from app.agent.gate import call_class
        read = lambda op: call_class("studio_control", {
            "action": "call", "payload": {"op": op}})
        assert read("snapshot") == "read"
        assert read("describe") == "read"
        assert read("interactions") == "read"
        assert read("contacts") == "read"
        assert read("rotate") == "mutate"
        assert read("set_repr") == "mutate"
        assert read("export") == "mutate"

    def test_tool_images_extracts_artifacts(self):
        from app.agent.loop import _tool_images
        one = _tool_images({
            "ok": True, "target": "ngl:v1",
            "result": {"image": {"path": "/tmp/a.png", "w": 4}}})
        assert one == [{"path": "/tmp/a.png", "w": 4, "viewer": "ngl:v1"}]
        batched = _tool_images({
            "ok": True, "target": "ngl:v1",
            "result": {"results": [
                {"op": "rotate"}, {"op": "snapshot",
                                  "image": {"path": "/tmp/b.png"}}]}})
        assert [i["path"] for i in batched] == ["/tmp/b.png"]
        assert _tool_images({"ok": True, "result": {}}) == []

    def test_pin_images_tool_snapshots(self, tmp_path):
        """kept snapshot markers become synthetic user image messages
        after their tool-run; expired markers drop the pixels only."""
        from app.agent.loop import _pin_images
        png = tmp_path / "snap.png"
        png.write_bytes(b"\x89PNG" + b"x" * 40)
        msgs = [
            {"role": "user", "content": "look at it"},
            {"role": "assistant", "content": "", "tool_calls": []},
            {"role": "tool", "content": "{}",
             "_imgs": [{"path": str(png), "caption": "old snap"}]},
            {"role": "tool", "content": "{}", "name": "t2"},
            {"role": "assistant", "content": "rotating"},
            {"role": "tool", "content": "{}",
             "_imgs": [{"path": str(png), "caption": "new snap"}]},
            {"role": "tool", "content": "{}",
             "_imgs": [{"path": str(png), "caption": "newest"}]},
        ]
        run(_pin_images(msgs, []))
        assert not any("_imgs" in m for m in msgs)
        pins = [m for m in msgs if "images" in m]
        # _TOOL_IMAGE_KEEP drops the oldest marker; the two kept ones
        # share a tool-run so they group into one image message
        assert len(pins) == 1
        assert pins[0]["role"] == "user"
        assert len(pins[0]["images"]) == 2
        assert pins[0]["content"].startswith("[studio snapshot:")
        # synthetic user msgs land AFTER their tool-run, never inside
        roles = [m["role"] for m in msgs]
        tail = roles[-4:]
        assert tail == ["assistant", "tool", "tool", "user"]

    def test_history_marks_tool_images_only_for_vision(self):
        from app.agent.context import history_to_messages
        rows = [{"role": "tool", "content": "{}",
                 "meta": {"name": "studio_control", "call_id": "c1",
                          "images": [{"path": "/tmp/a.png"}]}}]
        plain = history_to_messages(rows)
        assert "_imgs" not in plain[0]
        vis = history_to_messages(rows, vision=True)
        assert vis[0]["_imgs"] == [{"path": "/tmp/a.png"}]

    def _answer_n_studio(self, ctx, n, reply):
        """Resolve n studio pendings as the UI would, in order."""
        from app.agent.tools.studio_ops import STUDIO

        async def answer():
            seen = 0
            for _ in range(800):
                pend = STUDIO.pending()
                if pend:
                    STUDIO.resolve(pend[0]["id"], reply,
                                   owner=ctx.user_id)
                    seen += 1
                    if seen == n:
                        return
                await asyncio.sleep(0.01)
            raise AssertionError(f"only {seen}/{n} studio commands opened")
        return answer()

    def test_studio_repeated_reads_collapse(self, ctx, store):
        """Two identical `state` reads — the second answers
        {unchanged: true} instead of resending the same blob."""
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([
            [FakeProvider.call("studio_control", action="state"),
             FakeProvider.done()],
            [FakeProvider.call("studio_control", action="state"),
             FakeProvider.done()],
            [FakeProvider.text("done")],
        ]))
        reply = {"ok": True, "target": "state",
                 "result": {"surfaces": {"x": 1}}}

        async def both():
            await asyncio.gather(
                runner._turn(ctx), self._answer_n_studio(ctx, 2, reply))
        run(both())

        tool = [m for m in _messages(store, sid) if m["role"] == "tool"]
        assert len(tool) == 2
        assert json.loads(tool[0]["content"])["result"]["surfaces"] \
            == {"x": 1}
        second = json.loads(tool[1]["content"])["result"]
        assert second["unchanged"] is True
        assert "act on" in second["hint"]

    def test_studio_writes_invalidate_the_read_cache(self, ctx, store):
        """A `call` between two reads re-primes the cache — the next
        identical read must see the post-write reply, not a stale
        'unchanged'."""
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting("agent.flags", {"permission_mode": "archmage"})
        runner = _runner(FakeProvider([
            [FakeProvider.call("studio_control", action="state"),
             FakeProvider.done()],
            [FakeProvider.call("studio_control", action="call",
                               target="ngl:v1",
                               payload={"op": "spin", "on": True}),
             FakeProvider.done()],
            [FakeProvider.call("studio_control", action="state"),
             FakeProvider.done()],
            [FakeProvider.text("done")],
        ]))
        reply = {"ok": True, "target": "state",
                 "result": {"surfaces": {"x": 1}}}

        async def both():
            await asyncio.gather(
                runner._turn(ctx), self._answer_n_studio(ctx, 3, reply))
        run(both())

        tool = [m for m in _messages(store, sid) if m["role"] == "tool"]
        assert len(tool) == 3
        third = json.loads(tool[2]["content"])["result"]
        assert third["surfaces"] == {"x": 1}

    def test_ask_user_round_trip(self, ctx, store, bus):
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([
            [FakeProvider.call("ask_user", question="which genome?",
                               options=["hg38", "mm10"])],
            [FakeProvider.text("using hg38")],
        ]))

        async def answer_soon():
            for _ in range(200):
                pend = [a for a in ASKS.pending() if a["kind"] == "question"]
                if pend:
                    break
                await asyncio.sleep(0.02)
            assert pend, "question ask never opened"
            ASKS.resolve(pend[0]["id"], {"answer": "hg38"})

        async def both():
            await asyncio.gather(runner._turn(ctx), answer_soon())
        run(both())

        tool = json.loads(_messages(store, sid)[1]["content"])
        assert tool["ok"]
        assert tool["result"]["answer"] == "hg38"
        assert bus.of_type("agent.ask")


class TestEnqueue:
    def test_busy_session_rechecks(self, ctx, store):
        """A second enqueue while running just marks the turn dirty —
        the driver re-checks history instead of double-running."""
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([[FakeProvider.text("ok")]]))

        async def go():
            runner.enqueue(ctx)
            assert sid in runner._tasks
            task = runner._tasks[sid]
            runner.enqueue(ctx)      # in-flight → dirty flag
            await task
            await asyncio.sleep(0)   # let _drive finish cleanup

        run(go())
        # the turn ran to completion; nothing left pending
        assert _messages(store, sid)[-1]["role"] == "assistant"

    def test_enqueue_reports_queued_vs_started(self, ctx, store):
        """The POST response's `queued` flag rides this return — True
        only when the message landed on a LIVE turn."""
        sid = _session(store)
        ctx.session_id = sid
        hang = asyncio.Event()

        class Hang(FakeProvider):
            async def stream(self, *a, **k):
                yield FakeProvider.text("partial")
                await hang.wait()

        runner = _runner(Hang([[]]))

        async def go():
            assert runner.enqueue(ctx) is False   # spawned a turn
            await asyncio.sleep(0.05)
            assert runner.enqueue(ctx) is True    # queued mid-turn
            runner.stop_turn(sid)
            task = runner._tasks.get(sid)
            if task:
                await task

        run(go())

    def test_post_message_response_marks_queued_steers(
            self, ctx, store):
        """…and service.post_message surfaces it — the client marks the
        bubble 'Queued' immediately instead of waiting for the turn's
        first event (seconds out on a thinking model)."""
        from app.routes.agent import service
        sid = _session(store)
        ctx.session_id = sid
        hang = asyncio.Event()

        class Hang(FakeProvider):
            async def stream(self, *a, **k):
                yield FakeProvider.text("partial")
                await hang.wait()

        runner = _runner(Hang([[]]))

        async def go():
            assert runner.enqueue(ctx) is False
            await asyncio.sleep(0.05)
            res = service.post_message(
                store, ctx.bus, sid, "while you're at it",
                enqueue=lambda s: runner.enqueue(ctx))
            assert res["queued"] is True
            assert res["user"]["content"] == "while you're at it"
            # a deferred opener persists at send position — meta.queued
            # lets the UI pin the bubble to its read point (started_at)
            # and open a fresh stats turn after the one it waited behind
            assert res["user"]["meta"]["queued"] is True
            row = store.list_agent_messages(sid)[-1]
            assert row["meta"]["queued"] is True
            runner.stop_turn(sid)
            task = runner._tasks.get(sid)
            if task:
                await task

        run(go())


class TestStop:
    def test_stop_turn_cancels_persists_row_and_ends(
            self, ctx, store, bus):
        """the composer stop button's backend: cancel the drive task,
        persist '_Stopped._', still broadcast turn_end so clients
        settle."""
        sid = _session(store)
        ctx.session_id = sid
        hang = asyncio.Event()

        class Hang(FakeProvider):
            async def stream(self, *a, **k):
                yield FakeProvider.text("partial")
                await hang.wait()      # never resolves — cancelled

        runner = _runner(Hang([[]]))

        async def go():
            runner.enqueue(ctx)
            await asyncio.sleep(0.05)  # let the turn start streaming
            assert runner.stop_turn(sid)
            task = runner._tasks.get(sid)
            if task:
                await task             # cancel is swallowed gracefully

        run(go())
        ends = bus.of_type("agent.turn_end")
        assert ends and ends[-1]["session_id"] == sid
        msgs = _messages(store, sid)
        assert msgs[-1]["role"] == "assistant"
        assert msgs[-1]["content"] == "_Stopped._"
        assert not runner.stop_turn(sid)   # nothing running → False

    def test_running_sessions_tracks_live_turns(self, ctx, store):
        """the /agent/running list — a closed tab's turn keeps running
        server-side, and refreshed windows re-seed the spinner from
        this."""
        sid = _session(store)
        ctx.session_id = sid
        hang = asyncio.Event()

        class Hang(FakeProvider):
            async def stream(self, *a, **k):
                yield FakeProvider.text("")
                await hang.wait()

        runner = _runner(Hang([[]]))
        assert runner.running_sessions() == []

        async def go():
            runner.enqueue(ctx)
            await asyncio.sleep(0.05)
            assert runner.running_sessions() == [sid]
            runner.stop_turn(sid)
            task = runner._tasks.get(sid)
            if task:
                await task
            await asyncio.sleep(0)

        run(go())
        assert runner.running_sessions() == []


class TestStopThenNewPrompt:
    """Stop / mid-turn sends must leave a transcript the provider
    accepts and must not trigger a redundant second turn."""

    def test_stop_during_tool_leaves_no_unanswered_calls(
            self, ctx, store):
        """Cancelling while a call is in flight (here: parked on an
        ask) used to leave an assistant tool_call with no tool row —
        OpenAI-wire providers 400 on the next prompt."""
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
        rows = _messages(store, sid)
        asked = {c["id"] for r in rows for c in (r.get("tool_calls") or [])}
        answered = {(r.get("meta") or {}).get("call_id")
                    for r in rows if r["role"] == "tool"}
        assert asked and asked <= answered

    def test_wire_repairs_unanswered_and_misordered_tool_calls(self):
        """history_to_messages is the safety net: a call with no tool
        row gets a synthetic one, and a tool row that landed AFTER a
        newer user message is moved back next to its assistant."""
        from app.agent.context import history_to_messages
        calls = [{"id": "c1", "type": "function",
                  "function": {"name": "x", "arguments": "{}"}},
                 {"id": "c2", "type": "function",
                  "function": {"name": "y", "arguments": "{}"}}]
        rows = [
            {"role": "user", "content": "go", "meta": {}},
            {"role": "assistant", "content": "", "tool_calls": calls,
             "meta": {}},
            {"role": "user", "content": "actually do Z", "meta": {}},
            {"role": "tool", "content": "{}",
             "meta": {"name": "x", "call_id": "c1"}},
        ]
        out = history_to_messages(rows)
        roles = [m["role"] for m in out]
        assert roles == ["user", "assistant", "tool", "tool", "user"]
        assert [m["tool_call_id"] for m in out if m["role"] == "tool"] == [
            "c1", "c2"]
        assert "skipped" in out[3]["content"]

    def test_mid_turn_message_waits_for_its_own_turn(
            self, ctx, store):
        """Strict queue: a message sent mid-turn stays invisible to the
        running turn — the re-drive reads it as the NEXT turn's opener,
        so the transcript never interleaves a steer mid-stream."""
        sid = _session(store)
        ctx.session_id = sid

        class Deferred(FakeProvider):
            async def stream(self, messages, **k):
                self.calls += 1
                self.saw_z.append(
                    any("also do Z" in (m.get("content") or "")
                        for m in messages))
                if self.calls == 1:
                    yield FakeProvider.call(
                        "file_op", action="ls", ws="", path=".")
                    yield FakeProvider.done()
                    # lands between step 1 and step 2 — but strict
                    # queueing keeps it out of this turn's context
                    store.append_agent_message(sid, "user", "also do Z")
                    runner.enqueue(ctx)
                else:
                    yield FakeProvider.text(f"answer {self.calls}")

        prov = Deferred([[]])
        prov.saw_z = []
        runner = _runner(prov)

        async def go():
            runner.enqueue(ctx)
            while sid in runner._tasks:
                await asyncio.sleep(0.02)

        run(go())
        # step 2 of turn 1 answers blind; turn 2 (call 3) reads the
        # waiting message as its opener — exactly once
        assert prov.calls == 3
        assert prov.saw_z == [False, False, True]

    def test_two_queued_messages_each_get_their_own_turn(
            self, ctx, store):
        """Two sends while a turn runs: the next turn admits only the
        OLDEST waiter — the second stays queued for the re-drive after,
        so each queued message owns a turn (and its stats) instead of
        collapsing into the first waiter's context."""
        sid = _session(store)
        ctx.session_id = sid

        class TwoQueued(FakeProvider):
            async def stream(self, messages, **k):
                self.calls += 1
                body = "\n".join(m.get("content") or ""
                                 for m in messages)
                self.seen.append(("do B" in body, "do C" in body))
                if self.calls == 1:
                    yield FakeProvider.call(
                        "file_op", action="ls", ws="", path=".")
                    yield FakeProvider.done()
                    # both land between step 1 and step 2 of turn 1
                    store.append_agent_message(sid, "user", "do B")
                    store.append_agent_message(sid, "user", "do C")
                    runner.enqueue(ctx)
                else:
                    yield FakeProvider.text(f"answer {self.calls}")

        prov = TwoQueued([[]])
        prov.seen = []
        runner = _runner(prov)

        async def go():
            runner.enqueue(ctx)
            while sid in runner._tasks:
                await asyncio.sleep(0.02)

        run(go())
        # turn 1: calls 1-2 blind to both. Turn 2 (call 3): sees B but
        # NOT C. Turn 3 (call 4): sees C (B is history by then)
        assert prov.calls == 4
        assert prov.seen == [
            (False, False), (False, False), (True, False), (True, True)]

    def test_read_stamp_broadcasts_the_patched_row(
            self, ctx, store, bus):
        """When a turn picks a queued row up, the loop re-broadcasts
        it as agent.message with meta.started_at — the live UI keeps a
        waiting bubble OUT of the transcript until exactly this
        broadcast, then pins it under the finished turn's stats. Each
        row is stamped once (idempotent across step re-reads)."""
        sid = _session(store)
        ctx.session_id = sid

        class Stamped(FakeProvider):
            async def stream(self, messages, **k):
                self.calls += 1
                if self.calls == 1:
                    yield FakeProvider.call(
                        "file_op", action="ls", ws="", path=".")
                    yield FakeProvider.done()
                    store.append_agent_message(
                        sid, "user", "queued one", meta={"queued": True})
                    runner.enqueue(ctx)
                else:
                    yield FakeProvider.text(f"answer {self.calls}")

        runner = _runner(Stamped([[]]))

        async def go():
            runner.enqueue(ctx)
            while sid in runner._tasks:
                await asyncio.sleep(0.02)

        run(go())
        stamps = [
            m for m in bus.of_type("agent.message")
            if m.get("role") == "user" and (m.get("meta") or {}).get(
                "started_at")
        ]
        # the queued row stamped exactly once — turn 1's step 2
        # re-reads history but must not re-broadcast it
        assert len(stamps) == 1
        assert stamps[0]["content"] == "queued one"
        assert stamps[0]["meta"]["queued"] is True
        assert stamps[0]["meta"]["started_at"]

    def test_cold_runner_sees_full_history_not_a_replay(
            self, ctx, store):
        """A session whose first turn lands on a runner that never
        drove it (backend restart, recovered orphan, routine turn in
        a foreign session) has no watermark — treating `id > seen` as
        'queued' admits only the OLDEST user row and re-drives once
        per historical prompt before reaching the new ask. Unmarked
        rows are consumed history, not waiters."""
        sid = _session(store)
        ctx.session_id = sid
        store.append_agent_message(sid, "user", "first ask")
        store.append_agent_message(sid, "assistant", "a1")
        store.append_agent_message(sid, "user", "second ask")
        store.append_agent_message(sid, "assistant", "a2")
        store.append_agent_message(sid, "user", "new ask")

        prov = FakeProvider([[FakeProvider.text("ok")]])
        runner = _runner(prov)

        async def go():
            runner.enqueue(ctx)
            while sid in runner._tasks:
                await asyncio.sleep(0.02)

        run(go())
        assert prov.calls == 1
        body = "\n".join(m.get("content") or ""
                         for m in prov.seen_messages[0])
        for text in ("first ask", "second ask", "new ask"):
            assert text in body

    def test_cold_runner_still_queues_marked_waiters(
            self, ctx, store):
        """Restart mid-queue — rows that genuinely waited (meta.queued,
        never read) still get one turn each; cold-start changes which
        rows count as waiters, not the one-per-turn rule. The pickup's
        read_after anchors it at the last history row it was read
        after."""
        sid = _session(store)
        ctx.session_id = sid
        store.append_agent_message(sid, "user", "old ask")
        a1 = store.append_agent_message(sid, "assistant", "a1")
        store.append_agent_message(
            sid, "user", "waiter B", meta={"queued": True})
        store.append_agent_message(
            sid, "user", "waiter C", meta={"queued": True})

        prov = FakeProvider([[FakeProvider.text("ok")]])
        runner = _runner(prov)

        async def go():
            runner.enqueue(ctx)
            while sid in runner._tasks:
                await asyncio.sleep(0.02)

        run(go())
        assert prov.calls == 2

        def has(text, i):
            return text in "\n".join(m.get("content") or ""
                                     for m in prov.seen_messages[i])
        assert has("old ask", 0) and has("waiter B", 0)
        assert not has("waiter C", 0)
        assert has("waiter C", 1)

        rows = {r["content"]: r for r in store.list_agent_messages(sid)}
        assert rows["waiter B"]["meta"]["read_after"] == a1["id"]
        assert rows["waiter B"]["meta"]["started_at"]
        assert rows["waiter C"]["meta"]["read_after"] > a1["id"]
        # history rows are not pickups — no re-stamps, no re-ordering
        assert "started_at" not in (rows["old ask"].get("meta") or {})

    def test_message_the_model_never_saw_is_rerun(self, ctx, store):
        """…a message that lands after the first history build is held
        out of the running turn entirely, then gets its own turn."""
        sid = _session(store)
        ctx.session_id = sid

        class Late(FakeProvider):
            async def stream(self, messages, **k):
                self.calls += 1
                if self.calls == 1:
                    store.append_agent_message(sid, "user", "one more")
                    runner.enqueue(ctx)
                yield FakeProvider.text(f"answer {self.calls}")

        prov = Late([[]])
        runner = _runner(prov)

        async def go():
            runner.enqueue(ctx)
            while sid in runner._tasks:
                await asyncio.sleep(0.02)

        run(go())
        # turn 1 answers without it (call 1), the deferred opener gets
        # turn 2 (call 2 → "answer 2")
        assert prov.calls == 2
        assert _messages(store, sid)[-1]["content"] == "answer 2"

    def test_stop_then_immediate_prompt_has_no_stopped_row_after_it(
            self, ctx, store, bus):
        """Stop, then send before the cancel unwinds: the '_Stopped._'
        row used to land AFTER the new user message, so the rerun saw
        its own 'stopped' as the last word and ignored the prompt."""
        sid = _session(store)
        ctx.session_id = sid
        hang = asyncio.Event()

        class Hang(FakeProvider):
            async def stream(self, *a, **k):
                self.calls += 1
                if self.calls == 1:
                    yield FakeProvider.text("partial")
                    await hang.wait()
                else:
                    yield FakeProvider.text("fresh answer")

        runner = _runner(Hang([[]]))

        async def go():
            runner.enqueue(ctx)
            await asyncio.sleep(0.05)
            runner.stop_turn(sid)
            store.append_agent_message(sid, "user", "new prompt")
            runner.enqueue(ctx)          # cancel not unwound yet → dirty
            while sid in runner._tasks:
                await asyncio.sleep(0.02)

        run(go())
        rows = _messages(store, sid)
        assert rows[-1]["content"] == "fresh answer"
        new_at = next(i for i, r in enumerate(rows)
                      if r["content"] == "new prompt")
        assert all(r["content"] != "_Stopped._" for r in rows[new_at:])
        # the UI never saw an idle gap between the stopped turn and
        # the rerun — only the final settle publishes turn_end
        assert len(bus.of_type("agent.turn_end")) == 1


class TestUnlimitedByDefault:
    def test_no_step_or_token_ceiling_unless_opted_in(self):
        import math
        import app.agent.loop as loop_mod
        assert loop_mod.MAX_STEPS == math.inf
        assert loop_mod.TURN_TOKEN_BUDGET == math.inf

    def test_env_overrides_parse(self, monkeypatch):
        import math
        from app.agent.loop import _limit
        monkeypatch.setenv("SORCERY_X", "50")
        assert _limit("SORCERY_X", math.inf) == 50
        monkeypatch.setenv("SORCERY_X", "unlimited")
        assert _limit("SORCERY_X", 5) == math.inf
        monkeypatch.setenv("SORCERY_X", "garbage")
        assert _limit("SORCERY_X", 7) == 7

    def test_a_long_read_chain_is_never_cut_off(
            self, ctx, store, ws_id):
        """60 consecutive reads — twice the old ceiling — all run and
        the turn ends with the model's own answer."""
        sid = _session(store)
        ctx.session_id = sid
        ctx.files.write(ctx.files.resolve(ws_id, "x.txt"), b"data")
        step = [FakeProvider.call("file_op", action="stat", ws=ws_id,
                                  path="x.txt"),
                FakeProvider.done(prompt_tokens=1, eval_tokens=1)]
        runner = _runner(FakeProvider([step] * 60 + [
            [FakeProvider.text("all done")]]))
        run(runner._turn(ctx))
        msgs = _messages(store, sid)
        assert sum(1 for m in msgs if m["role"] == "tool") == 60
        assert msgs[-1]["content"] == "all done"


class TestStreamBudgetRetry:
    def test_budget_retry_starts_clean(self, ctx, store, monkeypatch):
        """A stream that drips past STREAM_STEP_BUDGET is retried from
        scratch — the partial text of the stalled attempt must not
        leak into the final answer."""
        import app.agent.loop as loop_mod
        monkeypatch.setattr(loop_mod, "STREAM_STEP_BUDGET", 0.05)
        monkeypatch.setattr(loop_mod, "RETRY_CAP_SECS", 0.01)
        sid = _session(store)
        ctx.session_id = sid

        class Drip(FakeProvider):
            async def stream(self, messages, **k):
                self.calls += 1
                if self.calls == 1:
                    yield FakeProvider.text("partial ")
                    await asyncio.sleep(0.1)
                    yield FakeProvider.text("never-final")
                    return
                yield FakeProvider.text("clean answer")

        prov = Drip([[]])
        run(_runner(prov)._turn(ctx))
        last = _messages(store, sid)[-1]
        assert prov.calls == 2
        assert last["content"] == "clean answer"


class TestSessionTitling:
    """Untitled sessions get named once the turn settles — model call
    on the `## title` utility prompt, mechanical truncation when the
    model can't answer, never clobbering a user's rename."""

    def test_untitled_session_is_named_from_the_ask(
            self, ctx, store, bus):
        sid = store.create_agent_session(model="q:test")["id"]
        ctx.session_id = sid
        store.append_agent_message(
            sid, "user", "run an end to end rna seq analysis")

        runner = _runner(FakeProvider([
            [FakeProvider.text("working on it"), FakeProvider.done()],
            [FakeProvider.text('"RNA-seq analysis."'),
             FakeProvider.done()],
        ]))
        run(runner._drive(ctx))

        assert store.get_agent_session(sid)["title"] == "RNA-seq analysis"
        # the tab strip renames via the same event patch_session uses
        assert bus.of_type("agent.session")[-1]["title"] \
            == "RNA-seq analysis"

    def test_model_failure_falls_back_to_the_ask_text(
            self, ctx, store, bus):
        sid = store.create_agent_session(model="q:test")["id"]
        ctx.session_id = sid
        store.append_agent_message(
            sid, "user", "compare boltz outputs against reference pdb")

        runner = _runner(FakeProvider([
            [FakeProvider.text("ok"), FakeProvider.done()],
            [FakeProvider.error("provider down")],
        ]))
        run(runner._drive(ctx))

        assert store.get_agent_session(sid)["title"] == \
            "compare boltz outputs against reference pdb"

    def test_named_session_skips_the_title_call(self, ctx, store):
        sid = _session(store)          # helper seeds title="t"
        ctx.session_id = sid
        store.append_agent_message(sid, "user", "hello")

        prov = FakeProvider([[
            FakeProvider.text("hi"), FakeProvider.done()]])
        run(_runner(prov)._drive(ctx))

        assert prov.calls == 1         # turn only — no extra call
        assert store.get_agent_session(sid)["title"] == "t"

    def test_clean_strips_quotes_punctuation_and_bounds_length(self):
        from app.agent.title import TITLE_MAX, _clean
        assert _clean('  "RNA-seq pipeline."\nextra line') \
            == "RNA-seq pipeline"
        long_title = _clean("word " * 40)
        assert 0 < len(long_title) <= TITLE_MAX
        assert not long_title.endswith((" ", "."))

    def test_auto_titled_session_retitles_as_the_task_lands(
            self, ctx, store, bus):
        """The regression: a greeting title ("hii who are you ?" — the
        frontend's first-message truncation) must be REPLACED once the
        real task arrives, not frozen forever."""
        sid = store.create_agent_session(
            title="hii who are you ?", model="q:test")["id"]
        ctx.session_id = sid
        store.append_agent_message(sid, "user", "hii who are you ?")
        store.append_agent_message(
            sid, "user", "plan me an rna seq pipeline for my dataset")

        runner = _runner(FakeProvider([
            [FakeProvider.text("planning it"), FakeProvider.done()],
            [FakeProvider.text("RNA-seq pipeline plan"),
             FakeProvider.done()],
        ]))
        run(runner._drive(ctx))

        assert store.get_agent_session(sid)["title"] \
            == "RNA-seq pipeline plan"

    def test_user_owned_title_is_never_rewritten(self, ctx, store, bus):
        """A deliberate rename survives every later turn."""
        sid = store.create_agent_session(
            title="My thesis analysis", model="q:test")["id"]
        ctx.session_id = sid
        store.append_agent_message(sid, "user", "hii who are you ?")

        prov = FakeProvider([[
            FakeProvider.text("hi"), FakeProvider.done()]])
        run(_runner(prov)._drive(ctx))

        assert store.get_agent_session(sid)["title"] == "My thesis analysis"
        assert prov.calls == 1        # never even asked the model


class TestResumeClaims:
    """Restart-resume bookkeeping — graceful shutdowns resume forever,
    hard crashes still count against RESUME_MAX."""

    def test_mark_graceful_flags_dicts_only(self):
        from app.agent.loop import _mark_graceful
        assert _mark_graceful(None) is None
        assert _mark_graceful("x") == "x"
        assert _mark_graceful({"attempts": 2})["graceful"] is True

    def test_stop_marks_live_claims_graceful(self, ctx, store):
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting(f"agent.exec.{sid}", {"attempts": 2})
        runner = _runner(FakeProvider([[]]))
        runner._live[sid] = ctx
        runner.stop()
        assert store.get_setting(
            f"agent.exec.{sid}")["graceful"] is True

    def test_stop_never_fabricates_a_claim(self, ctx, store):
        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(FakeProvider([[]]))
        runner._live[sid] = ctx      # live-looking, no claim row
        runner.stop()
        assert not store.get_setting(f"agent.exec.{sid}")

    def test_claim_bump_accrues_on_fresh_claim(self, ctx, store):
        import time
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting(f"agent.exec.{sid}",
                          {"attempts": 2, "started_at": time.time()})
        _runner(FakeProvider([[]]))._claim(ctx)
        assert store.get_setting(
            f"agent.exec.{sid}")["attempts"] == 3

    def test_claim_bump_resets_on_graceful(self, ctx, store):
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting(f"agent.exec.{sid}",
                          {"attempts": 9, "graceful": True})
        _runner(FakeProvider([[]]))._claim(ctx)
        claim = store.get_setting(f"agent.exec.{sid}")
        assert claim["attempts"] == 1
        assert "graceful" not in claim

    def test_claim_bump_resets_on_stale_claim(self, ctx, store):
        import time
        from app.agent.loop import RESUME_STALE_S
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting(
            f"agent.exec.{sid}",
            {"attempts": 9,
             "started_at": time.time() - RESUME_STALE_S - 5})
        _runner(FakeProvider([[]]))._claim(ctx)
        assert store.get_setting(
            f"agent.exec.{sid}")["attempts"] == 1

    def _state(self, tmp_path, runner, store, ctx):
        """Minimal app.state for recover_turns — a fake UserContext
        serving the test store, users map, and the CollectBus."""
        import types
        (tmp_path / "users" / ctx.user_id).mkdir(parents=True)

        class _UCtx:
            data_dir = tmp_path
            def store_for(self, uid): return store
            def workspaces_for(self, uid, home): return ctx.workspaces
            def files_for(self, uid, home): return ctx.files

        return types.SimpleNamespace(
            agent_runner=runner,
            user_ctx=_UCtx(),
            users=types.SimpleNamespace(
                get=lambda uid: {"home_dir": None, "os_username": None}),
            bus=ctx.bus,
            terminal=None,
            packages=None)

    def test_sweep_resumes_graceful_claim_over_ceiling(
            self, ctx, store, tmp_path, monkeypatch):
        from app.routes.agent import service
        sid = _session(store)
        ctx.session_id = sid
        store.append_agent_message(sid, "user", "keep building")
        store.set_setting(f"agent.exec.{sid}",
                          {"attempts": 9, "graceful": True})
        runner = _runner(FakeProvider([[
            FakeProvider.text("resumed ok"), FakeProvider.done()]]))
        state = self._state(tmp_path, runner, store, ctx)
        monkeypatch.setattr(service, "turn_context", lambda *a: ctx)

        async def sweep_and_drain():
            n = service.recover_turns(state)
            for _ in range(50):
                if not runner._tasks.get(sid, None) or \
                        runner._tasks[sid].done():
                    break
                await asyncio.sleep(0.02)
            return n
        assert run(sweep_and_drain()) == 1
        # the resumed turn ran to settle — claim released, reply kept
        assert store.get_setting(f"agent.exec.{sid}") is None
        assert "resumed ok" in [m["content"] for m in _messages(store, sid)]

    def test_sweep_terminalises_unmarked_claim_over_ceiling(
            self, ctx, store, tmp_path, monkeypatch):
        from app.routes.agent import service
        sid = _session(store)
        ctx.session_id = sid
        store.set_setting(f"agent.exec.{sid}", {"attempts": 9})
        runner = _runner(FakeProvider([[]]))
        state = self._state(tmp_path, runner, store, ctx)
        monkeypatch.setattr(service, "turn_context", lambda *a: ctx)
        assert service.recover_turns(state) == 0
        # ceiling hit — honest interrupted row, claim cleared
        assert store.get_setting(f"agent.exec.{sid}") is None
        msgs = _messages(store, sid)
        assert "Interrupted by a restart" in msgs[-1]["content"]
