# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""REPRO — mid-stream stall / mid-stream error behavior.

Two reported symptoms: "stops streaming in the middle of the chat"
and "takes too much time to reply". These tests pin down what the
loop actually does in those cases so we can see the gaps.
"""

import asyncio
import time

import pytest

from app.agent.loop import AgentRunner
from app.agent.providers import ModelRegistry
from app.agent.providers.base import ModelInfo, StreamEvent

from agent.fakes import FakeProvider, run


def _runner(provider):
    reg = ModelRegistry(providers=[provider])
    reg._cache["q:test"] = (ModelInfo(
        name="q:test", provider="ollama",
        context_length=32768, supports_tools=True), 1e18)
    return AgentRunner(reg)


def _session(store, model="q:test"):
    return store.create_agent_session(title="t", model=model)["id"]


class TestMidStreamError:
    def test_partial_text_survives_an_upstream_error(
            self, ctx, store, bus):
        """Stream delivered visible text, THEN the upstream died
        (gateway's 'upstream failure' SSE error). What lands on disk?"""
        sid = _session(store)
        ctx.session_id = sid
        prov = FakeProvider([[
            FakeProvider.text("Here is the first half of the answer "),
            FakeProvider.text("with more streamed text "),
            FakeProvider.error("upstream failure"),
        ]])
        run(_runner(prov)._turn(ctx))

        msgs = [m for m in store.list_agent_messages(sid)
                if m["role"] == "assistant"]
        assert len(msgs) == 1
        print("\n--- persisted assistant row after mid-stream error ---")
        print(repr(msgs[0]["content"]))
        print("meta:", msgs[0].get("meta"))
        # what the user watched stream vs what got kept:
        streamed = "".join(d["text"] for d in bus.of_type("agent.delta"))
        print("streamed text user saw:", repr(streamed))
        print("partial preserved in row:",
              "first half" in msgs[0]["content"])


class TestMidStreamStall:
    def test_stall_has_no_watchdog(self, ctx, store, bus, monkeypatch):
        """Provider yields one delta then goes silent FOREVER. The only
        guard is STREAM_STEP_BUDGET — but it's checked inside the
        async-for, i.e. only when an event ARRIVES. A silent stream
        never trips it; shrink the budget and show the turn still
        hangs (in production the only bound is httpx read=180s/300s)."""
        import app.agent.loop as loop_mod
        monkeypatch.setattr(loop_mod, "STREAM_STEP_BUDGET", 0.2)

        class Stall(FakeProvider):
            async def stream(self, *a, **k):
                yield FakeProvider.text("half an ")
                await asyncio.sleep(30)      # upstream went silent

        sid = _session(store)
        ctx.session_id = sid
        runner = _runner(Stall([[]]))

        async def go():
            t0 = time.monotonic()
            task = asyncio.create_task(runner._turn(ctx))
            await asyncio.sleep(1.0)         # >> STREAM_STEP_BUDGET
            alive = task.done() is False
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            return alive, time.monotonic() - t0

        hung, elapsed = run(go())
        print(f"\nSTREAM_STEP_BUDGET=0.2s, turn still alive after 1s: "
              f"{hung} (dead air would run to httpx read timeout)")
        assert hung, "expected the stall to outlive the step budget"

    def test_budget_only_trips_on_next_event(
            self, ctx, store, bus, monkeypatch):
        """Same stall, but the stream DOES wake up after the silence —
        now the budget check fires on the next event. Shows the check
        is per-event, not a timer."""
        import app.agent.loop as loop_mod
        monkeypatch.setattr(loop_mod, "STREAM_STEP_BUDGET", 0.3)
        monkeypatch.setattr(loop_mod, "RETRY_CAP_SECS", 0)
        monkeypatch.setattr(loop_mod.random, "random", lambda: 0.0)

        class Drip(FakeProvider):
            async def stream(self, *a, **k):
                yield FakeProvider.text("start ")
                await asyncio.sleep(0.5)     # > budget, then resumes
                yield FakeProvider.text("end")

        sid = _session(store)
        ctx.session_id = sid
        prov = Drip([[FakeProvider.text("recovered"),
                      FakeProvider.done()]])
        run(_runner(prov)._turn(ctx))

        retries = bus.of_type("agent.retry")
        print("\nretries after a 0.5s mid-stream silence "
              f"(budget 0.3s): {[r['reason'] for r in retries]}")
        last = store.list_agent_messages(sid)[-1]
        print("final row:", repr(last["content"]))


class TestReasoningVisibility:
    """The invisible-think stall: a reasoning-first stream used to
    produce ZERO bus events for its whole chain-of-thought — the
    spinner looked frozen for the whole reasoning phase. After the
    delta.reasoning parse fix, every reasoning chunk must surface as
    agent.thinking with a real timestamp."""

    def test_thinking_events_arrive_with_timing(
            self, ctx, store, bus):
        """Multiple scripted runs: each publishes thinking deltas
        immediately — first bus event lands at the first reasoning
        token, not at the first content token."""
        sid = _session(store)
        ctx.session_id = sid
        provider = FakeProvider([[
            StreamEvent(kind="thinking", text="reason step 1 "),
            StreamEvent(kind="thinking", text="reason step 2 "),
            StreamEvent(kind="thinking", text="reason step 3 "),
            FakeProvider.text("the answer"),
            FakeProvider.done(eval_tokens=40),
        ]])
        run(_runner(provider)._turn(ctx))

        thinking = bus.of_type("agent.thinking")
        assert thinking, "reasoning must surface as thinking events"
        # thinking precedes content — the 'stall' is now a live feed
        assert thinking[0]["text"] == "reason step 1 "
        last = store.list_agent_messages(sid)[-1]
        assert "reason step" in (
            (last.get("meta") or {}).get("thinking") or "")

    def test_multiple_runs_token_gap_stats(self, ctx, store, bus):
        """Several scripted streams; measures per-chunk inter-arrival
        gaps through the loop — the number that decides whether a
        stall is provider-side (chunk gap) or client-side (invisible
        chunk kind)."""
        import statistics

        class MultiRun(FakeProvider):
            pass

        stats = []
        for run_i in range(5):
            sid = _session(store)
            ctx.session_id = sid
            bus.events.clear()
            n_reason = 8 + run_i
            script = ([StreamEvent(kind="thinking",
                                   text=f"r{i} ") for i in range(n_reason)]
                      + [FakeProvider.text(f"tok{i} ")
                         for i in range(4)]
                      + [StreamEvent(kind="finish", text="stop"),
                         FakeProvider.done(eval_tokens=30)])
            run(_runner(MultiRun([script]))._turn(ctx))
            ts = [t for t, kind, _ in bus.events
                  if kind in ("agent.thinking", "agent.delta")]
            gaps = [round(b - a, 4) for a, b in zip(ts, ts[1:])]
            stats.append({
                "run": run_i,
                "events": len(ts),
                "first_event_s": round(ts[0], 4) if ts else None,
                "max_gap_s": max(gaps) if gaps else 0,
                "median_gap_s": round(
                    statistics.median(gaps), 4) if gaps else 0,
            })
        for s in stats:
            print(f"  run {s['run']}: {s['events']} visible events, "
                  f"first at {s['first_event_s']}s, "
                  f"median gap {s['median_gap_s']}s, "
                  f"worst {s['max_gap_s']}s")
        # every run surfaced events from chunk one — no invisible phase
        assert all(s["events"] >= 12 for s in stats)
        # scripted (zero-delay) provider → gaps are pure loop overhead
        assert all(s["max_gap_s"] < 0.5 for s in stats)
