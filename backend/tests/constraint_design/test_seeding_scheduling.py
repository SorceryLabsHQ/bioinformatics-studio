# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Seeding (partition contract) + scheduling (differential vs proto's
SCHEDULES loaded directly — bypassing proto_language's package init,
which needs heavy deps we don't take)."""

from __future__ import annotations

import importlib.util
import math
import random

import pytest

from app.orchestrator.constraint_design import scheduling, seeding


class TestSeeding:
    def test_deterministic(self):
        assert seeding.derive(7, "a", 3) == seeding.derive(7, "a", 3)
        assert seeding.derive(7, "a", 3) != seeding.derive(7, "a", 4)

    def test_partition_independence(self):
        # changing one component never perturbs another's stream —
        # proto's SeedSequence.spawn guarantee, expressed per-name
        a1 = seeding.derive(1, "tun:x", 5)
        a2 = seeding.derive(1, "tun:x", 5, "extra")
        assert a1 != a2            # not equal…
        assert seeding.derive(1, "tun:x", 5) == a1   # …and stable
        # different tunable at same iter draws differently
        assert seeding.derive(1, "tun:x", 5) != \
            seeding.derive(1, "tun:y", 5)

    def test_rng_replay(self):
        r1 = seeding.rng_for(9, "policy", "random", 3)
        r2 = seeding.rng_for(9, "policy", "random", 3)
        assert [r1.random() for _ in range(5)] == \
               [r2.random() for _ in range(5)]

    def test_fits_randomstate(self):
        import numpy as np
        # SeqSpace mods to 32 bits for np — derive output must survive
        np.random.RandomState(seeding.derive(1, "x") % (2 ** 32))


class TestSchedules:
    def test_exponential_endpoints(self):
        from app.orchestrator.constraint_design.scheduling import (
            temperature_at)
        assert temperature_at("exponential", 1, 10, 1.0, 0.001) == 1.0
        assert abs(temperature_at(
            "exponential", 10, 10, 1.0, 0.001) - 0.001) < 1e-12

    def test_all_names(self):
        for name in ("constant", "cosine", "exponential", "hinge",
                     "linear", "quadratic"):
            s = scheduling.SCHEDULES[name](1.0, 0.01)
            assert 0.0 <= s(0.5, 1.0) <= 1.0 or name == "hinge"


class TestAgainstProto:
    @pytest.fixture
    def proto_sched(self, proto_language_dir):
        path = (proto_language_dir / "proto_language" / "utils" /
                "scheduling.py")
        spec = importlib.util.spec_from_file_location(
            "proto_scheduling", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    def test_schedule_values_identical(self, proto_sched):
        for name in ("constant", "cosine", "exponential", "hinge",
                     "linear", "quadratic"):
            ours = scheduling.SCHEDULES[name](1.0, 0.01)
            theirs = proto_sched.SCHEDULES[name](1.0, 0.01)
            for step in range(0, 21):
                assert ours(step, 20) == pytest.approx(
                    theirs(step, 20), rel=1e-12), (name, step)

    def test_temperature_shift_semantics(self, proto_sched):
        # proto wraps: base(max(step-1,0), n-1) — step1=max, stepN=min
        ours = scheduling.temperature_at
        for step in range(1, 11):
            expected = proto_sched.SCHEDULES["exponential"](
                1.0, 0.001)(max(step - 1, 0), 9)
            assert ours("exponential", step, 10, 1.0, 0.001) == \
                pytest.approx(expected, rel=1e-12)

    def test_mcmc_alpha_semantics(self):
        # proto _compute_mcmc_alpha: improvement → 1; inf proposed →
        # 0; inf current → 1; else min(1, exp(-dE/T))
        a = scheduling.mcmc_alpha
        assert a(0.5, 0.2, 1.0) == 1.0                  # improvement
        assert a(0.5, math.inf, 1.0) == 0.0             # reject inf
        assert a(math.inf, 0.5, 1.0) == 1.0             # beat inf
        assert a(0.5, 0.8, 1.0) == pytest.approx(math.exp(-0.3))
        # the cap guards the POSITIVE exponent (overflow); a huge
        # negative dE/T legitimately underflows to 0
        assert a(0.0, 1.0, 1e-9) == 0.0
        assert a(0.0, -1e9, 1e-9) == 1.0    # huge improvement, no
                                            # exp() overflow
