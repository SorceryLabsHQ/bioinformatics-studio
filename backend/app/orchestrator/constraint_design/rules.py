# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Rules — the frontend ``LoopRule`` shape as incremental gates.

A rule is ``{slot, op, value, action}``; ``slot`` addresses a mapped
out with the same ``node.port[.field]`` path syntax as score terms.
``action="reject"`` fails the candidate cheap (proto's threshold
filter — the gate fires the moment its referenced out exists, so a
cheap scorer can veto before an expensive one runs); ``action="stop"``
votes for loop termination and the engine's ``combine`` (all/any)
decides. ``evaluate`` returns ``None`` while a rule's ref hasn't
landed — that IS the incremental contract.
"""

from __future__ import annotations

import math
from typing import Any

from .energy import field_value, parse_ref


def _coerce(v: Any) -> Any:
    """Frontend coercion: numbers stay numbers, true/false stay bool,
    text stays string."""
    if isinstance(v, (int, float, bool)):
        return v
    s = str(v)
    try:
        return float(s)
    except ValueError:
        return s


_OPS = {
    "<": lambda a, b: a < b,
    "<=": lambda a, b: a <= b,
    ">": lambda a, b: a > b,
    ">=": lambda a, b: a >= b,
    "==": lambda a, b: a == b,
    "!=": lambda a, b: a != b,
    "contains": lambda a, b: b in a,
}


def ref_value(outs: dict[str, Any], ref: str) -> Any:
    """The raw (unfloat-coerced) value at a rule's ref — same
    ``slot[.field]`` addressing as energy terms."""
    slot, field = parse_ref(ref)
    v = outs.get(slot)
    return field_value(v, field) if field is not None else v


def evaluate(rule: dict, outs: dict[str, Any]) -> bool | None:
    """One rule's verdict — ``None`` when the ref hasn't landed
    (not yet evaluable — incremental evaluation), else the
    predicate. Type-mismatched comparisons evaluate False rather
    than raising (a str out vs a numeric bound isn't a crash)."""
    slot = str(rule.get("slot") or "")
    if not slot:
        return None
    v = ref_value(outs, slot)
    if v is None:
        return None
    op_s = str(rule.get("op") or "==")
    op = _OPS.get(op_s)
    if op is None:
        raise ValueError(
            f"unknown rule op {op_s!r} — one of "
            f"{sorted(_OPS)}")
    want = _coerce(rule.get("value"))
    try:
        if isinstance(v, float) and math.isnan(v):
            return False
        return bool(op(v, want))
    except TypeError:
        return False


def fired(rules: list[dict], outs: dict[str, Any],
          action: str | None = None,
          ) -> list[tuple[int, dict]]:
    """``(index, rule)`` pairs whose predicate evaluated True now —
    filtered to one action when given (``"reject"`` gates check
    independently of ``"stop"`` votes)."""
    out = []
    for i, r in enumerate(rules):
        if action and str(r.get("action") or "stop") != action:
            continue
        if evaluate(r, outs):
            out.append((i, r))
    return out
