# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Bash analysis — header-block convention (the only point the executor
can inject overrides).

  - `VAR=value` assignments in the *initial* block (before the first
    control structure / non-assignment command) → input sockets, in
    order, deduped (direction,name).
  - `echo "__BASH_OUTPUT__ var=..."` anywhere → output sockets (deduped).
    Default output: `done`.

Same name in+out is legal (override in, value out) — D3.
"""

from __future__ import annotations

import re

from .base import AnalysisResult
from ..models import PortDecl
from ..infer import resolve_dtype, resolve_dtype_src

_BASH_OUTPUT_RE = re.compile(r"__BASH_OUTPUT__\s+([A-Za-z_][A-Za-z0-9_]*)")
_ASSIGN_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$")
_CONTROL_START = ("while ", "for ", "if ", "case ", "until ", "function ", "select ")


def analyze_bash(code: str) -> AnalysisResult:
    res = AnalysisResult(language="bash", has_node_decorator=True)
    if not code.strip():
        res.error = "Code is empty"
        return res

    inputs: list[PortDecl] = []
    outputs: list[str] = []
    seen_in: set[str] = set()
    seen_out: set[str] = set()
    desc_lines: list[str] = []

    in_header = True
    in_continuation = False
    for raw in code.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#"):
            if in_header and not inputs and len(desc_lines) < 3 and not line.startswith("#!"):
                desc_lines.append(line.lstrip("# ").strip())
            continue

        m_out = _BASH_OUTPUT_RE.search(line)
        if m_out:
            name = m_out.group(1)
            if name not in seen_out:
                seen_out.add(name)
                outputs.append(name)
            continue

        if in_continuation:
            in_continuation = line.endswith("\\")
            continue
        if line.endswith("\\"):
            in_continuation = True
            continue
        if not in_header:
            continue

        if line.startswith("set ") or line.startswith("set\t"):
            continue
        if any(line.startswith(kw) for kw in _CONTROL_START) or "() {" in line:
            in_header = False
            continue

        m = _ASSIGN_RE.match(line)
        if m:
            name = m.group(1)
            # skip single-letter / lowercase scratch vars — those are
            # command-arg lookalikes (R=, I=) or loop internals, not ports
            if len(name) > 1 and name.upper() == name and name not in seen_in:
                seen_in.add(name)
                dt, dt_src = resolve_dtype_src(name, source_hint=line)
                inputs.append(PortDecl(
                    id=name, name=name,
                    dtype=dt,
                    default=_bash_literal(m.group(2)),
                    required=False,
                    hinted=dt_src == "hint",
                ))
            continue

        if "=" not in line:
            in_header = False

    res.function_name = "bash_script"
    res.description = " ".join(d for d in desc_lines if d)
    res.inputs = inputs
    res.outputs = [
        PortDecl(id=n, name=n, dtype=resolve_dtype(n)) for n in (outputs or ["done"])
    ]
    return res


def _bash_literal(expr: str) -> str:
    expr = expr.strip().strip('"').strip("'")
    return expr
