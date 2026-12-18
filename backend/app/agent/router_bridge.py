# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Router bridge — the production decide_fn for sys:agent:router.

Shares the agent platform (session tables, provider registry,
compaction-ready history) without sharing the agent's turn loop —
a router decision is one bounded completion, never a chat turn:

  session  'router:{runbook}:{node}'  — one conversation per router
  user msg      the assembled decision contract (prompt)
  assistant msg   the model's raw verdict text

decide_fn is sync — the executor wraps it in asyncio.to_thread, so a
fresh event loop per call is safe (worker thread, no running loop).
The orchestrator validates whatever comes back; this side never
parses the verdict, only records it.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import uuid
from pathlib import Path
from typing import Any

from .providers import ModelRegistry

log = logging.getLogger(__name__)

# one conversation per router node — bounded tail keeps the call cheap;
# the durable decision artifact stays the replay source, not history
_HISTORY_PAIRS = 10
# a router verdict is classification, not deep thought — low effort for
# always-reasoning models (glm-5.3 ignores think:false), and a big cap:
# reasoning tokens count toward max_tokens upstream, so a small cap let
# the hidden think starve the JSON reply entirely ("empty reply" errors)
_READ_TIMEOUT_MODEL_OPTS = {"temperature": 0.1, "max_tokens": 8192,
                            "reasoning_effort": "low"}

_SYSTEM = (
    "You are the decision function inside a workflow router node. "
    "Each user message is a JSON decision contract; reply with ONLY a "
    "JSON object matching its response_schema — no prose, no markdown "
    "fence. Earlier messages in this conversation are your previous "
    "decisions on the same router — stay consistent unless the input "
    "changed."
)


def router_session_id(runbook: str, node: str) -> str:
    """Stable per-node session id — survives restarts, unique across
    runbooks. The runbook is hashed, never embedded raw: an absolute
    path carries '/', which can't ride in a /sessions/{id} URL segment
    — it made every legacy router tab un-addressable and un-closable."""
    digest = hashlib.sha1(runbook.encode()).hexdigest()[:10]
    return f"router:{digest}:{node}"


def _spec(model: str) -> str:
    """'glm-*' → the z.ai provider; 'ollama:…'/'zai:…' pass through;
    anything else unprefixed falls to the default provider (ollama)."""
    m = model.strip()
    if ":" in m:
        return m
    if m.lower().startswith("glm"):
        return f"zai:{m}"
    return m


class RouterDecider:
    """decide_fn(request) -> raw reply text.

    request = {"model", "prompt", "node", "expects", "run_id"?,
               "runbook"?} — the executor owns validation; we own the
    conversation: ensure the session, replay bounded history, call
    the model, persist both halves of the exchange."""

    def __init__(self, store: Any, registry: ModelRegistry) -> None:
        self.store = store
        self.registry = registry

    def __call__(self, req: dict[str, Any]) -> str:
        return asyncio.run(self._decide(req))

    async def _decide(self, req: dict[str, Any]) -> str:
        node = str(req.get("node") or "router")
        runbook = str(req.get("runbook") or "")
        routine = self._routine_for(str(req.get("routine") or ""))
        run_row = None
        if routine is not None:
            # a named agent answers under ITS instructions in ITS own
            # one-chat session — the campaign proposer's memory lives
            # there (scout keeps one conversation per blueprint node)
            rid = str(routine["id"])
            session_id = f"agent:{rid}:{node}"
            system = str(routine.get("instructions") or "") or _SYSTEM
            personality = str(routine.get("personality") or "")
            if personality:
                system += f"\n\nVoice: {personality}"
            model_name = str(routine.get("model")
                             or req.get("model") or "")
            # register the call as a routine run — a decide is a
            # bounded completion, not a fire, but it IS the agent's
            # work and belongs on its Runs tab with the session link
            try:
                from .routines import _insert_run, run_started
                run_row = _insert_run(
                    self.store, rid, "propose",
                    f"decide:{uuid.uuid4().hex[:16]}",
                    {"node": node,
                     "run_id": req.get("run_id")},
                    depth=0, status="queued")
                if run_row is not None:
                    run_started(self.store, run_row["id"], session_id)
            except Exception:
                run_row = None
        else:
            session_id = router_session_id(runbook, node)
            system = _SYSTEM
            model_name = str(req.get("model") or "")
        if not model_name:
            # neither the routine nor the request named a model — use
            # the scheduler's resolution chain (dedicated routine
            # model → the user's chat model). Sending "" through is a
            # guaranteed gateway 400: unknown model ''
            from .routines import routine_default_model
            model_name = str(
                routine_default_model(self.store)
                or self.store.get_setting("agent.model", scope="user")
                or "")
        self._ensure_session(
            session_id, node, runbook, model_name,
            routine_id=str(routine["id"]) if routine else None)

        history = self._history(session_id)
        messages = ([{"role": "system", "content": system}]
                    + history
                    + [{"role": "user", "content": req["prompt"]}])

        model = _spec(model_name)
        provider = self.registry.provider_for(model)
        text_parts: list[str] = []
        finish_reason: str | None = None
        try:
            async for ev in provider.stream(
                    messages, model=model,
                    options=dict(_READ_TIMEOUT_MODEL_OPTS)):
                if ev.kind == "delta":
                    text_parts.append(ev.text)
                elif ev.kind == "finish":
                    finish_reason = ev.text
                elif ev.kind == "error":
                    raise RuntimeError(ev.error or "provider error")
        except Exception as e:
            if run_row is not None:
                self._settle(run_row, "failed", error=str(e)[:500])
            raise
        reply = "".join(text_parts).strip()
        if not reply:
            # finish=length + empty means reasoning ate the whole
            # output cap — name it so a campaign failure is
            # diagnosable instead of a bare "empty reply"
            if finish_reason == "length":
                raise RuntimeError(
                    f"{model}: reply budget exhausted by reasoning "
                    f"(finish_reason=length)")
            raise RuntimeError(f"{model}: empty reply")

        meta = {"kind": "router", "run_id": req.get("run_id"),
                "node": node, "model": model}
        if routine is not None:
            meta["routine"] = str(routine["id"])
        self.store.append_agent_message(
            session_id, "user", req["prompt"], meta=meta)
        self.store.append_agent_message(
            session_id, "assistant", reply, meta=meta)
        if run_row is not None:
            self._settle(run_row, "completed", result=reply[:2000])
        return reply

    def _settle(self, run_row: dict, status: str,
                result: str | None = None,
                error: str | None = None) -> None:
        """Best-effort settle — a run-row bookkeeping failure must
        never eat the decide verdict itself."""
        try:
            from .routines import settle_run
            settle_run(self.store, run_row, status,
                       result=result, error=error)
        except Exception:
            pass

    def _routine_for(self, ref: str) -> dict | None:
        """req['routine'] → the routine row by id or name. An
        explicitly-named agent that doesn't exist is a config error,
        not a silent fallthrough — the run should fail loud."""
        ref = ref.strip()
        if not ref:
            return None
        from .routines import get_routine, list_routines
        r = get_routine(self.store, ref)
        if r is not None:
            return r
        hits = [x for x in list_routines(self.store)
                if str(x.get("name") or "").lower() == ref.lower()]
        if hits:
            return hits[0]
        raise RuntimeError(f"agent routine {ref!r} not found")

    # -- session + history ------------------------------------------------

    def _ensure_session(self, session_id: str, node: str,
                        runbook: str, model: str,
                        routine_id: str | None = None) -> None:
        if self.store.get_agent_session(session_id):
            return
        title = f"Router {node}"
        if runbook:
            title += f" · {Path(runbook).name}"
        try:
            self.store.write(
                "INSERT INTO agent_sessions (id, title, model, "
                "routine_id) VALUES (?, ?, ?, ?)",
                (session_id, title, model or None, routine_id))
        except Exception:
            # a concurrent router run may create it first — that's fine
            pass

    def _history(self, session_id: str) -> list[dict[str, str]]:
        rows = self.store.list_agent_messages(session_id)
        pairs = [m for m in rows
                 if m.get("role") in ("user", "assistant")]
        return [{"role": m["role"], "content": m["content"]}
                for m in pairs[-_HISTORY_PAIRS * 2:]]
