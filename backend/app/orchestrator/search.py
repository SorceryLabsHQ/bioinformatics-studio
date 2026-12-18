# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Search policies — the deterministic optimizer behind
`strategy: "search"` (ROUTER_AND_OPTIMIZER §5).

A policy is a plain function:

    propose(tunables, history, objective, rng) -> overrides | None

`tunables`: [{"target": "node.port", "values": [...]} or
             {"target": "node.port", "min": x, "max": y, "step": s}]
`history`:  [{"overrides": {target: v}, "score": float|None}]
`objective`: {"metric": "name", "goal": "max"|"min"}
`rng`: a seeded random.Random — policies must draw ONLY from it, so
            the same tree state always proposes the same child.
`None` means converged/exhausted — the controller seals the campaign.
"""

from __future__ import annotations

import itertools
import json
from typing import Any


def _space(t: dict) -> list:
    """A tunable's candidate values — explicit `values` wins; else the
    numeric range [min, max] step `step` (inclusive)."""
    if isinstance(t.get("values"), list) and t["values"]:
        return list(t["values"])
    lo, hi = t.get("min"), t.get("max")
    if not isinstance(lo, (int, float)) or not isinstance(hi, (int, float)):
        return []
    step = t.get("step") or 1
    vals, v, guard = [], lo, 0
    while v <= hi + 1e-9 and guard < 100_000:
        vals.append(round(v, 10) if isinstance(v, float) else int(v)
                    if float(v).is_integer() else v)
        v += step
        guard += 1
    return vals


def _key(overrides: dict) -> str:
    return json.dumps(overrides, sort_keys=True, default=str)


def _tried(history: list[dict]) -> set[str]:
    return {_key(h.get("overrides") or {}) for h in history}


def _best(history: list[dict], objective: dict) -> dict | None:
    scored = [h for h in history if h.get("score") is not None]
    if not scored:
        return None
    goal = str(objective.get("goal") or "max")
    return (max if goal != "min" else min)(
        scored, key=lambda h: h["score"])


# ── policies ────────────────────────────────────────────────────────────

def grid(tunables, history, objective, rng):
    """Cartesian product over tunable spaces, in declared order —
    exhaustive and fully deterministic (rng unused)."""
    spaces = [_space(t) for t in tunables]
    if any(not s for s in spaces):
        return None
    tried = _tried(history)
    for combo in itertools.product(*spaces):
        cand = {t["target"]: v for t, v in zip(tunables, combo)}
        if _key(cand) not in tried:
            return cand
    return None


def random_search(tunables, history, objective, rng):
    """Uniform draws — values → choice, range → uniform (ints honour
    `step` by picking a grid point). 200 draws against the tried set,
    then None."""
    spaces = [_space(t) for t in tunables]
    if any(not s for s in spaces):
        return None
    tried = _tried(history)
    for _ in range(200):
        cand = {t["target"]: rng.choice(s)
                for t, s in zip(tunables, spaces)}
        if _key(cand) not in tried:
            return cand
    return None


def evolutionary(tunables, history, objective, rng):
    """Best-so-far + single-gene mutation; falls back to a random
    draw when nothing scored yet."""
    spaces = [_space(t) for t in tunables]
    if any(not s for s in spaces):
        return None
    tried = _tried(history)
    best = _best(history, objective)
    base = (best["overrides"] if best else
            {t["target"]: rng.choice(s)
             for t, s in zip(tunables, spaces)})
    for _ in range(200):
        cand = dict(base)
        i = rng.randrange(len(tunables))
        t, space = tunables[i], spaces[i]
        if isinstance(t.get("min"), (int, float)) \
                and isinstance(t.get("max"), (int, float)) \
                and not isinstance(t.get("values"), list):
            cur = cand.get(t["target"])
            cur = cur if isinstance(cur, (int, float)) else t["min"]
            span = (t["max"] - t["min"]) or 1
            cand[t["target"]] = max(
                t["min"], min(t["max"],
                              cur + rng.gauss(0, span / 4)))
        else:
            others = [v for v in space if v != cand.get(t["target"])]
            cand[t["target"]] = rng.choice(others or space)
        if _key(cand) not in tried:
            return cand
    return None


POLICIES = {
    "grid": grid,
    "random": random_search,
    "evolutionary": evolutionary,
}
