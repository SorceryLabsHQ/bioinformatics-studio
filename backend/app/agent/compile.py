# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Routine compile — one-shot model call turning a free-text agent
description into a structured spec + clarification questions.

Same shape as title_session: a utility prompt, a bare provider.stream
collecting deltas, strict JSON out. The result is a PROPOSAL — the
create endpoint re-validates every field, so a model that hallucinates
a spec can't smuggle it past _validate_spec; the compile call can only
ever suggest.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any

from . import routines as R

log = logging.getLogger(__name__)

_INSTRUCTIONS_MAX = 8_000
MAX_QUESTIONS = 2
_MAX_TURNS = 12
_TURN_MAX = 1_200
_CURRENT_MAX = 4_000


async def compile_routine(
    registry: Any,
    instructions: str,
    model: str,
    tz: str = "",
    workspace: str = "",
    transcript: list[dict[str, Any]] | None = None,
    current: dict[str, Any] | None = None,
    capabilities: str = "",
) -> dict[str, Any]:
    """Free text (+ the clarification chat so far) -> {spec, questions,
    message, instructions, resolved}. `transcript` is the back-and-forth
    after the description — [{role: assistant|user, text}], ending on a
    user turn. Raises CompileError on transport or unparseable output so
    the caller can fall back to heuristics."""
    from .prompts import utility

    user = instructions[:_INSTRUCTIONS_MAX]
    if tz:
        user += f"\n\nUser timezone: {tz}"
    if workspace:
        user += f"\n\n<workspace>\n{workspace}\n</workspace>"
    if capabilities:
        user += ("\n\n<capabilities>\n" + capabilities
                 + "\n</capabilities>")
    msgs: list[dict[str, str]] = [
        {"role": "system", "content": utility("compile")},
        {"role": "user", "content": user}]
    for turn in (transcript or [])[-_MAX_TURNS:]:
        msgs.extend(_turn_msgs(turn))
    if current:
        # the settings decided so far ride on the newest user turn so
        # the model EDITS them instead of re-deriving from scratch (and
        # silently dropping what an earlier answer settled)
        tag = ("<current_settings>\n"
               + json.dumps(current, default=str)[:_CURRENT_MAX]
               + "\n</current_settings>")
        if msgs[-1]["role"] == "user":
            msgs[-1] = {"role": "user",
                        "content": msgs[-1]["content"] + "\n\n" + tag}
        else:
            msgs.append({"role": "user", "content": tag})
    provider = registry.provider_for(model)

    async def ask(history: list[dict[str, str]]) -> str:
        buf = ""
        try:
            async for ev in provider.stream(
                history, tools=None, model=model,
                options={"think": False, "reasoning_effort": "low"},
            ):
                if ev.kind == "delta":
                    buf += ev.text
                elif ev.kind == "error":
                    raise CompileError(ev.error)
        except CompileError:
            raise
        except Exception as e:
            raise CompileError(str(e)) from e
        return buf

    raw = await ask(msgs)
    parsed = _parse_json(raw)
    if parsed is None:
        # models drift into prose on follow-up turns — one corrective
        # nudge fixes nearly all of it; two misses is a real failure
        log.info("compile: non-JSON reply (%d chars): %.200r — retrying",
                 len(raw), raw)
        raw = await ask(msgs + [
            {"role": "assistant", "content": raw.strip()[:2000] or "(empty)"},
            {"role": "user", "content":
                "That was not valid JSON. Reply with ONLY the JSON "
                "object described in your instructions — no prose, no "
                "markdown fences."}])
        parsed = _parse_json(raw)
    if parsed is None:
        log.warning("compile: model never returned JSON: %.300r", raw)
        raise CompileError("model did not return JSON")

    spec = {
        "trigger_kind": _enum(parsed.get("trigger_kind"),
                              ("manual", "schedule", "watch", "mention"),
                              "manual"),
        "trigger_detail": (parsed.get("trigger_detail")
                           if isinstance(parsed.get("trigger_detail"), dict)
                           else {}),
        "hooks": [h for h in (parsed.get("hooks") or [])
                  if isinstance(h, dict)
                  and h.get("kind") in ("file_created", "run_finished",
                                        "chat_mention")][:8],
        "context": [str(p) for p in (parsed.get("context") or [])][:50],
        "write_zone": [str(p) for p in
                       (parsed.get("write_zone") or [])
                       if str(p).strip()][:10],
        # auto is the useful default, but it is NOT blanket autonomy:
        # only writes provably inside write_zone run unattended. hitl
        # is for users who explicitly ask to approve every change.
        "mode": _enum(parsed.get("mode"), ("hitl", "auto", "full"), "full"),
        "cooldown_s": _num(parsed.get("cooldown_s")),
        "personality": str(parsed.get("personality") or "").strip()[:2000],
        "description": str(parsed.get("description") or "")[:300],
    }
    # a schedule the server would reject (or that could never fire)
    # becomes a question, not a dead agent that "saved fine"
    cadence_missing = False
    if spec["trigger_kind"] == "schedule":
        spec["trigger_detail"] = _normalize_schedule(
            spec["trigger_detail"], tz)
        try:
            R.validate_schedule(spec["trigger_detail"])
        except ValueError:
            cadence_missing = True

    # a watch with no path can't fire — the only question allowed to
    # be required, whatever the model claimed
    path_missing = (spec["trigger_kind"] == "watch"
                    and not str(spec["trigger_detail"].get("path") or "")
                    .strip())
    questions: list[dict[str, Any]] = []
    for q in (parsed.get("questions") or []):
        if len(questions) >= MAX_QUESTIONS:
            break
        if not isinstance(q, dict) or not q.get("question"):
            continue
        qid = re.sub(r"[^a-z0-9]+", "_",
                     str(q.get("id") or "").lower()).strip("_")[:24]
        text = _tidy_question(str(q["question"]))
        questions.append({
            "id": qid or f"q{len(questions)}",
            "question": text,
            "placeholder": _tidy_placeholder(q.get("placeholder")),
            "required": path_missing and bool(q.get("required"))
            and bool(re.search(r"folder|path|director", text, re.I)),
        })
    # "resolved from your workspace" must not echo the user's own
    # words back as if found — drop values that appear in the text
    norm = lambda x: re.sub(r"[^a-z0-9]+", "", str(x).lower())  # noqa: E731
    said = norm(instructions)
    message = _tidy_message(parsed.get("message"))
    if cadence_missing:
        _ensure_question(questions, "schedule", "How often should it run?",
                         "every hour", r"often|schedule|cadence|frequen")
        message = message or ("It runs on its own in the background — "
                              "I just need to know when.")
    if path_missing:
        _ensure_question(questions, "folder",
                         "Which folder should it watch?", "data/samples",
                         r"folder|path|director")
        message = message or ("It reacts to new files on its own — "
                              "I just need the folder.")
    resolved = [
        {"item": str(r.get("item") or "")[:80],
         "value": str(r.get("value") or "")[:160]}
        for r in (parsed.get("resolved") or [])[:5]
        if isinstance(r, dict) and r.get("item") and r.get("value")
        and norm(r["value"]) not in said]
    refined = str(parsed.get("instructions") or "").strip()
    return {"spec": spec, "questions": questions,
            "resolved": resolved,
            "message": message,
            # the brief is what runs each fire — the model strips the
            # cadence into the trigger, so take its rewrite on any
            # turn; the review card shows the task before create
            "instructions": refined[:_INSTRUCTIONS_MAX]}


class CompileError(Exception):
    pass


def _enum(v: Any, allowed: tuple[str, ...], default: str) -> str:
    return str(v) if str(v) in allowed else default


def _parse_json(text: str) -> dict[str, Any] | None:
    """Model output → dict, tolerating fences and leading prose."""
    m = re.search(r"\{[\s\S]*\}", text)
    if not m:
        return None
    try:
        out = json.loads(m.group(0))
        return out if isinstance(out, dict) else None
    except json.JSONDecodeError:
        return None


def _tidy_question(text: str) -> str:
    """One short line — trailing prose past the first sentence is
    explanation the form has no room for."""
    t = re.sub(r"\s+", " ", text).strip()
    m = re.match(r"(.+?[?.])(\s|$)", t)
    t = m.group(1) if m else t
    return t[:110]


def _tidy_placeholder(v: Any) -> str:
    t = re.sub(r"^\s*(?:e\.g\.?,?\s+|eg:\s*|for example:?\s+)", "",
               str(v or ""), flags=re.I)
    return t.strip()[:60]


def _tidy_message(v: Any) -> str:
    """The assistant's chat line — plain, short, no markdown fences."""
    t = re.sub(r"\s+", " ", str(v or "")).strip().strip("`")
    return t[:320]


def _turn_msgs(turn: dict[str, Any]) -> list[dict[str, str]]:
    """One chat turn -> wire messages. Assistant turns are replayed as
    the JSON shape the model is asked to produce — replaying them as
    prose teaches it to answer in prose."""
    text = str(turn.get("text") or "").strip()[:_TURN_MAX]
    if turn.get("role") == "assistant":
        qs = [{"id": str(q.get("id") or "")[:24],
               "question": str(q.get("question") or "")[:200]}
              for q in (turn.get("questions") or [])
              if isinstance(q, dict) and q.get("question")]
        if not text and not qs:
            return []
        return [{"role": "assistant",
                 "content": json.dumps({"message": text, "questions": qs})}]
    return [{"role": "user", "content": text}] if text else []


def _num(v: Any) -> float:
    try:
        return max(0.0, float(v or 0))
    except (TypeError, ValueError):
        return 0.0


def _ensure_question(questions: list[dict[str, Any]], qid: str,
                     question: str, placeholder: str,
                     pattern: str) -> None:
    """The question the trigger cannot work without. If the model
    already asked it, just mark it required; otherwise put it first."""
    for q in questions:
        if re.search(pattern, f"{q['question']} {q['id']}", re.I):
            q["required"] = True
            return
    questions.insert(0, {"id": qid, "question": question,
                         "placeholder": placeholder, "required": True})
    del questions[MAX_QUESTIONS:]


def _normalize_schedule(detail: dict[str, Any], tz: str) -> dict[str, Any]:
    """Models describe a one-shot as an ISO string or a bare clock time;
    the server wants an epoch in `at`. Everything else passes through
    untouched (validate_schedule judges it)."""
    from datetime import datetime, timedelta
    d = dict(detail)
    if d.get("kind") != "once" or isinstance(d.get("at"), (int, float)):
        return d
    zone = R._tz(d.get("tz")) or R._tz(tz) \
        or datetime.now().astimezone().tzinfo
    ts: float | None = None
    at = str(d.get("at") or "").strip()
    if at:
        try:
            ts = float(at)
        except ValueError:
            try:
                dt = datetime.fromisoformat(at.replace("Z", "+00:00"))
                ts = (dt if dt.tzinfo else dt.replace(tzinfo=zone)
                      ).timestamp()
            except ValueError:
                ts = None
    if ts is None and d.get("time_of_day"):
        try:
            h, m = R._parse_tod(d["time_of_day"])
        except ValueError:
            return d
        now = datetime.now(zone)
        cand = now.replace(hour=h, minute=m, second=0, microsecond=0)
        if cand <= now:
            cand += timedelta(days=1)
        ts = cand.timestamp()
    if ts is not None:
        d["at"] = ts
        d.pop("time_of_day", None)
    return d
