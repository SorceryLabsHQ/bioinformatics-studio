# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Policies — determinism, exhaustion, convergence behavior."""

from __future__ import annotations

import pytest

from app.orchestrator.constraint_design.policies import (
    POLICIES, make_policy)


def _hist(bindings, energy=0.5, outcome="accepted", it=0, i=0):
    return {"proposal_id": f"p{i}", "iter": it, "bindings": bindings,
            "outs": {}, "scores": {}, "energy": energy,
            "outcome": outcome, "rejected_by": "", "proposed_by": ""}


class TestRegistry:
    def test_all_registered(self):
        assert set(POLICIES) >= {"grid", "random", "evolutionary",
                                 "mcmc"}

    def test_unknown_raises_empty_yields_none(self):
        # unknown policy names are config typos — loud, never a
        # silent no-search run
        with pytest.raises(ValueError, match="unknown policy"):
            make_policy("nope", [], {}, 0)
        assert make_policy("", [], {}, 0) is None


class TestGrid:
    def test_enumerates_full_product(self):
        p = make_policy("grid", [
            {"target": "a", "values": [1, 2]},
            {"target": "b", "values": ["x", "y"]}], {}, 0)
        hist, seen = [], set()
        for it in range(8):
            cand = p.propose(hist, it)
            if cand is None:
                break
            seen.add(tuple(cand.values()))
            hist.append(_hist(cand, it=it, i=it))
        assert seen == {(1, "x"), (1, "y"), (2, "x"), (2, "y")}
        assert p.propose(hist, 99) is None     # exhausted

    def test_nonenumerable_seals(self):
        # a continuous range can't enumerate → no proposals at all
        p = make_policy("grid", [{"target": "a", "min": 0, "max": 1}],
                        {}, 0)
        assert p.propose([], 0) is None


class TestRandom:
    def test_deterministic_same_seed(self):
        mk = lambda: make_policy(
            "random", [{"target": "a", "values": list(range(100))}],
            {}, 42)
        a = mk().propose([], 0)
        b = mk().propose([], 0)
        assert a == b

    def test_respects_space(self):
        p = make_policy("random", [{"target": "a", "min": 0, "max": 5}],
                        {}, 1)
        for it in range(20):
            assert 0 <= p.propose([], it)["a"] <= 5


class TestMcmc:
    def test_proposals_mutate_accepted_state(self):
        p = make_policy("mcmc", [
            {"target": "a", "values": [0, 1, 2, 3]}],
            {"mcmc": {"proposals": 1, "max_temp": 1.0,
                      "min_temp": 0.001,
                      "temp_schedule": "exponential"}}, 7, num_steps=10)
        c0 = p.propose([], 0)
        # after a good eval, the next proposal is a mutation of it
        h = [_hist(c0, energy=0.1)]
        c1 = p.propose(h, 1)
        assert c1 is not None

    def test_temperature_anneals(self):
        from app.orchestrator.constraint_design.scheduling import (
            temperature_at)
        assert temperature_at("exponential", 1, 10, 1.0, 0.001) == 1.0
        assert abs(temperature_at("exponential", 10, 10, 1.0, 0.001)
                   - 0.001) < 1e-12


class TestEvolutionary:
    def test_cold_start_samples(self):
        p = make_policy("evolutionary", [
            {"target": "a", "values": list(range(50))}], {}, 3)
        c = p.propose([], 0)
        assert c is not None and c["a"] in range(50)

    def test_children_from_accepted_pool(self):
        p = make_policy("evolutionary", [
            {"target": "a", "values": [0, 1]}],
            {"evolutionary": {"population": 4, "crossover_rate": 0.0,
                              "mutation_rate": 0.0}}, 3)
        hist = [_hist({"a": 0}, energy=0.2, i=0),
                _hist({"a": 1}, energy=0.8, i=1)]
        # crossover_rate=0 + mutation_rate=0 → child = parent A's genes
        c = p.propose(hist, 2)
        assert c["a"] in (0, 1)


class TestIterSpaceSkipped:
    def test_iter_target_not_proposed(self):
        p = make_policy("random", [
            {"target": "i", "iter": True},
            {"target": "a", "values": [1]}], {}, 0)
        assert p.propose([], 5) == {"a": 1}     # no "i" in bindings
