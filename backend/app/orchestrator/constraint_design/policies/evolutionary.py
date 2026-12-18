# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Evolutionary — population GA over the bindings space.

The population is the top-``population`` accepted evaluations by
energy (proto's persistent ``result_sequences`` pool); each child
recombines two selected parents per-target (gene-level crossover —
a bind IS a gene, which makes crossover meaningful over a mixed
scalar/seq space), then each tunable mutates with probability
``mutation_rate`` via its Space's ``mutate``. ``elite_fraction``
of the pool is exempt from replacement by construction (they're
the top of the ranked population). Cold population → ``sample``.

Parent selection mirrors proto's GA: tournament (best of k draws),
rank (linear weight by rank), roulette (fitness share — energies
are minimize-oriented, so fitness = worst - e + eps).
"""

from __future__ import annotations

import math
from typing import Any

from . import Policy, policy
from ..seeding import rng_for

_TOURNAMENT_K = 3


@policy("evolutionary")
class EvolutionaryPolicy(Policy):
    """Population GA — crossover binds then per-target mutation."""

    def __init__(self, spaces, cfg: dict, seed, num_steps: int = 0,
                 ) -> None:
        super().__init__(spaces, cfg, seed, num_steps)
        e = dict(cfg.get("evolutionary") or {})
        self.population = max(1, int(e.get("population") or 32))
        self.crossover_rate = float(e.get("crossover_rate") or 0.8)
        self.mutation_rate = float(e.get("mutation_rate") or 0.1)
        self.parent_selection = str(
            e.get("parent_selection") or "tournament")

    # -- population + parent selection ---------------------------------------

    def _pool(self, history: list[dict]) -> list[dict]:
        accepted = [h for h in history
                    if h.get("outcome") == "accepted"
                    and h.get("energy") is not None
                    and math.isfinite(h.get("energy", math.inf))]
        accepted.sort(key=lambda h: h["energy"])
        return accepted[: self.population]

    def _select(self, pool: list[dict], rng) -> dict:
        """One parent draw — tournament | rank | roulette."""
        mode = self.parent_selection
        if mode == "rank":
            n = len(pool)
            weights = [n - i for i in range(n)]   # best → n, worst → 1
            return rng.choices(pool, weights=weights, k=1)[0]
        if mode == "roulette":
            worst = pool[-1]["energy"]
            fits = [(worst - h["energy"]) + 1e-8 for h in pool]
            return rng.choices(pool, weights=fits, k=1)[0]
        # tournament: best of k draws (proto's default)
        k = min(_TOURNAMENT_K, len(pool))
        return min(rng.sample(pool, k), key=lambda h: h["energy"])

    # -- proposal ------------------------------------------------------------

    def propose(self, history: list[dict], it: int,
                ) -> dict[str, Any] | None:
        if not self.tunables:
            return None
        pool = self._pool(history)
        rng = rng_for(self.seed, "policy", "evolutionary", it)
        if len(pool) < 2:
            # cold start — seed the population with uniform draws
            return {t: self.spaces[t].sample(
                        rng_for(self.seed, "policy", "evolutionary",
                                t, it))
                    for t in self.tunables}
        a, b = (self._select(pool, rng) for _ in range(2))
        ga, gb = a.get("bindings") or {}, b.get("bindings") or {}
        child: dict[str, Any] = {}
        recombine = rng.random() < self.crossover_rate
        for t in self.tunables:
            # per-target crossover: bind IS a gene — proto's
            # crossover_rate gates recombination vs copying one
            # parent; within a recombination each gene is 50/50
            v = ((gb if rng.random() < 0.5 else ga).get(t)
                 if recombine else ga.get(t))
            if v is None:
                v = self.spaces[t].sample(
                    rng_for(self.seed, "policy", "evolutionary",
                            t, it, "init"))
            elif rng.random() < self.mutation_rate:
                v = self.spaces[t].mutate(
                    v, rng_for(self.seed, "policy", "evolutionary",
                               t, it, "mut"))
            child[t] = v
        return child
