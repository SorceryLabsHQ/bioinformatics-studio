# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Code → port analysis. analyze_code() dispatches per language; every
analyzer is pure (AST/regex) — backend never executes user code to learn
its signature. One variable NAME = one socket, dedup (direction, name)."""

from __future__ import annotations

from .base import AnalysisResult
from .python_ast import analyze_python, public_functions
from .r_lang import analyze_r, function_names
from .bash_lang import analyze_bash

ANALYZERS = {
    "python": analyze_python,
    "r": analyze_r,
    "bash": analyze_bash,
}


def analyze_code(
    code: str, language: str, entry_fn: str | None = None,
) -> AnalysisResult:
    fn = ANALYZERS.get(language)
    if fn is None:
        return AnalysisResult(
            language=language,
            error=f"Unsupported language: {language}",
        )
    if language in ("python", "r"):
        return fn(code, entry_fn=entry_fn)
    return fn(code)


def entry_candidates(code: str, language: str) -> list[str]:
    """Entry-point names a pasted source offers — python: top-level
    public defs; r: `name <- function(` assignments; bash: none (bash
    nodes get their function_name from the author, not the source)."""
    if language == "python":
        return public_functions(code)
    if language == "r":
        return function_names(code)
    return []


__all__ = ["AnalysisResult", "analyze_code", "analyze_python", "analyze_r",
           "analyze_bash", "entry_candidates"]
