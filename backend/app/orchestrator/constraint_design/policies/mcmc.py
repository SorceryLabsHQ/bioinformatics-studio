# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""MCMC — Metropolis-Hastings, streaming port of proto's
MCMCOptimizer.

proto runs ``num_results`` independent trajectories, each step
emitting ``proposals_per_result`` mutated proposals, picking the
best by energy, then applying one MH accept/reject. Our loop is
streaming — one candidate per iteration — so ``proposals`` becomes
the pool size: each pool of P consecutive proposals is evaluated,
the best survives an MH draw against the accepted state
(``proposals=1`` is the rigorous single-chain form, exactly proto's
``proposals_per_result=1`` note).

Temperature anneals max→min over ``num_steps`` pools via the same
shifted schedule proto uses (pool 1 = max_temp, last = min_temp).
"""

from __future__ import annotations

import math
from typing import Any

from . import Policy, policy
from ..scheduling import mcmc_alpha, temperature_at
from ..seeding import rng_for


@policy("mcmc")
class McmcPolicy(Policy):
    """Single-trajectory Metropolis-Hastings over pooled proposals."""

    def __init__(self, spaces, cfg: dict, seed, num_steps: int = 0,
                 ) -> None:
        super().__init__(spaces, cfg, seed, num_steps)
        m = dict(cfg.get("mcmc") or {})
        self.pool_size = max(1, int(m.get("proposals") or 1))
        self.max_temp = float(m.get("max_temp") or 1.0)
        self.min_temp = float(m.get("min_temp") or 0.001)
        self.schedule = str(m.get("temp_schedule") or "exponential")
        self._accepted: dict[str, Any] | None = None
        self._accepted_energy = math.inf
        self._pending: dict[str, dict] = {}   # proposal_id → bindings
        self._pool_step = 1                   # pools completed + 1
        self._n_pools = max(1, math.ceil(
            (num_steps or 1) / self.pool_size))

    # -- state absorption --------------------------------------------------

    def _absorb(self, history: list[dict]) -> None:
        """Fold freshly evaluated pending proposals into the chain:
        when the pool fills, best-by-energy faces one MH draw against
        the accepted state — proto's _select_topk_with_mcmc_acceptance
        restricted to one trajectory."""
        evals = [h for h in history
                 if h.get("proposal_id") in self._pending]
        if len(evals) < len(self._pending):
            return                      # pool still evaluating
        if not self._pending:
            return
        accepted = [e for e in evals
                    if e.get("outcome") == "accepted"]
        best = min(accepted, key=lambda e: e.get("energy", math.inf),
                   default=None)
        best_e = best.get("energy") if best else math.inf
        temp = temperature_at(self.schedule, self._pool_step,
                              self._n_pools, self.max_temp,
                              self.min_temp)
        alpha = mcmc_alpha(self._accepted_energy,
                           best_e if best_e is not None else math.inf,
                           temp)
        if best is not None and \
                rng_for(self.seed, "accept", self._pool_step
                        ).random() < alpha:
            self._accepted = self._pending[best["proposal_id"]]
            self._accepted_energy = best_e
        self._pending = {}
        self._pool_step += 1

    # -- proposal ------------------------------------------------------------

    def propose(self, history: list[dict], it: int,
                ) -> dict[str, Any] | None:
        if not self.tunables:
            return None
        self._absorb(history)
        if self._accepted is None:
            # cold start — the initializer becomes the chain's first
            # state once evaluated (energy=inf until then)
            cand = {t: self.spaces[t].sample(
                        rng_for(self.seed, "policy", "mcmc", t, it))
                    for t in self.tunables}
        else:
            cand = {t: self.spaces[t].mutate(
                        self._accepted.get(t),
                        rng_for(self.seed, "policy", "mcmc", t, it))
                    for t in self.tunables}
        pid = f"{self.seed}:{it}:{len(self._pending)}"
        self._pending[pid] = cand
        self.last_pid = pid
        return cand
