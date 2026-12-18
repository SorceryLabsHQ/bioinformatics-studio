# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Scalar spaces — sample/mutate/enumerate contracts."""

from __future__ import annotations

import random

import pytest

from app.orchestrator.constraint_design.spaces import space_of
from app.orchestrator.constraint_design.spaces.scalars import (
    IterSpace, ListSpace, RangeSpace)


class TestDispatch:
    def test_values(self):
        assert isinstance(space_of({"target": "a", "values": [1, 2]}),
                          ListSpace)

    def test_range(self):
        assert isinstance(space_of({"target": "a", "min": 0, "max": 1}),
                          RangeSpace)

    def test_iter(self):
        assert isinstance(space_of({"target": "a", "iter": True}),
                          IterSpace)

    def test_seq_wins(self):
        from app.orchestrator.constraint_design.spaces.seqspace import (
            SeqSpace)
        assert isinstance(space_of(
            {"target": "a", "seq": {"alphabet": "dna", "spans": []},
             "values": [1]}), SeqSpace)


class TestList:
    def test_mutate_picks_other(self):
        sp = ListSpace("a", [1, 2, 3])
        for _ in range(20):
            assert sp.mutate(1, random.Random()) in (2, 3)

    def test_enumerate(self):
        assert ListSpace("a", ["x", "y"]).enumerate() == ["x", "y"]


class TestRange:
    def test_continuous_sample_bounds(self):
        sp = RangeSpace("a", 0.0, 1.0)
        for _ in range(50):
            v = sp.sample(random.Random())
            assert 0.0 <= v <= 1.0

    def test_continuous_not_enumerable(self):
        assert RangeSpace("a", 0.0, 1.0).size() is None

    def test_stepped_enumerates(self):
        sp = RangeSpace("a", 0.0, 1.0, step=0.25)
        assert sp.enumerate() == [0.0, 0.25, 0.5, 0.75, 1.0]

    def test_mutate_clamps(self):
        sp = RangeSpace("a", 0.0, 1.0)
        for _ in range(50):
            assert 0.0 <= sp.mutate(0.5, random.Random()) <= 1.0


class TestIter:
    def test_engine_owned(self):
        sp = IterSpace("a")
        assert sp.sample(random.Random()) is None
        assert sp.mutate(3, random.Random()) is None
        assert sp.size() is None


class TestEmptyDomains:
    def test_empty_list_raises(self):
        # a tunable with no values is a config bug — never bind None
        import pytest
        with pytest.raises(ValueError, match="no values"):
            space_of({"target": "a", "values": []})
        with pytest.raises(ValueError, match="no values"):
            space_of({"target": "a"})
