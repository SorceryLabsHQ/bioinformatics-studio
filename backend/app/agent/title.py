# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Session titling — the `## title` utility prompt, run at turn end.

A chat's title is either USER-OWNED or AUTO-owned:
  - a rename (UI dialog, agent `studio_control call:chat rename`) is
    user-owned — this module never touches it again
  - anything we wrote, the frontend's first-message truncation, or no
    title at all is auto — re-titled whenever the ask corpus changes,
    so "hii who are you ?" becomes "Hi-C pipeline planning" once the
    real task lands

Ownership rides a settings flag (`agent.title_auto.<sid>`) written
here and by patch_session — no schema change. The fallback when the
model can't answer is a truncation of the user's first ask: an
imperfect title beats a sidebar full of "New chat".
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
from typing import Any

log = logging.getLogger(__name__)

TITLE_MAX = 60          # tab strip truncates ~28 chars anyway; keep slack
_SRC_MAX = 2_000        # ask corpus cap — don't spend tokens titling a
                        # pasted manuscript
_LINE_MAX = 200         # per user message inside the corpus

AUTO_KEY = "agent.title_auto"   # + ".<sid>" -> bool
SRC_KEY = "agent.title_src"     # + ".<sid>" -> last titling corpus hash

_FRONTEND_AUTO_LEN = 28  # chat.ts derives titles as first message[:28]


async def title_session(ctx: Any, registry: Any) -> str | None:
    """(Re)name the session from its asks when the title is auto-owned.
    Returns the title written, or None when skipped."""
    store, sid = ctx.store, ctx.session_id
    # invariant 13 — store IO off the loop thread
    session = await asyncio.to_thread(store.get_agent_session, sid) or {}
    rows = await asyncio.to_thread(store.list_agent_messages, sid)
    users = [r for r in rows
             if r.get("role") == "user"
             and not (r.get("meta") or {}).get("system_nudge")]
    src = _src_text(users)
    if not src:
        return None

    title = (session.get("title") or "").strip()
    auto = bool(await asyncio.to_thread(
        store.get_setting, f"{AUTO_KEY}.{sid}"))
    if title and not auto and not _was_auto_derived(users, title):
        return None                     # user-owned — never overwrite

    # nothing new since the last titling pass — the current title
    # already describes this exact corpus
    digest = hashlib.sha1(src.encode()).hexdigest()
    if title and digest == await asyncio.to_thread(
            store.get_setting, f"{SRC_KEY}.{sid}"):
        return None

    from .loop import _default_model  # late — loop imports this module
    model = session.get("model") or _default_model()
    provider = registry.provider_for(model)
    new = await _model_title(provider, model, src) or _fallback(src)
    if not new or new == title:
        return None

    # a rename that landed while the model was thinking wins
    current = await asyncio.to_thread(store.get_agent_session, sid) or {}
    if (current.get("title") or "").strip() != title:
        return None

    row = await asyncio.to_thread(
        store.patch_agent_session, sid, title=new)
    if row is None:
        return None
    await asyncio.to_thread(store.set_setting, f"{AUTO_KEY}.{sid}", True)
    await asyncio.to_thread(store.set_setting, f"{SRC_KEY}.{sid}", digest)
    if ctx.bus is not None:
        # same event patch_session uses — every open tab strip renames
        ctx.bus.publish("agent.session", row, owner=ctx.user_id)
    return new


async def _model_title(provider: Any, model: str, src: str) -> str:
    from .prompts import utility
    msgs = [
        {"role": "system", "content": utility("title")},
        {"role": "user", "content": src[:_SRC_MAX]},
    ]
    buf = ""
    try:
        async for ev in provider.stream(
            msgs, tools=None, model=model,
            options={"think": False, "reasoning_effort": "low",
                     # 64 was cap-exhaustion bait — always-reasoning
                     # models (glm-5.3 ignores think:false) can spend
                     # most of it thinking and return "" → every title
                     # silently fell back to the ask text. 256 leaves
                     # room for a short think plus the title itself.
                     "max_tokens": 256},
        ):
            if ev.kind == "delta":
                buf += ev.text
            elif ev.kind == "error":
                return ""
    except Exception as e:
        log.info("title generation failed (%s) — falling back", e)
        return ""
    return _clean(buf)


def _clean(text: str) -> str:
    """One line, unquoted, unpunctuated, word-bounded to TITLE_MAX."""
    line = next((ln.strip() for ln in text.splitlines() if ln.strip()), "")
    line = line.strip("\"'`").rstrip(".!?:;,…")
    line = re.sub(r"\s+", " ", line).strip()
    if len(line) > TITLE_MAX:
        line = line[:TITLE_MAX].rsplit(" ", 1)[0].rstrip(".!?:;,…")
    return line


def _fallback(src: str) -> str:
    """No model needed — the first ask line, word-bounded."""
    first = re.sub(r"\s+", " ", src.split("\n", 1)[0]).strip()
    if len(first) > TITLE_MAX:
        first = first[:TITLE_MAX].rsplit(" ", 1)[0].rstrip(".!?:;,…")
    return first


def _src_text(users: list[dict[str, Any]]) -> str:
    """The ask corpus — first line of every real user message. The
    whole corpus (not just the first message) lets a greeting open the
    chat while the title still lands on the actual task."""
    lines = []
    total = 0
    for row in users:
        line = re.sub(r"\s+", " ", (row.get("content") or "")
                      .split("\n", 1)[0]).strip()[:_LINE_MAX]
        if not line:
            continue
        total += len(line)
        if total > _SRC_MAX:
            break
        lines.append(line)
    return "\n".join(lines)


def _was_auto_derived(users: list[dict[str, Any]], title: str) -> bool:
    """Legacy bridge — sessions titled before the ownership flag by
    chat.ts's raw-first-message[:28] truncation are auto-owned even
    though no marker exists."""
    if not users:
        return False
    raw = users[0].get("content") or ""
    return title in (raw[:_FRONTEND_AUTO_LEN],
                     raw[:_FRONTEND_AUTO_LEN] + "…")
