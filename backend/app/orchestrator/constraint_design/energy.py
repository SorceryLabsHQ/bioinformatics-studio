# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Energy — proto's ``score_energy`` aggregation over our outs.

Terms are the optimizer's ``scores: [{out, weight}]``; each ``out``
addresses a mapped blueprint out by slot (``node.port``) with an
optional dict field path (``node.port.field`` — one dict port can
carry many metrics). The composite is ``Σ(wᵢ·sᵢ)``, direction-
normalized so energy is always minimize-oriented (``max`` negates);
a rejected candidate carries ``filter_penalty`` = inf, and a
missing/non-numeric term propagates NaN — proto's loud-failure
contract, not a silent zero.
"""

from __future__ import annotations

import math
from typing import Any

FILTER_PENALTY = math.inf
"""A rejected candidate's energy — proto's default filter_penalty."""


def parse_ref(ref: str) -> tuple[str, str | None]:
    """``a.b.c`` → slot ``a.b`` + field ``c``; ``a.b`` → slot only.
    Slots are ``node.port`` (one dot); anything deeper is a field."""
    parts = str(ref).split(".")
    if len(parts) <= 2:
        return str(ref), None
    return ".".join(parts[:2]), ".".join(parts[2:])


def field_value(v: Any, field: str) -> Any:
    """Walk a dotted field path into nested dicts — ``a.b`` means
    ``v["a"]["b"]``. Missing/non-dict links yield None."""
    for part in field.split("."):
        if not isinstance(v, dict):
            return None
        v = v.get(part)
    return v


def term_value(outs: dict[str, Any], ref: str) -> float:
    """One term's numeric value — slot value or dict field; NaN when
    absent/non-numeric (propagates like proto's unevaluated score)."""
    slot, field = parse_ref(ref)
    v = outs.get(slot)
    if field is not None:
        v = field_value(v, field)
    try:
        f = float(v)
    except (TypeError, ValueError):
        return math.nan
    return f


def combine(terms: list[dict], outs: dict[str, Any],
            direction: str = "min",
            ) -> tuple[dict[str, float], float]:
    """Weighted composite — ``(per-term scores, energy)``.

    ``energy = Σ(wᵢ·sᵢ)``; ``direction="max"`` negates so selection
    code only ever minimizes. No terms → NaN (nothing to rank by);
    a single NaN term poisons the sum — loud, not silent.
    """
    scores = {str(t.get("out") or ""): term_value(outs, t.get("out"))
              for t in terms if t.get("out")}
    if not scores:
        return {}, math.nan
    energy = sum(
        (float(1.0 if t.get("weight") is None else t.get("weight"))
         * scores[str(t.get("out"))])
        for t in terms if str(t.get("out") or "") in scores)
    return scores, (-energy if direction == "max" else energy)


def apply_outcome(energy: float, outcome: str) -> float:
    """Filter penalty — rejected candidates can't win selection."""
    return energy if outcome == "accepted" else FILTER_PENALTY
