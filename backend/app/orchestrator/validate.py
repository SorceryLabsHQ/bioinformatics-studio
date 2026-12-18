# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""validate_node() — THE common node validator. One function, every entry
point (canvas apply, hub install, agent op, compile) calls this — typed
sockets are real only because there's no second, softer path
(CANVAS_AND_ORCHESTRATOR §validation layer).

Rules:
  - empty/unsupported language → invalid
  - python: def/class present without @node → invalid when
    flags.require_node_decorator (the corpus-relax flag exists for when
    the node library lands); plain scripts (no defs) → valid script node
  - r: function definitions without a @node marker → invalid under the
    same flag
  - bash: always valid when parseable (header convention needs no marker)
  - port uniqueness: (direction, name) must be unique — the dup-handle
    bug; same name in+out is legal
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from .analysis import analyze_code
from .analysis.base import AnalysisResult
from .flags import OrchestratorFlags


@dataclass
class ValidationResult:
    valid: bool
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    analysis: AnalysisResult | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "valid": self.valid,
            "errors": self.errors,
            "warnings": self.warnings,
            "analysis": self.analysis.to_dict() if self.analysis else None,
        }


def validate_node(
    code: str,
    language: str,
    *,
    flags: OrchestratorFlags | None = None,
    entry_fn: str | None = None,
) -> ValidationResult:
    """`entry_fn` = hub-declared function_name — it satisfies the
    entry-point contract the way @node does (extension packages name
    their function instead of decorating it)."""
    flags = flags or OrchestratorFlags()
    res = ValidationResult(valid=False)

    if not code or not code.strip():
        res.errors.append("Code is empty")
        return res
    if language not in ("python", "r", "bash"):
        res.errors.append(f"Unsupported language: {language}")
        return res

    analysis = analyze_code(code, language, entry_fn=entry_fn)
    res.analysis = analysis
    if analysis.error:
        res.errors.append(analysis.error)
        return res

    needs_decorator = (
        flags.require_node_decorator
        and language in ("python", "r")
        and not entry_fn
    )
    if needs_decorator and analysis.has_defs and not analysis.has_node_decorator:
        res.errors.append(
            f"No function with @node decorator found — mark the entry "
            f"function:\n\n@node\ndef main(input_data):\n    ..."
            if language == "python" else
            "No @node marker found — mark the entry function:\n\n"
            "# @node\nmy_fn <- function(input_data) { ... }"
        )
        return res

    # port uniqueness — (direction, name); the D1/D2/D3 regression guard
    for direction, ports in (("in", analysis.inputs), ("out", analysis.outputs)):
        seen: set[str] = set()
        for p in ports:
            if p.name in seen:
                res.errors.append(
                    f"Duplicate {direction}put handle '{p.name}' — a variable "
                    f"maps to one socket no matter how often it's used"
                )
            seen.add(p.name)

    if not analysis.outputs:
        res.warnings.append("No outputs detected — downstream nodes get nothing")
    if not analysis.inputs and language in ("python", "r") and analysis.has_defs:
        res.warnings.append("Node takes no inputs")

    res.valid = not res.errors
    return res


def validate_ports(ports: list[dict[str, Any]], direction: str) -> list[str]:
    """Shared (direction, name/id) uniqueness check for hand-authored or
    hub-installed port lists — same rule the analyzer enforces."""
    errors: list[str] = []
    seen: set[str] = set()
    for p in ports:
        key = str(p.get("name") or p.get("id") or "")
        if not key:
            errors.append(f"{direction}put port missing name/id")
            continue
        if key in seen:
            errors.append(f"Duplicate {direction}put handle '{key}'")
        seen.add(key)
    return errors
