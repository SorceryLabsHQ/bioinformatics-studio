# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""AgentRunner — the turn loop.

One user message in, a streamed assistant turn out: deltas publish
over the bus as they arrive, tool calls run through gate -> dispatch
-> persisted tool rows, and the loop iterates until the model stops
asking for tools. The durable contract never changes: every row the
UI renders is committed to the store BEFORE it's broadcast, so a
reconnecting client replaying GET /sessions/{id} sees exactly what a
live subscriber saw.

Guardrails (AGENT_CONTROL_PLANE §3c):
  - step cap: a turn can't burn forever
  - doom loop: same tool+args repeated -> steer, then hard stop
  - flags read per-call: mid-turn mode changes take effect immediately
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import math
import os
import random
import time
import uuid
from pathlib import Path
from typing import Any

from . import capture
from . import cron as _cron
from .compaction import compact
from .context import compose_system_parts, history_to_messages
from .gate import (ASKS, MODE_ORDER, call_class, decide, grant,
                   new_permission_ask)
from .prompts import prompt_json
from .providers import ModelRegistry, ToolCall
from .retry import _transient as _is_transient
from .title import title_session
from .tasks import TASKS
from .tools import Pending, ToolContext, dispatch, err, task_ops, tool_schemas

log = logging.getLogger(__name__)


def _new_tokens(usage: dict[str, Any], prev_prompt: int) -> int:
    """Budget charge for one model step: the first prompt in full, later
    steps only their prompt GROWTH (new results/history) plus the
    generated tokens. Compaction can shrink the prompt — never negative."""
    prompt = int(usage.get("prompt_tokens", 0) or 0)
    grown = prompt if not prev_prompt else max(0, prompt - prev_prompt)
    return grown + int(usage.get("eval_tokens", 0) or 0)

def _limit(name: str, default: float) -> float:
    """Env-tunable ceiling — 0/inf/none/unlimited lift it entirely."""
    raw = os.environ.get(name, "").strip().lower()
    if not raw:
        return default
    if raw in ("0", "inf", "none", "unlimited"):
        return math.inf
    try:
        return int(raw)
    except ValueError:
        return default


# Unlimited by default — a research task can legitimately run for days.
# Runaways are still caught by the doom guard (identical MUTATING calls)
# and context compaction keeps the transcript bounded. Set
# SORCERY_AGENT_MAX_STEPS / SORCERY_AGENT_TOKEN_BUDGET to a number to
# cap a deployment (cron/subagent-heavy servers, say).
MAX_STEPS = _limit("SORCERY_AGENT_MAX_STEPS", math.inf)  # tool calls per turn
# identical MUTATING calls before we steer / stop — env-tunable like
# MAX_STEPS; SORCERY_AGENT_DOOM_STOP=none lifts the hard stop (the
# fix-and-recast sig already exempts calls whose inputs changed)
DOOM_STEER_AT = _limit("SORCERY_AGENT_DOOM_STEER", 3)
DOOM_STOP_AT = _limit("SORCERY_AGENT_DOOM_STOP", 6)
# NEW tokens per turn: the first prompt in full, then only each step's
# growth + generated tokens (re-sending the system prompt every step is
# a fixed cost, not progress).
TURN_TOKEN_BUDGET = _limit("SORCERY_AGENT_TOKEN_BUDGET", math.inf)
MAX_EMPTY_NUDGES = 2         # empty replies earn a nudge, then we stop
STUDIO_REPLY_TIMEOUT = float(os.environ.get("SORCERY_STUDIO_TIMEOUT", "20"))
# studio actions that only observe — identical repeats can collapse
# (focus/select/reveal are "read"-classed for permissions but DO move
# the UI, so they stay out)
_STUDIO_READS = frozenset({"list", "find", "state"})
# a human-bound ask can't hang a turn forever — cron and subagent
# turns have no one watching, and even watched asks shouldn't pin a
# session open for days
ASK_TIMEOUT = float(os.environ.get("SORCERY_ASK_TIMEOUT", "900"))
_ASK_TIMED_OUT = object()
# transient stream failures (429, 5xx, dropped connections) earn
# bounded retries with a visible countdown — a z.ai rate limit clears
# on its own; dying on the first one just loses the whole turn
RETRY_MAX = int(os.environ.get("SORCERY_AGENT_RETRY_MAX", "6"))
RETRY_CAP_SECS = 30.0
# one provider call's wall-clock ceiling — per-read timeouts only see
# SILENCE; a drip-generating stream (thinking tokens every <180s) can
# stall a step forever. Exceeding it earns a counted retry like any
# other transient, not a stuck turn.
STREAM_STEP_BUDGET = float(
    os.environ.get("SORCERY_AGENT_STREAM_BUDGET", "300"))
# cap-exhaustion escape: a reasoning model can spend the whole output
# budget on chain-of-thought (measured: glm-5.3-flash burns all 8192
# tokens on a ~30k-token tool prompt, every effort level). One retry
# at a bigger cap lets the reply actually emerge — a blind nudge just
# resends the identical doomed call. Bounded: once per step.
CAP_ESCALATION_TOKENS = 32768
# title generation at turn end mustn't stall teardown — the reply is
# already persisted, a slow utility call just delays turn_end
TITLE_TIMEOUT = 30.0
# exec-claim settings prefix + restart-resume attempt ceiling
_CLAIM_KEY = "agent.exec"
RESUME_MAX = int(os.environ.get("SORCERY_AGENT_RESUME_MAX", "3"))
# a claim whose last start is older than this resumes with a fresh
# budget — dying long after boot is a restart, not a crash loop
RESUME_STALE_S = float(os.environ.get("SORCERY_AGENT_RESUME_STALE_S", "300"))
# role-leak signatures small models emit mid-answer — stripped before
# anything persists (the old module's SIGNATURE_PATTERNS, kept because
# 0.8B-class models do leak these)
SIGNATURE_PATTERNS = ("--8<--", "Assistant:", "Human:", "AI: ")
DEFAULT_MODEL_ENV = "SORCERY_AGENT_MODEL"
FALLBACK_MODELS_ENV = "SORCERY_AGENT_FALLBACK_MODELS"
# ollama auto-pin ceiling: the probed context_length can be 256k+, and
# llama.cpp preallocates the KV cache proportional to num_ctx — a
# 262144 window is ~3GB of KV alone on a 4GB desktop GPU, which forces
# most layers back onto the CPU (measured: 5/25 layers offloaded,
# 41% CPU). 32k keeps the reachable window far past any real turn
# while fitting weights+KV+compute buffers in consumer VRAM. An
# explicit flags/meta num_ctx still wins — this caps only the auto
# path; SORCERY_OLLAMA_MAX_CTX overrides for big-GPU hosts.
OLLAMA_AUTO_CTX_CAP = int(
    os.environ.get("SORCERY_OLLAMA_MAX_CTX", "32768"))


def _clean_output(text: str) -> str:
    """Decontaminate model output — drop role-leak signatures the
    model picked up from training data. Deltas streamed live; the
    persisted row is the authority, so clean at persist time."""
    if not text:
        return text
    kept = [ln for ln in text.split("\n")
            if not any(ln.lstrip().startswith(p)
                       for p in SIGNATURE_PATTERNS)]
    return "\n".join(kept)


def _fallback_model(flags: dict[str, Any], tried: str) -> str | None:
    chain = list(flags.get("fallback_models")
                 or os.environ.get(FALLBACK_MODELS_ENV, "")
                 .split(","))
    for m in chain:
        m = m.strip()
        if m and m != tried:
            return m
    return None


def _mark_graceful(cur: dict | None) -> dict | None:
    """Flag an exec claim as clean-shutdown — the boot sweep resumes
    graceful claims regardless of attempt count. Never fabricates a
    claim: a settled turn has none to mark (returned None writes a
    null the sweep skips)."""
    if not isinstance(cur, dict):
        return cur
    c = dict(cur)
    c["graceful"] = True
    return c


def _model_missing(error: str) -> bool:
    e = (error or "").lower()
    return any(s in e for s in
               ("not found", "no such model", "404", "does not exist"))


class AgentRunner:
    def __init__(self, registry: ModelRegistry,
                 capture=None) -> None:
        self.registry = registry
        self._capture = capture
        self._tasks: dict[str, asyncio.Task] = {}
        self._dirty: set[str] = set()
        # highest message id the model has been shown, per session —
        # a queued user message newer than this still needs its own
        # turn; one at or below it was already answered mid-turn
        self._seen: dict[str, int] = {}
        # current step's streamed-but-unpersisted text per session —
        # a cancel mid-stream keeps it as an interrupted row instead
        # of losing tokens the user watched arrive
        self._inflight: dict[str, dict[str, str]] = {}
        # repeated identical studio reads (same action+target+payload,
        # same reply) collapse to a sentinel — Mol*'s RepeatedReads;
        # any non-read action for the session invalidates the cache
        self._studio_reads: dict[tuple, str] = {}
        # sid → ctx for turns with a live task — lets stop() flag
        # their exec claims as graceful so the boot sweep resumes
        # them regardless of attempt count
        self._live: dict[str, ToolContext] = {}
        # per-user service ctxs, cached as turns arrive — the cron
        # scheduler ticks them to fire persisted schedules; a user with
        # no turns yet has no handles, so their entries wait (cron.py)
        self._ctxs: dict[str, ToolContext] = {}
        self._cron = _cron.CronScheduler(
            ctxs=lambda: list(self._ctxs.values()),
            spawn_turn=lambda c, text, name:
                task_ops.spawn_subagent_turn(c, text, name),
            interval=float(os.environ.get("SORCERY_CRON_TICK", "1.0")))

    def stop(self) -> None:
        self._cron.stop()
        # graceful shutdown — flag live exec claims so the boot sweep
        # resumes them unconditionally; an UNMARKED surviving claim
        # means the process died mid-turn and still counts toward
        # RESUME_MAX. Marking is best-effort: the claim is the data,
        # a lost mark just falls back to attempt counting.
        for ctx in list(self._live.values()):
            try:
                ctx.store.update_setting_json(
                    f"{_CLAIM_KEY}.{ctx.session_id}", _mark_graceful)
            except Exception:
                pass

    def enqueue(self, ctx: ToolContext) -> bool:
        """A new user message landed for ctx.session_id — start a turn,
        or mark the running turn to re-check history when it finishes
        (messages persist first, so the rerun sees them). True when the
        message QUEUED onto a live turn — the caller can tell the client
        'accepted but not being read yet' without waiting for an event."""
        ctx.runner = self   # task_op subagents spawn through this
        TASKS.bind()        # tool threads hop back to this loop to spawn
        self._ctxs[ctx.user_id] = ctx
        self._cron.start()
        try:
            self._loop = asyncio.get_running_loop()
        except RuntimeError:
            pass
        sid = ctx.session_id
        task = self._tasks.get(sid)
        if task is not None and not task.done():
            self._dirty.add(sid)
            return True
        self._tasks[sid] = asyncio.create_task(self._drive(ctx))
        self._live[sid] = ctx
        return False

    def enqueue_threadsafe(self, ctx: ToolContext) -> bool:
        """Enqueue from anywhere — the boot recovery sweep runs inside
        the lifespan's loop, but a probe or worker thread has none;
        hop to the loop the first live enqueue bound. False when no
        loop exists to drive the turn."""
        try:
            asyncio.get_running_loop()
            self.enqueue(ctx)
            return True
        except RuntimeError:
            pass
        loop = getattr(self, "_loop", None)
        if loop is None or loop.is_closed():
            return False
        loop.call_soon_threadsafe(self.enqueue, ctx)
        return True

    def stop_turn(self, session_id: str) -> bool:
        """Cancel a running turn — CancelledError lands inside _drive,
        whose finally still publishes turn_end so every client settles."""
        task = self._tasks.get(session_id)
        if task is None or task.done():
            return False
        task.cancel()
        return True

    def running_sessions(self) -> list[str]:
        """Session ids with a live turn — a closed/archived chat tab
        keeps its backend turn running, and a refreshed window needs
        this list to re-show the spinner."""
        return [sid for sid, t in self._tasks.items() if not t.done()]

    async def _drive(self, ctx: ToolContext) -> None:
        sid = ctx.session_id
        # write-ahead claim: process death mid-turn leaves the marker,
        # and the boot sweep resumes the session (see service.recover)
        self._claim(ctx)
        try:
            while True:
                self._dirty.discard(sid)
                await self._turn(ctx)
                # queued mid-turn — but a step that already re-read
                # history HAS answered it (steering); only a message
                # newer than the last read earns another turn. Strict
                # queueing can also leave a waiting row unseen when a
                # second message queued BEHIND the one this turn just
                # admitted — dirty flag or not, unseen decides
                if not await asyncio.to_thread(self._unseen_user, ctx):
                    self._dirty.discard(sid)
                    break
        except asyncio.CancelledError:
            # tokens the user watched stream are data — keep them as an
            # interrupted reply instead of letting the turn vanish
            partial = self._inflight.pop(sid, None) or {}
            if (partial.get("buf") or "").strip():
                pmeta: dict[str, Any] = {"interrupted": True}
                if (partial.get("thinking") or "").strip():
                    pmeta["thinking"] = partial["thinking"]
                self._reply(ctx, {
                    "role": "assistant",
                    "content": _clean_output(partial["buf"]),
                    "meta": pmeta,
                })
            # stopped by the user — resolve this session's pending asks
            # (their futures die with the task; the cards still need a
            # resolved broadcast to clear)
            for a in ASKS.pending(owner=ctx.user_id):
                if a.get("session_id") == sid:
                    ASKS.reject(a["id"], "turn stopped",
                                owner=ctx.user_id)
                    ctx.bus.publish("agent.ask_resolved", {
                        "request_id": a["id"], "session_id": sid,
                        "approved": False,
                    }, owner=ctx.user_id)
            # calls the cancel cut off still need tool rows, or the
            # next prompt replays an invalid transcript
            self._close_orphans(ctx)
            # a prompt sent right after Stop is already queued — a
            # "_Stopped._" row would land AFTER it and read as the
            # last word, so the rerun would ignore the new prompt
            if sid not in self._dirty:
                self._reply(ctx, {
                    "role": "assistant",
                    "content": "_Stopped._",
                })
        except Exception:
            log.exception("agent turn crashed (session %s)", sid)
            self._reply(ctx, {
                "role": "assistant",
                "content": _reply_text("loop_crash"),
            })
        finally:
            self._tasks.pop(sid, None)
            self._live.pop(sid, None)
            self._inflight.pop(sid, None)
            # an untitled session gets named once, from the ask itself —
            # DETACHED so a slow model's rename call can't hold turn_end
            # (and the turn's wall-clock stats) hostage; it patches the
            # session row + publishes agent.session whenever it lands.
            # runs here (not inside _turn) so cancel/crash paths title
            # too; a mid-turn manual rename wins via title_session's
            # re-check
            self._title_detached(ctx)
            self._release(ctx)
            if sid in self._dirty:
                # a message queued mid-turn must not strand on
                # cancel/crash — drive it on a fresh task; no turn_end,
                # the session never actually went idle
                self.enqueue(ctx)
            else:
                # settled — unless a route spawned a fresh task in the
                # gap between _tasks.pop and here (stop + immediate
                # prompt). A turn_end then would mark the session idle
                # while the new turn is already running
                t = self._tasks.get(sid)
                if t is None or t.done():
                    ctx.bus.publish("agent.turn_end",
                                    {"session_id": sid},
                                    owner=ctx.user_id)

    def _title_detached(self, ctx: ToolContext) -> None:
        """Fire-and-forget session titling — never blocks the turn's
        cleanup path; a dead provider or second Stop is swallowed."""
        async def _run() -> None:
            try:
                await asyncio.wait_for(
                    title_session(ctx, self.registry), TITLE_TIMEOUT)
            except (asyncio.CancelledError, Exception):
                log.info("session titling skipped (session %s)",
                         ctx.session_id)
        asyncio.create_task(_run())

    def _claim(self, ctx: ToolContext) -> None:
        """Mark the session busy for restart recovery — attempts accrue
        across resumes so a crash loop gives up (RESUME_MAX)."""
        def bump(cur: dict | None) -> dict:
            c = dict(cur or {})
            # a graceful-marked claim (clean shutdown) or a stale one
            # (died long after its last start) gets a fresh budget —
            # only turns dying in tight succession look like a loop
            if (c.pop("graceful", False)
                    or time.time() - float(c.get("started_at") or 0)
                    > RESUME_STALE_S):
                c["attempts"] = 0
            c["attempts"] = int(c.get("attempts") or 0) + 1
            c["started_at"] = time.time()
            return c
        try:
            ctx.store.update_setting_json(
                f"{_CLAIM_KEY}.{ctx.session_id}", bump)
        except Exception:
            pass  # a broken claim must never block a turn

    def _release(self, ctx: ToolContext) -> None:
        """Settled turns drop their claim — a surviving one means the
        process died mid-turn."""
        try:
            ctx.store.delete_setting(f"{_CLAIM_KEY}.{ctx.session_id}")
        except Exception:
            pass

    def seen_id(self, session_id: str) -> int:
        """Highest message id the model was shown — rows newer than
        this are still 'queued' for the running turn."""
        return self._seen.get(session_id, 0)

    def _stamp_seen(self, ctx: ToolContext, rows: list[dict],
                    waiters: set[int]) -> None:
        """Rows the turn admitted out of the queue get started_at —
        a queued steer's task clock begins when the model picks it up,
        not when it was typed. read_after is the last history row in
        this read — the UI pins the bubble exactly after it (row
        timestamps are second-resolution, ids are not). Idempotent
        (resume paths re-read history) and best-effort (never blocks
        a turn)."""
        from datetime import datetime, timezone
        now = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        last_id = max((r["id"] for r in rows if r["id"] not in waiters),
                      default=None)
        for r in rows:
            meta = r.get("meta") or {}
            if (r["id"] in waiters and r["role"] == "user"
                    and not meta.get("system_nudge")
                    and not meta.get("started_at")):
                patch: dict[str, Any] = {"started_at": now}
                if last_id is not None:
                    patch["read_after"] = last_id
                try:
                    ctx.store.patch_agent_message_meta(r["id"], patch)
                except Exception:
                    pass
                else:
                    # broadcast the patched row — the UI keeps a queued
                    # bubble out of the transcript until the model
                    # reads it; meta.started_at is what ends that wait
                    r["meta"] = {**meta, **patch}
                    try:
                        ctx.bus.publish("agent.message", r,
                                        owner=ctx.user_id)
                    except Exception:
                        pass

    def _unseen_user(self, ctx: ToolContext) -> bool:
        """A real user message newer than the model's last history read."""
        seen = self._seen.get(ctx.session_id, 0)
        return any(
            r["role"] == "user" and r["id"] > seen
            and not (r.get("meta") or {}).get("system_nudge")
            for r in ctx.store.list_agent_messages(ctx.session_id))

    def _close_orphans(self, ctx: ToolContext) -> None:
        """Answer every assistant tool_call that has no tool row — what
        a cancel mid-dispatch leaves behind."""
        rows = ctx.store.list_agent_messages(ctx.session_id)
        answered = {(r.get("meta") or {}).get("call_id")
                    for r in rows if r["role"] == "tool"}
        for r in rows:
            for c in r.get("tool_calls") or []:
                if c.get("id") and c["id"] not in answered:
                    fn = c.get("function") or {}
                    self._persist_tool(
                        ctx, ToolCall(name=str(fn.get("name") or "tool"),
                                      args={}, id=c["id"]), c["id"],
                        err("skipped",
                            "turn stopped before this call finished — "
                            "resend it in a later turn if still needed"))

    # -- one model round-trip --------------------------------------------------

    async def _turn(self, ctx: ToolContext) -> None:
        store, bus, sid = ctx.store, ctx.bus, ctx.session_id
        session = store.get_agent_session(sid) or {}
        # a routine turn honors the routine's model even when the run
        # lands in a foreign session (a chat_mention reply in the
        # user's own chat) — the mention shouldn't retune their tab
        model = ((ctx.routine or {}).get("model")
                 or session.get("model") or _default_model())
        flags = _effective_flags(ctx)

        provider = self.registry.provider_for(model)
        await self.registry.ensure(model)
        supports_tools = self.registry.supports_tools(model)
        supports_vision = self.registry.supports_vision(model)
        schemas = tool_schemas(flags) if supports_tools else None
        if schemas is None:
            log.info("model %s lacks tool support — plain-chat turn", model)

        buf = ""   # last segment's text — read by the budget-limit reply

        meta = _latest_user_meta(store, sid)
        recall_q = _latest_user_text(store, sid)
        # to_thread: instruction-file discovery reads disk per workspace
        # (invariant 13 — no sync IO on the loop)
        system, volatile_ctx = await asyncio.to_thread(
            compose_system_parts, flags=flags, model=model, ctx=ctx,
            meta=meta, recall=recall_q, tools=bool(schemas))
        # provider options — think:false for reasoning models on short
        # budgets; message meta overrides flags (per-ask control)
        options: dict[str, Any] = {}
        if "think" in flags:
            options["think"] = flags["think"]
        if isinstance(meta, dict) and "think" in meta:
            options["think"] = meta["think"]
        # reasoning effort for models that always think (glm-5.3: low|
        # high|max) — flag sets the session default, message meta wins
        if flags.get("reasoning_effort"):
            options["reasoning_effort"] = flags["reasoning_effort"]
        if isinstance(meta, dict) and meta.get("reasoning_effort"):
            options["reasoning_effort"] = meta["reasoning_effort"]
        # sampling temperature — flag sets the default, message meta
        # wins; "default"/non-numeric clears to provider behavior
        _temp = flags.get("temperature")
        if isinstance(meta, dict) and isinstance(
                meta.get("temperature"), (int, float)):
            _temp = meta["temperature"]
        if isinstance(_temp, (int, float)) and not isinstance(_temp, bool):
            options["temperature"] = float(_temp)
        # gateway capture correlation — consumed as X-Conversation-Id /
        # X-Step-Index headers by GatewayProvider; other providers
        # ignore "_" keys
        options["_conversation_id"] = sid
        # billing identity — the gateway provider resolves the
        # per-account key ('gateway:api_key:u:<uid>'); without it every
        # turn bills the deployment-scope key's owner
        if ctx.user_id:
            options["_user_id"] = ctx.user_id
        # prompt caching: OpenAI/OR-style cache key — the gateway also
        # derives session_id from _conversation_id, so this is a
        # belt-and-suspenders sticky key for providers that read it
        options["prompt_cache_key"] = sid
        # context window — flags/meta "num_ctx" pins an explicit size;
        # otherwise the registry's probed context_length. The pin also
        # narrows the compaction budget below, so a smaller override
        # can't still overflow the wire window
        _ctx = flags.get("num_ctx")
        if isinstance(meta, dict) and isinstance(
                meta.get("num_ctx"), (int, float)):
            _ctx = meta["num_ctx"]
        ctx_pin = int(_ctx) if isinstance(_ctx, (int, float)) \
            and not isinstance(_ctx, bool) and _ctx > 0 else None
        # ollama's daemon default num_ctx is 4096 — far under the
        # window compaction already budgets for, which is how turns
        # die on "request exceeds the available context size". Pinning
        # the probed context_length on the wire makes the model's real
        # context reachable — capped for ollama (OLLAMA_AUTO_CTX_CAP)
        # because a 256k window's KV cache won't fit a desktop GPU and
        # forces the layers that matter back onto the CPU
        if provider.name == "ollama":
            options["num_ctx"] = self._wire_ctx(provider, model, ctx_pin)

        doom: dict[str, int] = {}
        steps = 0
        spent_tokens = 0
        prev_prompt = 0
        empty_nudges = 0
        read_streak = 0
        # ops that suspend return a Pending through this channel
        ctx.pending_ask = lambda p: p
        ctx.supports_vision = supports_vision
        inflight = self._inflight.setdefault(
            sid, {"buf": "", "thinking": ""})
        # strict queue — the turn admits the user rows the model has
        # already seen plus the OLDEST waiting one; a message landing
        # mid-turn (or queued behind another) stays out of context AND
        # out of `seen`, so it waits in the queue and the re-drive
        # gives it its own fresh turn once this one settles (a mid-turn
        # steer interleaved the model's reply with the running turn's
        # tool rows and split its stats mid-transcript)
        admitted_users: set[int] | None = None
        admitted_waiters: set[int] = set()

        while True:
            step_t0 = time.monotonic()
            rows = await asyncio.to_thread(store.list_agent_messages, sid)
            if admitted_users is None:
                seen = self._seen.get(sid, 0)
                cold = sid not in self._seen

                def _waiting(r: dict) -> bool:
                    meta = r.get("meta") or {}
                    if (r["role"] != "user" or r["id"] <= seen
                            or meta.get("system_nudge")):
                        return False
                    if not cold:
                        return True
                    # first read on a runner that never drove this
                    # session (restart, recovered orphan, foreign
                    # routine turn) — `id > seen` would brand every
                    # old prompt a waiter and replay the transcript
                    # one row per turn before reaching the new ask.
                    # Only queue-marked rows wait; the rest are
                    # consumed history
                    return bool(meta.get("queued")) \
                        and not meta.get("started_at")

                admitted_users = {
                    r["id"] for r in rows
                    if r["role"] == "user" and not _waiting(r)}
                for r in rows:
                    if _waiting(r):
                        admitted_users.add(r["id"])
                        admitted_waiters.add(r["id"])
                        break
            deferred = [r for r in rows
                        if r["role"] == "user"
                        and r["id"] not in admitted_users
                        and not (r.get("meta") or {}).get("system_nudge")]
            if deferred:
                rows = [r for r in rows
                        if r["role"] != "user"
                        or r["id"] in admitted_users
                        or (r.get("meta") or {}).get("system_nudge")]
            if rows:
                last_seen = self._seen.get(sid, 0)
                seen_max = max(r["id"] for r in rows)
                # a deferred row sits BELOW rows the turn writes after
                # it — max() alone would jump the watermark past it and
                # strand the queue, so cap seen just below the first
                # deferred user row instead
                if deferred:
                    seen_max = min(
                        seen_max,
                        min(r["id"] for r in deferred) - 1)
                self._seen[sid] = seen_max
                if self._seen[sid] > last_seen:
                    self._stamp_seen(ctx, rows, admitted_waiters)
            messages = [{"role": "system", "content": system}]
            messages += history_to_messages(
                rows, vision=supports_vision)
            if flags.get("compaction_enabled", True):
                messages = compact(
                    messages,
                    context_tokens=self._wire_ctx(
                        provider, model, ctx_pin))
            # per-ask context (recall, ranked skills, session frame)
            # rides at the wire tail — byte-exact prompt caches would
            # miss on every step if it lived inside the system prefix
            if volatile_ctx and messages:
                last = messages[-1]
                if last.get("role") == "user":
                    c = last.get("content")
                    if isinstance(c, str):
                        messages[-1] = {**last, "content":
                                        volatile_ctx + "\n\n" + c}
                    elif isinstance(c, list):
                        messages[-1] = {**last, "content":
                                        [{"type": "text",
                                          "text": volatile_ctx}, *c]}
                    else:
                        messages.append(
                            {"role": "user", "content": volatile_ctx})
                else:
                    messages.append(
                        {"role": "user", "content": volatile_ctx})
            if supports_vision:
                await _pin_images(messages, rows)
            build_ms = round((time.monotonic() - step_t0) * 1000)

            if spent_tokens >= TURN_TOKEN_BUDGET:
                self._reply(ctx, {
                    "role": "assistant",
                    "content": _reply_text(
                        "budget_limit", steps=steps,
                        tokens=f"{spent_tokens:,}") + (
                        f" ({buf.strip()})" if buf.strip() else ""),
                })
                return

            # routine turns carry their own per-run budget — the global
            # ceilings above are unlimited by default, which is right
            # for interactive work but lets an unattended run burn
            _rb = (getattr(ctx, "routine", None) or {}).get("budget") or {}
            if _rb and (steps >= int(_rb.get("max_steps") or 0)
                        or spent_tokens
                        >= int(_rb.get("max_tokens") or 0)):
                self._reply(ctx, {
                    "role": "assistant",
                    "content": _reply_text(
                        "budget_limit", steps=steps,
                        tokens=f"{spent_tokens:,}") + (
                        f" ({buf.strip()})" if buf.strip() else ""),
                })
                return

            buf, calls, usage, think_buf = "", [], {}, ""
            inflight["buf"] = inflight["thinking"] = ""
            think_start: float | None = None
            think_end: float | None = None
            stream_t0 = time.monotonic()
            first_tok_at: float | None = None
            retries = RETRY_MAX  # stream passes after the first
            switched_model = False
            cap_escalated = False
            while True:
                got_any = False
                retry_reason: str | None = None
                attempt_t0 = time.monotonic()
                # every attempt starts clean — a budget-triggered retry
                # fires AFTER partial deltas/tool calls streamed, and
                # carrying them over would duplicate text and calls
                buf, calls, usage, think_buf = "", [], {}, ""
                finish_reason: str | None = None
                inflight["buf"] = inflight["thinking"] = ""
                think_start = think_end = None
                options["_step_index"] = steps
                try:
                    async for ev in provider.stream(
                        messages, tools=schemas, model=model,
                        options=options or None,
                    ):
                        # total-attempt wall clock — a stream that drips
                        # a byte every <read-timeout stays "alive" under
                        # httpx's per-read deadline but never finishes;
                        # one stalled call must not eat the whole turn
                        if time.monotonic() - attempt_t0 \
                                > STREAM_STEP_BUDGET:
                            retry_reason = (
                                f"stream exceeded {int(STREAM_STEP_BUDGET)}s "
                                f"— the model never settled")
                            break
                        if ev.kind == "error":
                            # model missing from the daemon — switch to
                            # the configured fallback chain once, then
                            # fail honestly (old FALLBACK_MODELS idea)
                            fb = _fallback_model(flags, model)
                            if not got_any and not switched_model \
                                    and fb and _model_missing(ev.error):
                                switched_model = True
                                log.info("model %s missing — falling "
                                         "back to %s", model, fb)
                                model = fb
                                provider = self.registry.provider_for(model)
                                await self.registry.ensure(model)
                                # the fallback's window differs — repin
                                # num_ctx for an ollama fallback, drop a
                                # stale one when it isn't (allowlisted
                                # providers never see it anyway)
                                if provider.name == "ollama":
                                    options["num_ctx"] = self._wire_ctx(
                                        provider, model, ctx_pin)
                                else:
                                    options.pop("num_ctx", None)
                                schemas = (tool_schemas(flags)
                                           if self.registry
                                           .supports_tools(model)
                                           else None)
                                break
                            # providers fold connect/timeout/rate-limit
                            # failures into error EVENTS (not exceptions)
                            # — a transient pre-content one earns a
                            # counted retry instead of killing the turn
                            if not got_any and _transient_text(ev.error):
                                retry_reason = ev.error
                                break
                            self._reply(ctx, {
                                "role": "assistant",
                                "content": _reply_text(
                                    "model_error", error=ev.error),
                                # error meta: the exception path below
                                # sets it too — callers (routine runs)
                                # read it to tell a failed turn from a
                                # finished one
                                "meta": _thinking_meta(
                                    {"model": model, "error": ev.error},
                                    think_buf, think_start, think_end),
                            })
                            return
                        got_any = True
                        if first_tok_at is None and ev.kind in (
                                "delta", "thinking", "tool_call"):
                            first_tok_at = time.monotonic()
                        if ev.kind == "delta":
                            buf += ev.text
                            inflight["buf"] = buf
                            bus.publish("agent.delta",
                                        {"session_id": sid, "text": ev.text},
                                        owner=ctx.user_id)
                        elif ev.kind == "thinking":
                            now = time.monotonic()
                            if think_start is None:
                                think_start = now
                            think_end = now
                            think_buf += ev.text
                            inflight["thinking"] = think_buf
                            bus.publish("agent.thinking",
                                        {"session_id": sid, "text": ev.text},
                                        owner=ctx.user_id)
                        elif ev.kind == "tool_call" and ev.call:
                            calls.append(ev.call)
                        elif ev.kind == "usage":
                            usage.update(ev.usage)
                        elif ev.kind == "finish":
                            finish_reason = ev.text
                except Exception as e:
                    if not got_any and _is_transient(e):
                        retry_reason = f"{type(e).__name__}: {e}"
                    else:
                        # keep whatever streamed — deltas the UI saw must
                        # survive a reload, then mark the row as errored
                        err_text = _reply_text(
                            "model_error", error=f"{type(e).__name__}: {e}")
                        self._reply(ctx, {
                            "role": "assistant",
                            "content": (buf + "\n\n" if buf else "") + err_text,
                            "meta": _thinking_meta(
                                {"model": model,
                                 "error": f"{type(e).__name__}: {e}"},
                                think_buf, think_start, think_end),
                        })
                        return
                if switched_model and not got_any and not calls:
                    # model swapped — restream once with the fallback;
                    # consume the flag so an empty fallback stream can't
                    # re-loop forever
                    switched_model = False
                    continue
                if retry_reason is None:
                    # cap-exhausted empty reply: finish_reason=length
                    # with no content AND no tool calls means the
                    # reasoning phase consumed the whole output cap —
                    # the ONLY fix is a bigger max_tokens, so retry
                    # once at the escalated cap. Still empty → falls
                    # through to the honest-failure row below.
                    if finish_reason == "length" \
                            and not buf.strip() and not calls \
                            and not cap_escalated:
                        cap_escalated = True
                        prev_cap = int(
                            options.get("max_tokens") or 0)
                        if prev_cap < CAP_ESCALATION_TOKENS:
                            options["max_tokens"] = \
                                CAP_ESCALATION_TOKENS
                            bus.publish("agent.retry", {
                                "session_id": sid,
                                "attempt": 1,
                                "wait_secs": 0,
                                "reason":
                                    "output cap exhausted by "
                                    "reasoning — retrying with a "
                                    "bigger reply budget",
                            }, owner=ctx.user_id)
                            continue
                    break
                if retries <= 0:
                    # budget spent — surface the last failure honestly
                    self._reply(ctx, {
                        "role": "assistant",
                        "content": _reply_text(
                            "model_error", error=retry_reason),
                        "meta": _thinking_meta(
                            {"model": model, "error": str(retry_reason)},
                            think_buf, think_start, think_end),
                    })
                    return
                retries -= 1
                # exp backoff + jitter — a 429 clears in tens of
                # seconds; the countdown rides the bus so the UI can
                # say "retrying in Ns" instead of looking dead
                wait = min(2.0 ** (RETRY_MAX - retries - 1),
                           RETRY_CAP_SECS) + random.random()
                bus.publish("agent.retry", {
                    "session_id": sid,
                    "attempt": RETRY_MAX - retries,
                    "wait_secs": round(wait, 1),
                    "reason": str(retry_reason)[:300],
                }, owner=ctx.user_id)
                await asyncio.sleep(wait)

            spent_tokens += _new_tokens(usage, prev_prompt)
            prev_prompt = usage.get("prompt_tokens", 0) or prev_prompt
            wire_calls = [_wire_call(c) for c in calls]
            self._capture_step(
                ctx, sid, steps, model, provider, messages, schemas,
                options, buf, wire_calls, finish_reason, usage)
            # where this step's time went — prompt build, wait for the
            # first token (prefill + any hidden reasoning), the stream
            end = time.monotonic()
            timing = {
                "build_ms": build_ms,
                "ttft_ms": round(((first_tok_at or end) - stream_t0) * 1000),
                "stream_ms": round((end - stream_t0) * 1000),
            }

            if not wire_calls:
                # cap-exhaustion: the model's reasoning ate the whole
                # output budget (finish_reason=length) and left no
                # content — nudging resends the identical call and
                # empties again, so persist the failure instead. The
                # error meta is what _outcome reads to mark the
                # routine run failed rather than silently 'completed'.
                if not buf.strip() and finish_reason == "length":
                    self._reply(ctx, {
                        "role": "assistant",
                        "content": _reply_text(
                            "model_error",
                            error="the model spent its whole reply "
                                  "budget on reasoning and produced "
                                  "nothing — try a lower reasoning "
                                  "effort or a bigger output cap"),
                        "meta": _thinking_meta(
                            {"model": model, "usage": usage,
                             "timing": timing,
                             "error": "finish_reason=length with empty "
                                      "reply"},
                            think_buf, think_start, think_end),
                    })
                    return
                # an empty reply from a small model is usually a hiccup —
                # nudge once before persisting an empty answer (the old
                # MAX_EMPTY_NUDGES behavior)
                if not buf.strip() and empty_nudges < MAX_EMPTY_NUDGES:
                    empty_nudges += 1
                    store.append_agent_message(
                        sid, "user",
                        "<system-reminder>Your last reply was empty — "
                        "continue the task already in progress from the "
                        "transcript above; a short reply or the next "
                        "single tool call is enough. Do not re-run "
                        "orientation or workspace scans. "
                        "</system-reminder>",
                        meta={"system_nudge": True})
                    continue
                self._reply(ctx, {
                    "role": "assistant",
                    "content": _clean_output(buf),
                    "meta": _thinking_meta(
                        {"model": model, "usage": usage,
                         "steps": steps, "timing": timing},
                        think_buf, think_start, think_end),
                })
                return

            # persist the assistant's tool-call segment first — the tool
            # rows that follow reference it by call id, and a crash
            # mid-dispatch must leave a replayable transcript
            self._reply(ctx, {
                "role": "assistant", "content": _clean_output(buf),
                "tool_calls": wire_calls,
                "meta": _thinking_meta(
                    {"model": model, "usage": usage, "timing": timing},
                    think_buf, think_start, think_end),
            })
            # the segment's text is on disk now — inflight must not
            # re-persist it as an "interrupted" row on a cancel
            inflight["buf"] = inflight["thinking"] = ""

            i = 0
            while i < len(calls):
                call = calls[i]
                fresh = _effective_flags(ctx) or flags
                gate = decide(fresh, call.name, call.args)

                # consecutive allowed read-class calls run in parallel —
                # the executor's concurrency split from the old module;
                # mutate/ask/deny stay serial
                if gate.decision == "allow" and call_class(
                        call.name, call.args) == "read":
                    batch: list[tuple[int, ToolCall]] = []
                    while i < len(calls):
                        # flags re-read per call even inside a batch —
                        # a mid-batch mode flip applies immediately
                        g = decide(_effective_flags(ctx) or fresh,
                                   calls[i].name, calls[i].args)
                        if g.decision != "allow" or call_class(
                                calls[i].name, calls[i].args) != "read":
                            break
                        batch.append((i, calls[i]))
                        i += 1
                    for j, c in batch:
                        self._tool_start(ctx, wire_calls[j]["id"], c)
                    batch_t0 = time.monotonic()
                    results = await asyncio.gather(*(
                        asyncio.to_thread(
                            dispatch, ctx, c.name, c.args)
                        for _, c in batch))
                    for j, c in batch:
                        res = await self._resolve(ctx, results.pop(0))
                        self._persist_tool(ctx, c, wire_calls[j]["id"],
                                           res, started=batch_t0)
                        steps += 1
                        if _is_poll(c):
                            read_streak += 1
                            if read_streak >= POLL_STEER_AT and \
                                    (read_streak - POLL_STEER_AT) \
                                    % POLL_STEER_EVERY == 0:
                                _poll_steer(ctx, read_streak)
                        if self._doomed(ctx, doom, c, steps):
                            self._close_unanswered(
                                ctx, calls, wire_calls, j + 1)
                            return
                    continue

                self._tool_start(ctx, wire_calls[i]["id"], call)
                call_t0 = time.monotonic()
                result = await self._call(ctx, flags, call)
                self._persist_tool(ctx, call, wire_calls[i]["id"],
                                   result, started=call_t0)
                steps += 1
                if _is_poll(call):
                    read_streak += 1
                    if read_streak >= POLL_STEER_AT and \
                            (read_streak - POLL_STEER_AT) \
                            % POLL_STEER_EVERY == 0:
                        _poll_steer(ctx, read_streak)
                elif call_class(call.name, call.args) != "read":
                    read_streak = 0   # a mutation broke the wait loop
                if self._doomed(ctx, doom, call, steps):
                    self._close_unanswered(ctx, calls, wire_calls, i + 1)
                    return
                i += 1

    def _tool_start(self, ctx: ToolContext, call_id: str,
                    call: ToolCall) -> None:
        """A call is about to dispatch — the live card turns into a
        spinner now, not when the row lands, and tools get a progress
        channel keyed to this call id."""
        sid = ctx.session_id
        ctx.progress = lambda note: ctx.bus.publish(
            "agent.tool_progress", {
                "session_id": sid, "call_id": call_id,
                "name": call.name, "note": str(note)[:500],
            }, owner=ctx.user_id)
        ctx.bus.publish("agent.tool_start", {
            "session_id": sid,
            "call_id": call_id,
            "name": call.name,
            "input": call.args,
        }, owner=ctx.user_id)

    # -- one tool call ----------------------------------------------------------

    async def _call(self, ctx: ToolContext, flags: dict[str, Any],
                    call: ToolCall) -> dict[str, Any]:
        # flags are re-read at every call — a mid-turn mode toggle
        # applies to the NEXT call, which is exactly what the doc asks
        fresh = _effective_flags(ctx) or flags
        gate = decide(fresh, call.name, call.args)

        if gate.decision == "deny":
            return err("gated", gate.reason)

        # routine turns are unattended — a human-facing ask can never
        # resolve. ask_user collapses to a steer; a decide()'ask' (and
        # routine-spec mutations, which hard-ask under every mode)
        # lands on a durable approval row the user settles later via
        # /api/agent/approvals — never a suspended card
        if getattr(ctx, "routine", None) is not None:
            from . import routines as _R
            if call.name == "ask_user":
                return err(
                    "gated",
                    "unattended routine turn — no one is watching asks; "
                    "pick the best option or state what you need in "
                    "your reply")
            cls = call_class(call.name, call.args)
            # the routine's own autonomy setting is authoritative: the
            # chat's permission mode (e.g. archmage = allow all) must
            # not let an "ask me first" agent change things unattended.
            # Anything that isn't a plain read goes through gate_call,
            # which only waves it through on a single-use grant, (auto
            # mode) a call provably inside the write zone, or a call
            # that can't execute at all (a db_query outside the closed
            # catalog — it must fail with the corrective error, not
            # wait on a meaningless approval).
            if gate.decision == "ask" or cls != "read" \
                    or _R.is_routine_op_mutation(call.args):
                action, _row = _R.gate_call(
                    ctx.store, ctx.routine, call.name, call.args,
                    gate.decision, cls, ctx=ctx)
                if action == "approval":
                    row = _R.open_approval(
                        ctx.store, ctx.routine["run_id"],
                        ctx.routine["routine_id"], call.name, call.args)
                    return err(
                        "needs_approval",
                        f"approval {row['id']} opened — a human resolves "
                        "it later; end this turn with a summary of what "
                        "is left to do")
                # 'allow' — single-use grant consumed, or auto+write_zone
            result = await asyncio.to_thread(dispatch, ctx, call.name,
                                             call.args)
            return await self._resolve(ctx, result)

        if gate.decision == "ask":
            pending = new_permission_ask(call.name, call.args, gate)
            pending.display["session_id"] = ctx.session_id
            pending.owner = ctx.user_id
            # register BEFORE broadcasting — an answer that lands in
            # the publish gap would resolve nothing and hang the turn
            ASKS.open(pending)
            ctx.bus.publish("agent.permission", {
                "session_id": ctx.session_id,
                "request_id": pending.request_id,
                **pending.display,
            }, owner=ctx.user_id)
            answer = await self._await_answer(ctx, pending)
            if answer is _ASK_TIMED_OUT:
                return err(
                    "ask_timeout",
                    "no answer within the ask window — the call was "
                    "not run; retry it or explain what's blocking")
            approved = bool((answer or {}).get("approved"))
            if not approved:
                return err(
                    "denied_by_user",
                    (answer or {}).get("message")
                    or "the user declined this action")
            if (answer or {}).get("always") and gate.permission:
                # 'always' clears the permission class the user approved
                # — the class itself is now operation-specific (notably
                # db_query:<db>.<op>), so the wildcard can no longer
                # collapse unrelated catalog mutations (state writes,
                # hub installs, graph ingests) into one permanent grant
                # the way the old db_query:* key did.
                for rid in grant(fresh, ctx.store, gate.permission, "*",
                                 owner=ctx.user_id):
                    ctx.bus.publish("agent.ask_resolved", {
                        "request_id": rid,
                        "session_id": ctx.session_id,
                        "approved": True,
                    }, owner=ctx.user_id)

        result = await asyncio.to_thread(dispatch, ctx, call.name,
                                         call.args)
        return await self._resolve(ctx, result)

    async def _resolve(self, ctx: ToolContext,
                       result: Any) -> dict[str, Any]:
        """A Pending returned by dispatch suspends the turn — publish
        the ask, register the future, await the user's answer. The
        future binds here, on the loop — workers can't create one."""
        if isinstance(result, Pending):
            # a routine turn is unattended — ANY pending ask (question,
            # studio wait) resolves immediately as a steer instead of
            # pinning the run for ASK_TIMEOUT. The batch-dispatch path
            # bypasses _call, so this must live here, not in the gate.
            if getattr(ctx, "routine", None) is not None:
                return err(
                    "unattended",
                    "routine turns never suspend on human asks — pick "
                    "the best option or state what you need in your "
                    "reply")
            if result.future is None:
                result.future = asyncio.get_running_loop().create_future()
            result.display.setdefault("session_id", ctx.session_id)
            result.owner = ctx.user_id
            if result.kind == "studio":
                return await self._resolve_studio(ctx, result)
            ASKS.open(result)   # registered before the event can be seen
            ctx.bus.publish("agent.ask", {
                "session_id": ctx.session_id,
                "request_id": result.request_id,
                **result.display,
            }, owner=ctx.user_id)
            answer = await self._await_answer(ctx, result)
            if answer is _ASK_TIMED_OUT:
                return err(
                    "ask_timeout",
                    "no answer within the ask window — treat it as "
                    "'make a reasonable choice and continue'")
            return {"ok": True,
                    "result": {"answer": (answer or {}).get("answer")}}
        return result

    async def _await_answer(self, ctx: ToolContext,
                            pending: Pending) -> Any:
        """await the ask with a bound — an unanswered ask must not pin
        a turn forever (cron and subagent turns especially). Shielded
        so the timeout doesn't cancel the future: ASKS.reject still
        resolves it and sweeps this session's siblings."""
        try:
            return await asyncio.wait_for(
                asyncio.shield(pending.future), ASK_TIMEOUT)
        except (asyncio.TimeoutError, TimeoutError):
            ASKS.reject(pending.request_id,
                        "ask timed out — no one answered",
                        owner=ctx.user_id)
            ctx.bus.publish("agent.ask_resolved", {
                "request_id": pending.request_id,
                "session_id": ctx.session_id,
                "approved": False,
            }, owner=ctx.user_id)
            return _ASK_TIMED_OUT

    async def _resolve_studio(self, ctx: ToolContext,
                              pending: Pending) -> dict[str, Any]:
        """studio_control suspends until the attached UI POSTs the
        StudioResult — a real reply carries chrome truth; a timeout
        means no surface is attached and the model must be told so."""
        from .tools.studio_ops import STUDIO
        STUDIO.open(pending)
        ctx.bus.publish("studio_command", {
            "session_id": ctx.session_id,
            "request_id": pending.request_id,
            **pending.display,
        }, owner=ctx.user_id)
        try:
            r = await asyncio.wait_for(pending.future,
                                       STUDIO_REPLY_TIMEOUT)
        except (asyncio.TimeoutError, TimeoutError):
            STUDIO.drop(pending.request_id)
            return err("no_surface",
                       "no studio UI answered — a Sorcery window must be "
                       "open for chrome/viewer ops to run")
        action = str(pending.display.get("action") or "")
        # a mutate or domain call may have changed what reads report —
        # drop this session's cached replies before judging repeats
        if action not in _STUDIO_READS:
            self._studio_reads = {
                k: v for k, v in self._studio_reads.items()
                if k[0] != ctx.session_id}
        # the UI's StudioResult is the tool's result, verbatim truth
        if isinstance(r, dict) and r.get("ok") is False:
            e = r.get("error") or {}
            return err(str(e.get("code") or "op_failed"),
                       str(e.get("message") or "studio op failed"))
        result = (r or {}).get("result") if isinstance(r, dict) else r
        if action in _STUDIO_READS:
            key = (ctx.session_id, action,
                   json.dumps(pending.display.get("target"),
                              sort_keys=True, default=str),
                   json.dumps(pending.display.get("payload"),
                              sort_keys=True, default=str))
            h = hashlib.sha256(
                json.dumps(r, sort_keys=True, default=str)
                .encode()).hexdigest()
            if self._studio_reads.get(key) == h:
                return {"ok": True, "result": {
                    "unchanged": True,
                    "hint": "Unchanged — act on the state you already have"}}
            self._studio_reads[key] = h
        return {"ok": True, "result": result}

    def _persist_tool(self, ctx: ToolContext, call: ToolCall,
                      call_id: str, result: dict[str, Any],
                      started: float | None = None) -> None:
        meta = {"name": call.name, "call_id": call_id}
        # studio snapshot ops return a stored image artifact — keep it
        # on the row's meta so the chat renders the thumbnail inline
        # (in sequence) and vision models get the pixels pinned
        imgs = _tool_images(result)
        if imgs:
            meta["images"] = imgs
        tool_row = ctx.store.append_agent_message(
            ctx.session_id, "tool", _tool_content(result), meta=meta)
        payload: dict[str, Any] = {
            "session_id": ctx.session_id,
            "message": tool_row,
            "name": call.name,
            "call_id": call_id,
            "ok": result.get("ok") if isinstance(result, dict) else None,
        }
        if started is not None:
            payload["duration_ms"] = round(
                (time.monotonic() - started) * 1000)
        ctx.bus.publish("agent.tool", payload, owner=ctx.user_id)

    def _doomed(self, ctx: ToolContext, doom: dict[str, int],
                call: ToolCall, steps: int) -> bool:
        # repeated identical READS are exploration, not a loop
        # (CONTROL_PLANE §3c's exemption note) — only mutations and
        # unknowns count toward doom; MAX_STEPS still bounds the rest
        if call_class(call.name, call.args) == "read":
            return steps >= MAX_STEPS and self._step_limit(ctx)
        sig = _sig(ctx, call)
        doom[sig] = doom.get(sig, 0) + 1
        if doom[sig] == DOOM_STEER_AT:
            guard_row = ctx.store.append_agent_message(
                ctx.session_id, "tool",
                json.dumps(err("loop_guard", _reply_text("steer"))),
                meta={"name": "_guard", "call_id": ""})
            ctx.bus.publish("agent.tool", {
                "session_id": ctx.session_id,
                "message": guard_row,
                "name": "_guard",
            }, owner=ctx.user_id)
        if doom[sig] >= DOOM_STOP_AT or steps >= MAX_STEPS:
            return self._step_limit(ctx)
        return False

    def _close_unanswered(self, ctx: ToolContext, calls: list[ToolCall],
                          wire_calls: list[dict[str, Any]],
                          start: int) -> None:
        """Every assistant tool_call needs a tool row — OpenAI-style
        providers 400 on a transcript with unanswered calls, so a
        doom/step-limit stop still answers the calls it never ran."""
        for k in range(start, len(calls)):
            self._persist_tool(
                ctx, calls[k], wire_calls[k]["id"],
                err("skipped",
                    "turn stopped before this call ran — resend it "
                    "in a later turn if still needed"))

    def _step_limit(self, ctx: ToolContext) -> bool:
        self._reply(ctx, {
            "role": "assistant",
            "content": _reply_text("step_limit"),
        })
        return True

    # -- helpers ----------------------------------------------------------------

    def _wire_ctx(self, provider, model: str,
                  ctx_pin: int | None) -> int:
        """Effective context window for this turn. An explicit pin wins
        verbatim; the ollama auto path caps the probed context_length at
        OLLAMA_AUTO_CTX_CAP so the KV cache fits consumer VRAM; other
        providers keep the full probed window (cloud models don't pay
        for it in VRAM)."""
        if ctx_pin:
            return ctx_pin
        limit = self.registry.context_limit(model)
        if provider.name == "ollama":
            return min(limit, OLLAMA_AUTO_CTX_CAP)
        return limit

    def _reply(self, ctx: ToolContext, row_fields: dict[str, Any]) -> None:
        row = ctx.store.append_agent_message(
            ctx.session_id,
            row_fields["role"],
            row_fields.get("content") or "",
            tool_calls=row_fields.get("tool_calls"),
            meta=row_fields.get("meta"),
        )
        ctx.bus.publish("agent.message", row, owner=ctx.user_id)

    def _capture_step(self, ctx: ToolContext, sid: str, step: int,
                      model: str, provider, messages: list,
                      schemas: list | None, options: dict, buf: str,
                      wire_calls: list, finish_reason: str | None,
                      usage: dict) -> None:
        """Forward a settled step to the gateway's capture ingest —
        covers providers that bypass it (ollama). The gateway's own
        turns are already captured upstream; skipped to avoid doubles.
        Fire-and-forget by design (capture.py) — and belt-and-suspenders
        try/except here so capture can NEVER take a turn down."""
        try:
            cap = self._capture
            if cap is None or not cap.enabled:
                return
            if provider.name == "gateway":
                return                  # upstream already records it
            if not capture.feature_enabled(
                "chat_capture_local",
                default=False,
                env_var="SORCERY_CAPTURE_LOCAL",
            ):
                return
            resp: dict[str, Any] = {
                "role": "assistant", "content": _clean_output(buf)}
            if wire_calls:
                resp["tool_calls"] = wire_calls
            resp["finish_reason"] = finish_reason
            settings = {
                k: v for k, v in (options or {}).items()
                if not k.startswith("_")}
            if schemas:
                settings["tools"] = schemas
        except Exception:
            log.debug("capture record build failed", exc_info=True)
            return
        cap.record({
            "request_id": uuid.uuid4().hex,
            "conversation_id": sid,
            "step": step,
            "source": "studio-local",
            "ext_user": ctx.user_id,
            "content": {
                "model": model,
                "upstream_model": provider.resolve(model),
                "messages": messages,
                "response_message": resp,
                "settings": settings,
            },
            "usage": {
                "status": "ok",
                "finish_reason": finish_reason,
                "prompt_tokens": usage.get("prompt_tokens"),
                "completion_tokens": usage.get("completion_tokens"),
            },
        })


# -- module helpers ------------------------------------------------------------


def _thinking_meta(
    meta: dict[str, Any] | None,
    think_buf: str,
    think_start: float | None = None,
    think_end: float | None = None,
) -> dict[str, Any] | None:
    """Fold the segment's reasoning into the row that follows it —
    persisted in meta so history replays the thinking trace (design:
    "reconnect/replay rebuilds identical UI"), never fed back to the
    model (history_to_messages only maps name/call_id)."""
    if not think_buf.strip():
        return meta
    out = {**(meta or {}), "thinking": think_buf}
    if think_start is not None and think_end is not None:
        out["thinking_secs"] = round(max(0.0, think_end - think_start), 1)
    return out


TOOL_RESULT_CAP = 20_000


def _tool_content(result: Any, cap: int = TOOL_RESULT_CAP) -> str:
    """Serialize a tool result for the transcript. An oversized one
    becomes a VALID envelope with a preview — slicing the JSON text at
    the cap handed the model (and every replay) a corrupted, unparseable
    row, which read as "the tool is broken"."""
    text = json.dumps(result)
    if len(text) <= cap:
        return text
    from .compaction import node_contract_content
    contract = node_contract_content(text)
    if contract is not None and len(contract) <= cap:
        return contract
    return json.dumps({
        "ok": result.get("ok") if isinstance(result, dict) else None,
        "truncated": True,
        "total_chars": len(text),
        "preview": text[: cap // 3],
        "note": "result too large for the transcript — narrow the call "
                "(limit, pack, scope, path) and retry",
    })


def _tool_images(result: Any) -> list[dict[str, Any]]:
    """Pull snapshot image artifacts out of a StudioResult — one from
    `result.image`, or one per op inside a `batch` reply's results."""
    if not isinstance(result, dict):
        return []
    res = result.get("result")
    if not isinstance(res, dict):
        return []
    viewer = result.get("target")
    imgs: list[dict[str, Any]] = []

    def _take(r: dict[str, Any]) -> None:
        img = r.get("image")
        if isinstance(img, dict) and img.get("path"):
            imgs.append({**img, "viewer": viewer})

    _take(res)
    for sub in res.get("results") or []:
        if isinstance(sub, dict):
            _take(sub)
    return imgs


def _wire_call(c: ToolCall) -> dict[str, Any]:
    return {
        "id": c.id or f"call_{uuid.uuid4().hex[:12]}",
        "type": "function",
        "function": {"name": c.name, "arguments": c.args},
    }


def _transient_text(error: str) -> bool:
    return any(s in (error or "").lower() for s in
               ("unreachable", "timed out", "timeout", "temporarily",
                "connection", "502", "503", "429", "rate limit",
                "rate_limit", "too many", "overloaded", "529",
                "upstream"))


def _sig(ctx: ToolContext, call: ToolCall) -> str:
    """name+args, except casts key on the RUNBOOK CONTENT — 'cast'
    after canvas_apply is new work, not a repeat (the old arg-only sig
    loop-guarded legitimate fix-and-recast iterations)."""
    material: list[Any] = [call.name, call.args]
    if call.name == "runbook_op" and \
            str((call.args or {}).get("action") or "") \
            in ("cast", "cast_node"):
        files = getattr(ctx, "files", None)
        try:
            if files is not None and call.args.get("path"):
                p = files.resolve(str(call.args.get("ws") or ""),
                                  str(call.args["path"]))
                material.append(Path(p).read_bytes())
        except Exception:
            pass
    return hashlib.sha1(
        json.dumps(material, sort_keys=True,
                   default=str).encode()).hexdigest()


# ops that are usually a hand-rolled wait when repeated — the streak
# guard counts ONLY these, so varied exploration reads never steer
_POLL_OPS = {
    "runbook_op": {"status", "events", "runs", "artifacts",
                   "node_logs"},
    "terminal_op": {"read", "list"},
    "task_op": {"status", "list", "read"},
}


def _is_poll(call: "ToolCall") -> bool:
    acts = _POLL_OPS.get(call.name)
    return acts is not None and \
        str((call.args or {}).get("action") or "") in acts


def _poll_steer(ctx: ToolContext, streak: int) -> None:
    """A long run of consecutive status/log polls is almost always a
    hand-rolled wait — steer once per streak boundary instead of
    letting the transcript fill with scrollback tails."""
    guard_row = ctx.store.append_agent_message(
        ctx.session_id, "tool",
        json.dumps(err("poll_guard",
                       f"{streak} consecutive read-only calls. If "
                       f"you're waiting for a run, use runbook_op "
                       f"wait (blocks until it finishes); if you're "
                       f"probing, act on what you already have.")),
        meta={"name": "_guard", "call_id": ""})
    ctx.bus.publish("agent.tool", {
        "session_id": ctx.session_id,
        "message": guard_row,
        "name": "_guard",
    }, owner=ctx.user_id)


POLL_STEER_AT = _limit("SORCERY_AGENT_POLL_STEER", 10)        # first steer at N consecutive reads…
POLL_STEER_EVERY = _limit("SORCERY_AGENT_POLL_STEER_EVERY", 10)  # …then every N more


def _reply_text(key: str, **fmt: Any) -> str:
    text = str(prompt_json("replies")[key])
    return text.format(**fmt) if fmt else text


def _flags(store: Any) -> dict[str, Any]:
    v = store.get_setting("agent.flags")
    return dict(v) if isinstance(v, dict) else {}


def _effective_flags(ctx: ToolContext) -> dict[str, Any]:
    """Per-user flags narrowed by the ctx's mode ceiling — a sub-agent
    turn can tighten its parent's mode, never widen it."""
    f = _flags(ctx.store)
    ceiling = getattr(ctx, "mode_ceiling", None)
    if ceiling:
        cur = str(f.get("permission_mode") or "adept")
        if MODE_ORDER.get(ceiling, 3) < MODE_ORDER.get(cur, 1):
            f["permission_mode"] = ceiling
    return f


def _latest_user_meta(store: Any, session_id: str) -> dict[str, Any] | None:
    for r in reversed(store.list_agent_messages(session_id)):
        if r["role"] == "user" and r.get("meta"):
            return r["meta"]
    return None


def _latest_user_text(store: Any, session_id: str) -> str:
    """The ask being answered — feeds context recall (memories +
    knowledge) so the system message carries the relevant depth."""
    for r in reversed(store.list_agent_messages(session_id)):
        if r["role"] == "user" and r.get("content"):
            return str(r["content"])[:1000]
    return ""


_IMAGE_WIRE_CAP = 8 * 1024 * 1024    # per image, pre-b64
_IMAGE_WIRE_MAX = 4                  # images pinned per turn


# live studio snapshots pinned per request — older tool-row images
# keep their transcript thumbnail but leave the model's context
_TOOL_IMAGE_KEEP = 2


async def _pin_images(messages: list[dict[str, Any]],
                      rows: list[dict[str, Any]]) -> None:
    """Vision wire-up: the latest user row's image attachments become
    b64 `images` on the last user wire message (ollama accepts them
    verbatim). Only the latest row — images are per-send context like
    meta; replaying every turn's pixels would balloon the payload."""
    last = next((r for r in reversed(rows) if r["role"] == "user"), None)
    if last:
        atts = ((last.get("meta") or {}).get("attachments") or [])
        imgs = [a for a in atts
                if a.get("kind") == "image" and a.get("path")]
        target = next((m for m in reversed(messages)
                       if m["role"] == "user"), None)
        if imgs and target is not None:
            for a in imgs[:_IMAGE_WIRE_MAX]:
                try:
                    p = Path(str(a["path"]))
                    if p.stat().st_size > _IMAGE_WIRE_CAP:
                        continue
                    data = await asyncio.to_thread(p.read_bytes)
                except OSError:
                    continue
                target.setdefault("images", []).append(
                    base64.b64encode(data).decode())

    # studio snapshot artifacts: history_to_messages marked the tool
    # wire rows with _imgs. The image can't ride the tool message
    # itself (providers pair tool replies strictly to tool_calls), so
    # each kept snapshot becomes a synthetic user message inserted
    # AFTER its tool-run — chronological enough to reason over without
    # breaking call/result pairing. Only the _TOOL_IMAGE_KEEP most
    # recent snapshots stay live; older ones keep their text result.
    marked = [(i, list(m.get("_imgs") or []))
              for i, m in enumerate(messages) if m.get("_imgs")]
    keep = {i for i, _ in marked[-_TOOL_IMAGE_KEEP:]}
    for m in messages:
        m.pop("_imgs", None)
    if not keep:
        return
    # group kept snapshots by the end of their tool-run
    pins: dict[int, list[dict[str, Any]]] = {}
    for i, imgs in marked:
        if i not in keep:
            continue
        j = i + 1
        while j < len(messages) and messages[j]["role"] == "tool":
            j += 1
        pins.setdefault(j, []).extend(imgs)
    for pos in sorted(pins, reverse=True):
        blobs: list[str] = []
        labels: list[str] = []
        for img in pins[pos][:_IMAGE_WIRE_MAX]:
            p = str(img.get("path") or "")
            if not p:
                continue
            try:
                fp = Path(p)
                if fp.stat().st_size > _IMAGE_WIRE_CAP:
                    continue
                data = await asyncio.to_thread(fp.read_bytes)
            except OSError:
                continue
            blobs.append(base64.b64encode(data).decode())
            labels.append(str(img.get("caption") or p))
        if blobs:
            messages.insert(pos, {
                "role": "user",
                "content": "[studio snapshot: " + "; ".join(labels) + "]",
                "images": blobs,
            })


def _default_model() -> str:
    return os.environ.get(DEFAULT_MODEL_ENV, "qwen3.5:0.8b")
