# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Random — uniform draws over each space's ``sample``. Up to 200
tries against the tried set (search.py's bound), then seals."""

from __future__ import annotations

import json
from typing import Any

from . import Policy, policy
from ..seeding import rng_for


def _key(bindings: dict) -> str:
    return json.dumps(bindings, sort_keys=True, default=str)


@policy("random")
class RandomPolicy(Policy):
    """Uniform independent draws — the hit-and-run baseline."""

    def propose(self, history: list[dict], it: int,
                ) -> dict[str, Any] | None:
        if not self.tunables:
            return None
        # project onto tunable keys — see grid.py (materialize rows
        # carry gen input params alongside body binds)
        tried = {_key({t: (h.get("bindings") or {}).get(t)
                      for t in self.tunables}) for h in history}
        for attempt in range(200):
            cand = {t: self.spaces[t].sample(
                        rng_for(self.seed, "policy", "random", t, it,
                                attempt))
                    for t in self.tunables}
            if _key(cand) not in tried:
                return cand
        return None
