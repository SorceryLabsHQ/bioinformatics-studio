# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""SeqSpace — invariants plus bit-exact differential tests against
proto-tools' random samplers.

The differential tests are the port's proof: proto applies a masking
strategy with ``np.random.RandomState(seed)`` then fills masked
positions left-to-right with ``random.Random(seed)``; SeqSpace makes
the identical calls, so identical seed + sequence + count + alphabet
must produce the identical string.
"""

from __future__ import annotations

import random

import pytest

from app.orchestrator.constraint_design.spaces import space_of
from app.orchestrator.constraint_design.spaces.seqspace import (
    MASK_TOKEN, SeqSpace, _resolve_count)


def _seq_space(spans, alphabet="dna", **kw):
    return SeqSpace("x.seq", {"alphabet": alphabet, "spans": spans,
                              **kw})


CASSETTE = [
    {"kind": "var", "name": "promoter", "len": 80},
    {"kind": "fixed", "seq": "AGGAGAAAGGTACC"},
    {"kind": "var", "name": "terminator", "len": 40},
]


class TestLayout:
    def test_total_len(self):
        sp = _seq_space(CASSETTE)
        assert sp.total_len == 134

    def test_split_roundtrip(self):
        sp = _seq_space(CASSETTE)
        s = sp.sample(random.Random(1))
        parts = sp.split(s)
        assert len(parts) == 3
        assert sp.join(parts) == s
        assert parts[1] == "AGGAGAAAGGTACC"

    def test_split_wrong_length_raises(self):
        sp = _seq_space(CASSETTE)
        with pytest.raises(ValueError):
            sp.split("ACGT")


class TestInvariants:
    def test_fixed_spans_byte_identical(self):
        sp = _seq_space(CASSETTE)
        s = sp.sample(random.Random(3))
        for _ in range(10):
            s = sp.mutate(s, random.Random())
            assert sp.split(s)[1] == "AGGAGAAAGGTACC"

    def test_de_novo_respects_alphabet_and_length(self):
        sp = _seq_space(CASSETTE)
        s = sp.sample(random.Random(5))
        assert len(s) == 134
        assert set(s) <= set("ACGT")

    def test_rna_alphabet_uses_u(self):
        sp = _seq_space([{"kind": "var", "len": 30}], alphabet="rna")
        s = sp.sample(random.Random(5))
        assert set(s) <= set("ACGU")

    def test_mut_count_is_exact(self):
        # mut counts MASKED positions (a resample may redraw the same
        # base — proto identical); exclude forces T-fills so every
        # masked position provably differs from an all-A seed
        sp = _seq_space([{"kind": "var", "len": 50, "mut": 7,
                          "exclude": "ACG", "seed_seq": "A" * 50}])
        s1 = sp.sample(random.Random(9))
        assert sum(a != b for a, b in zip(s1, "A" * 50)) == 7
        assert "T" in s1

    def test_rate_counts_designable(self):
        # 40% of 50 = 20 masked positions (proto: round, min 1)
        sp = _seq_space([{"kind": "var", "len": 50, "rate": 0.4,
                          "exclude": "ACG", "seed_seq": "A" * 50}])
        s1 = sp.sample(random.Random(9))
        assert sum(a != b for a, b in zip(s1, "A" * 50)) == 20

    def test_exclude_never_appears_in_fills(self):
        sp = _seq_space(
            [{"kind": "var", "len": 60, "exclude": "T"}], alphabet="dna")
        s = sp.sample(random.Random(5))
        var = s
        assert "T" not in var  # de novo fill is all sampled
        for _ in range(5):
            var = sp.mutate(var, random.Random())
        assert "T" not in var

    def test_seed_seq_is_starting_point(self):
        seed_seq = "A" * 70
        sp = _seq_space([{"kind": "var", "len": 70,
                          "seed_seq": seed_seq, "mut": 3,
                          "exclude": "ACG"}])
        s = sp.sample(random.Random(5))
        # seeded start mutates exactly `mut` positions of the seed
        assert sum(a != b for a, b in zip(s, seed_seq)) == 3
        assert s.count("T") == 3

    def test_replay_determinism(self):
        sp = _seq_space(CASSETTE)
        a = sp.mutate(sp.sample(random.Random(11)), random.Random(11))
        b = sp.mutate(sp.sample(random.Random(11)), random.Random(11))
        assert a == b

    def test_resolve_count_matches_proto_rules(self):
        # mut > rate > default 30%; fraction over designable, min 1
        assert _resolve_count(4, None, 50) == 4
        assert _resolve_count(None, 0.4, 50) == 20
        assert _resolve_count(None, 0.01, 50) == 1     # max(1, round)
        assert _resolve_count(None, None, 50) == 15    # default 30%
        assert _resolve_count(None, None, 0) == 0
        with pytest.raises(ValueError):
            _resolve_count(4, 0.4, 50)                 # both set


class TestCodonStrategy:
    def test_codon_mutates_whole_triplets(self):
        sp = _seq_space([{"kind": "var", "len": 30, "strategy": "codon",
                          "mut": 2, "seed_seq": "AAA" * 10}])
        s = sp.sample(random.Random(5))
        diffs = [i // 3 for i, (a, b) in
                 enumerate(zip(s, "AAA" * 10)) if a != b]
        # exactly 2 codon positions differ
        assert len(set(diffs)) == 2

    def test_codon_nnk_stays_in_scheme(self):
        # NNK = N-N-[GT] — every sampled codon ends G or T
        sp = _seq_space([{"kind": "var", "len": 30, "strategy": "codon",
                          "scheme": "NNK"}])
        s = sp.sample(random.Random(5))
        for i in range(0, 30, 3):
            assert s[i + 2] in "GT"

    def test_codon_exclude_filters_codons(self):
        # exclude removes codons containing the base — proto's
        # excluded_amino_acids analog at the codon level
        sp = _seq_space([{"kind": "var", "len": 30, "strategy": "codon",
                          "exclude": "T"}])
        for i in range(20):
            s = sp.sample(random.Random(i))
            assert "T" not in s and "_" not in s

    def test_codon_len_must_divide_3(self):
        # proto's split_tokens raises — never leak a mask tail
        with pytest.raises(ValueError, match="multiple of 3"):
            _seq_space([{"kind": "var", "len": 10, "strategy": "codon"}])

    def test_codon_seed_must_be_whole_codons(self):
        with pytest.raises(ValueError, match="whole number of codons"):
            _seq_space([{"kind": "var", "len": 9, "strategy": "codon",
                         "seed_seq": "AA"}])

    def test_codon_exclude_all_raises(self):
        sp = _seq_space([{"kind": "var", "len": 6, "strategy": "codon",
                          "exclude": "ACGT"}])
        with pytest.raises(ValueError, match="every codon"):
            sp.sample(random.Random(1))

    def test_random_nt_iupac_scheme_pool(self):
        # scheme=R → purines only (proto's substitution_scheme)
        sp = _seq_space([{"kind": "var", "len": 40,
                          "strategy": "random-nt", "scheme": "R"}])
        s = sp.sample(random.Random(3))
        assert set(s) <= set("AG")

    def test_negative_mut_raises(self):
        sp = _seq_space([{"kind": "var", "len": 10, "mut": -1,
                          "seed_seq": "A" * 10}])
        with pytest.raises(ValueError, match=">= 0"):
            sp.sample(random.Random(1))


class TestAgainstProto:
    """Bit-exact: same seed + same input → identical output string."""

    def _drive_proto_nt(self, proto_tools, seq, count):
        from proto_tools.tools.mutagenesis.random_nucleotide \
            .random_nucleotide_sample import (
                RandomNucleotideSampleConfig,
                RandomNucleotideSampleInput,
                run_random_nucleotide_sample)
        from proto_tools.transforms.masking import (
            RandomMaskingStrategy)
        cfg = RandomNucleotideSampleConfig(
            masking_strategy=RandomMaskingStrategy(num_mutations=count),
            substitution_scheme="N", sequence_type="dna", seed=0)
        masked = cfg.masking_strategy.mask([seq], seed=0)
        out = run_random_nucleotide_sample(
            RandomNucleotideSampleInput(sequences=masked), cfg)
        return out.sequences[0]

    def test_random_nt_bit_identical(self, proto_tools):
        seq = "ACGT" * 25                       # 100 nt
        sp = _seq_space([{"kind": "var", "len": 100, "mut": 10,
                          "strategy": "random-nt",
                          "seed_seq": seq}])
        ours = sp.mutate(seq, _FixedBits(0))
        theirs = self._drive_proto_nt(proto_tools, seq, 10)
        assert ours == theirs

    def test_random_aa_bit_identical(self, proto_tools):
        from proto_tools.tools.mutagenesis.random_protein \
            .random_protein_sample import (
                RandomProteinSampleConfig, RandomProteinSampleInput,
                run_random_protein_sample)
        from proto_tools.transforms.masking import (
            RandomMaskingStrategy)
        seq = "MKTL" * 10                       # 40 aa
        cfg = RandomProteinSampleConfig(
            masking_strategy=RandomMaskingStrategy(num_mutations=5),
            codon_scheme="NNK", excluded_amino_acids=["C"], seed=0)
        masked = cfg.masking_strategy.mask([seq], seed=0)
        out = run_random_protein_sample(
            RandomProteinSampleInput(sequences=masked), cfg)
        sp = _seq_space([{"kind": "var", "len": 40, "mut": 5,
                          "strategy": "random-aa", "scheme": "NNK",
                          "exclude": "C", "seed_seq": seq}],
                        alphabet="protein")
        ours = sp.mutate(seq, _FixedBits(0))
        assert ours == out.sequences[0]


class _FixedBits:
    """A stand-in rng whose getrandbits returns a fixed seed — lets a
    test drive ``mutate`` with the exact seed proto's tool sees."""
    def __init__(self, seed: int) -> None:
        self._seed = seed

    def getrandbits(self, _bits: int) -> int:
        return self._seed
