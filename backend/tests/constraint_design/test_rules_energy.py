# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Rules (incremental gates) + energy (weighted composite) — the
evaluate/decide half of the contract."""

from __future__ import annotations

import math

import pytest

from app.orchestrator.constraint_design import energy, rules


class TestRefs:
    def test_slot_and_field(self):
        assert energy.parse_ref("gc.score") == ("gc.score", None)
        assert energy.parse_ref("s.summary.gc") == \
            ("s.summary", "gc")
        assert energy.parse_ref("a.b.c.d") == ("a.b", "c.d")

    def test_term_value_field_path(self):
        outs = {"s.summary": {"gc": 0.42, "hp": 7}}
        assert energy.term_value(outs, "s.summary.gc") == 0.42
        assert energy.term_value(outs, "s.summary.hp") == 7.0

    def test_missing_is_nan(self):
        assert math.isnan(energy.term_value({}, "a.b"))


class TestCombine:
    TERMS = [{"out": "s.gc", "weight": 2.0},
             {"out": "s.hp", "weight": 1.0}]

    def test_weighted_sum_min(self):
        outs = {"s.gc": 0.4, "s.hp": 3}
        scores, e = energy.combine(self.TERMS, outs, "min")
        assert scores == {"s.gc": 0.4, "s.hp": 3.0}
        assert e == 2.0 * 0.4 + 1.0 * 3

    def test_max_negates(self):
        outs = {"s.gc": 0.4, "s.hp": 3}
        _, e = energy.combine(self.TERMS, outs, "max")
        assert e == -(2.0 * 0.4 + 1.0 * 3)

    def test_nan_propagates(self):
        _, e = energy.combine(self.TERMS, {"s.gc": 0.4}, "min")
        assert math.isnan(e)

    def test_empty_terms_nan(self):
        assert math.isnan(energy.combine([], {}, "min")[1])

    def test_zero_weight_is_honored(self):
        # `or 1.0` coerced weight:0 → 1.0 — a zero-weighted term
        # must contribute exactly zero
        terms = [{"out": "a.x", "weight": 0},
                 {"out": "a.y", "weight": 1.0}]
        _, e = energy.combine(terms, {"a.x": 100.0, "a.y": 2.0}, "min")
        assert e == 2.0

    def test_nested_field_path(self):
        terms = [{"out": "s.summary.a.b", "weight": 1.0}]
        _, e = energy.combine(
            terms, {"s.summary": {"a": {"b": 4.0}}}, "min")
        assert e == 4.0

    def test_rejected_gets_penalty(self):
        assert energy.apply_outcome(0.2, "rejected") == math.inf
        assert energy.apply_outcome(0.2, "accepted") == 0.2


class TestRules:
    def test_missing_ref_is_not_evaluable(self):
        # incremental contract: None until the ref lands
        r = {"slot": "gc.score", "op": ">", "value": 0.5}
        assert rules.evaluate(r, {}) is None
        assert rules.evaluate(r, {"gc.score": 0.9}) is True

    def test_field_path(self):
        r = {"slot": "s.summary.hp", "op": "<", "value": 10}
        assert rules.evaluate(r, {"s.summary": {"hp": 7}}) is True

    def test_deep_field_path(self):
        r = {"slot": "s.m.a.b", "op": "==", "value": 1}
        assert rules.evaluate(r, {"s.m": {"a": {"b": 1}}}) is True

    def test_unknown_op_raises(self):
        with pytest.raises(ValueError, match="unknown rule op"):
            rules.evaluate({"slot": "a.b", "op": "≈", "value": 1},
                           {"a.b": 1})

    def test_ops(self):
        outs = {"a.b": 5}
        for op, want in [(">", False), (">=", True), ("<", False),
                         ("<=", True), ("==", True), ("!=", False)]:
            r = {"slot": "a.b", "op": op, "value": 5}
            assert rules.evaluate(r, outs) is want, op

    def test_value_coercion(self):
        outs = {"a.b": "hello"}
        r = {"slot": "a.b", "op": "==", "value": "hello"}
        assert rules.evaluate(r, outs) is True

    def test_fired_filters_by_action(self):
        r = [
            {"slot": "a.b", "op": ">", "value": 1, "action": "reject"},
            {"slot": "a.b", "op": ">", "value": 1, "action": "stop"},
        ]
        outs = {"a.b": 5}
        assert [i for i, _ in rules.fired(r, outs, "reject")] == [0]
        assert [i for i, _ in rules.fired(r, outs, "stop")] == [1]
        assert len(rules.fired(r, outs)) == 2
