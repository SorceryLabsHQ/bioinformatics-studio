# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Alphabet/codon tables — differential: our ported tables must equal
proto-tools' codons.py exactly (they're data, not approximation)."""

from __future__ import annotations

import random

import pytest

from app.orchestrator.constraint_design import alphabets as ab


class TestLocalSemantics:
    def test_scheme_weights_sum_to_codon_count(self):
        # NNN = 64 codons, 3 stops → 61 weight units over 20 AAs
        w = ab.amino_acid_weights("NNN")
        assert sum(w.values()) == 61
        assert w["L"] == 6.0 and w["W"] == 1.0  # codon-frequency bias

    def test_uniform_has_no_bias(self):
        w = ab.amino_acid_weights("UNIFORM")
        assert set(w.values()) == {1.0}
        assert len(w) == 20

    def test_exclude_removes_residue(self):
        w = ab.amino_acid_weights("NNK", excluded_amino_acids={"C"})
        assert "C" not in w

    def test_exclude_everything_raises(self):
        with pytest.raises(ValueError):
            ab.amino_acid_weights(
                "NRT", excluded_amino_acids=set("ACDEFGHIKLMNPQRSTVWY"))

    def test_stop_excluded_by_default(self):
        assert "*" not in ab.get_codon_scheme("NNN")["amino_acids"]
        assert "*" in ab.get_codon_scheme(
            "NNN", include_stop=True)["amino_acids"]


class TestAgainstProto:
    """The ported tables ARE proto's — assert literally equal."""

    def test_iupac_pools_identical(self, proto_tools):
        from proto_tools.tools.mutagenesis.codons import (
            get_substitution_pool)
        for code in ab.IUPAC_DNA:
            assert ab.get_substitution_pool(code) == \
                get_substitution_pool(code)

    @pytest.mark.parametrize(
        "scheme", ["UNIFORM", "NNN", "NNK", "NNS", "NDT", "DBK", "NRT"])
    def test_scheme_weights_identical(self, proto_tools, scheme):
        from proto_tools.tools.mutagenesis.codons import (
            amino_acid_weights)
        assert ab.amino_acid_weights(scheme) == \
            amino_acid_weights(scheme)
        assert ab.amino_acid_weights(scheme, include_stop=True) == \
            amino_acid_weights(scheme, include_stop=True)

    def test_exclusions_identical(self, proto_tools):
        from proto_tools.tools.mutagenesis.codons import (
            amino_acid_weights)
        for scheme in ("NNK", "UNIFORM", "NDT"):
            assert ab.amino_acid_weights(
                scheme, excluded_amino_acids={"C", "W"}) == \
                amino_acid_weights(
                    scheme, excluded_amino_acids={"C", "W"})

    def test_nucleotide_draws_identical(self, proto_tools):
        # same rng, same pool → same sequence of draws
        from proto_tools.tools.mutagenesis.codons import (
            sample_nucleotide)
        ra, rb = random.Random(42), random.Random(42)
        for scheme in ("N", "R", "V", "B"):
            assert all(ab.sample_nucleotide(scheme, ra)
                   == sample_nucleotide(scheme, rb)
                   for _ in range(50))
