# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Grid — cartesian enumeration over enumerable spaces, in declared
order. Exhaustive and fully deterministic (no rng). A space that
can't enumerate (continuous range, seq) seals the policy — grid is
the one policy that needs ``enumerate()`` everywhere."""

from __future__ import annotations

import itertools
import json
from typing import Any

from . import Policy, policy
from ..spaces import Space


def _key(bindings: dict) -> str:
    return json.dumps(bindings, sort_keys=True, default=str)


@policy("grid")
class GridPolicy(Policy):
    """Every point of the cartesian product, once."""

    def __init__(self, spaces: dict[str, Space], cfg: dict,
                 seed: int | str, num_steps: int = 0) -> None:
        super().__init__(spaces, cfg, seed, num_steps)
        lists = [spaces[t].enumerate() for t in self.tunables]
        self._combos = (list(itertools.product(*lists))
                        if lists and all(l is not None for l in lists)
                        else None)

    def propose(self, history: list[dict], it: int,
                ) -> dict[str, Any] | None:
        if self._combos is None:
            return None
        # project history bindings onto this policy's tunable keys —
        # a materialize campaign's rows carry generator input params
        # AND gen-derived body binds; only the proposal point counts
        tried = {_key({t: (h.get("bindings") or {}).get(t)
                      for t in self.tunables}) for h in history}
        for combo in self._combos:
            cand = dict(zip(self.tunables, combo))
            if _key(cand) not in tried:
                return cand
        return None
