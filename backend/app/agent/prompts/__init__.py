# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Prompt data — every word the model sees lives in this package.

Prompts are DATA (.md / .json files next to this file), not string
literals scattered through code. Code loads them exclusively through
here:

    from app.agent.prompts import prompt, prompt_json, render

    prompt("system")            -> text of prompts/system.md
    prompt("modes/adept")       -> text of prompts/modes/adept.md
    prompt_json("tools")        -> parsed prompts/tools.json
    render("session", ws=..., ...)  -> .format(**ctx) substitution

Why a folder: the prompt surface is iterated on constantly (tone,
tool contract, mode text). Keeping it as versioned files means prompt
diffs are reviewable, every layer is addressable by name, and code
never embeds prose — a file rename or missing layer fails loudly at
load time, not as a silent empty section.
"""

from __future__ import annotations

import json
import logging
from functools import lru_cache
from importlib import resources
from string import Formatter
from typing import Any

log = logging.getLogger(__name__)


class PromptError(RuntimeError):
    """Raised when a named prompt is missing or malformed — loud on
    purpose: a prompt that fails to load must never degrade into an
    empty instruction the model silently ignores."""


# Compiled builds embed the corpus as _data.py (see _embedded.py —
# zlib+base85 blob, no plaintext files shipped); dev/tests load the
# real files via importlib.resources. Same Traversable surface either
# way — _read() and the skills walk don't care which backs it.
try:
    from . import _embedded as _embedded_store

    PROMPTS_DIR = _embedded_store.root()
except ImportError:
    PROMPTS_DIR = resources.files("app.agent.prompts")


def _read(name: str) -> str:
    path = PROMPTS_DIR.joinpath(name)
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError as e:
        raise PromptError(f"prompt not found: {name}") from e


@lru_cache(maxsize=None)
def prompt(name: str) -> str:
    """Load `prompts/<name>.md` — cached; restart or clear cache to
    pick up edits (prompt files are deploy artifacts, not hot state)."""
    return _read(f"{name}.md")


def persona(name: str) -> str:
    """A sub-agent persona from the suite (prompts/suite/agents/)."""
    return prompt(f"suite/agents/{name}")


@lru_cache(maxsize=None)
def utility(name: str) -> str:
    """A `## <name>` section out of suite/agents/utility.md — the
    task-scoped one-shot prompts (title, compaction, summary) that run
    as isolated calls rather than personas. Section name is the first
    word of the heading, so `## summary (run/session report)` answers
    to "summary"."""
    import re
    text = prompt("suite/agents/utility")
    for m in re.finditer(r"^##\s+(.+)$", text, re.M):
        head = m.group(1).split("(", 1)[0].strip().lower()
        if head == name:
            end = text.find("\n## ", m.end())
            return text[m.end():end if end > 0 else len(text)].strip()
    raise PromptError(f"utility prompt not found: {name}")


@lru_cache(maxsize=None)
def prompt_json(name: str) -> Any:
    """Load `prompts/<name>.json` parsed — tool schemas live here too
    since their descriptions ARE prompt text."""
    try:
        return json.loads(_read(f"{name}.json"))
    except json.JSONDecodeError as e:
        raise PromptError(f"prompt JSON malformed: {name}: {e}") from e


class _Missing(dict):
    def __missing__(self, key):
        raise PromptError(f"prompt placeholder not provided: {key}")


def render(name: str, **ctx: Any) -> str:
    """Format `prompts/<name>.md` with {placeholders}. Unprovided
    placeholders raise — a half-rendered prompt is a bug, not a
    fallback."""
    text = prompt(name)
    # validate eagerly so typos in either direction surface now
    needed = {f for _, f, _, _ in Formatter().parse(text) if f}
    missing = needed - set(ctx)
    if missing:
        raise PromptError(
            f"prompt {name} needs placeholders: {sorted(missing)}"
        )
    return text.format_map(_Missing(**ctx))


def clear_cache() -> None:
    prompt.cache_clear()
    prompt_json.cache_clear()
    utility.cache_clear()
