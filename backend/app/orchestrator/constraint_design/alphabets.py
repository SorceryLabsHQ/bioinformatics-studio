# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Sequence alphabets, IUPAC pools, codon schemes — ported verbatim
from proto-tools ``tools/mutagenesis/codons.py`` so the mutation math
is bit-identical to proto's random samplers.

The tables (``CODON_TO_AA``, ``IUPAC_DNA``) and the weight derivation
(codon count per amino acid, stops excluded unless ``include_stop``)
are the contract; ``tests/constraint_design`` asserts them against
the proto implementation directly when the repo is present.
"""

from __future__ import annotations

import functools
import random
from collections.abc import Collection

DNA_NUCLEOTIDES = "ACGT"
RNA_NUCLEOTIDES = "ACGU"
PROTEIN_AMINO_ACIDS = "ACDEFGHIKLMNPQRSTVWY"

# ---------------------------------------------------------------------------
# Standard genetic code (codon → amino acid) — proto codons.CODON_TO_AA
# ---------------------------------------------------------------------------

CODON_TO_AA: dict[str, str] = {
    "TTT": "F", "TTC": "F", "TTA": "L", "TTG": "L",
    "CTT": "L", "CTC": "L", "CTA": "L", "CTG": "L",
    "ATT": "I", "ATC": "I", "ATA": "I", "ATG": "M",
    "GTT": "V", "GTC": "V", "GTA": "V", "GTG": "V",
    "TCT": "S", "TCC": "S", "TCA": "S", "TCG": "S",
    "CCT": "P", "CCC": "P", "CCA": "P", "CCG": "P",
    "ACT": "T", "ACC": "T", "ACA": "T", "ACG": "T",
    "GCT": "A", "GCC": "A", "GCA": "A", "GCG": "A",
    "TAT": "Y", "TAC": "Y", "TAA": "*", "TAG": "*",
    "CAT": "H", "CAC": "H", "CAA": "Q", "CAG": "Q",
    "AAT": "N", "AAC": "N", "AAA": "K", "AAG": "K",
    "GAT": "D", "GAC": "D", "GAA": "E", "GAG": "E",
    "TGT": "C", "TGC": "C", "TGA": "*", "TGG": "W",
    "CGT": "R", "CGC": "R", "CGA": "R", "CGG": "R",
    "AGT": "S", "AGC": "S", "AGA": "R", "AGG": "R",
    "GGT": "G", "GGC": "G", "GGA": "G", "GGG": "G",
}

# IUPAC ambiguity codes → concrete bases — proto codons.IUPAC_DNA
IUPAC_DNA: dict[str, str] = {
    "A": "A", "C": "C", "G": "G", "T": "T",
    "R": "AG", "Y": "CT", "S": "GC", "W": "AT",
    "K": "GT", "M": "AC",
    "B": "CGT", "D": "AGT", "H": "ACT", "V": "ACG",
    "N": "ACGT",
}

COMMON_CODON_SCHEMES: list[str] = [
    "UNIFORM", "NNN", "NNK", "NNS", "NDT", "DBK", "NRT",
]

SENSE_CODONS: list[str] = [c for c, aa in CODON_TO_AA.items() if aa != "*"]
STOP_CODONS: list[str] = [c for c, aa in CODON_TO_AA.items() if aa == "*"]


def _expand_degenerate_codon(codon: str) -> list[str]:
    """Expand a 3-letter degenerate codon into all concrete codons."""
    pools = [list(IUPAC_DNA[base]) for base in codon]
    results = [""]
    for pool in pools:
        results = [r + b for r in results for b in pool]
    return results


@functools.cache
def get_codon_scheme(
    name: str, include_stop: bool = False
) -> dict[str, "list[str] | dict[str, float]"]:
    """Codons and amino-acid weights for a scheme — proto's exact rule:
    each AA's weight is the number of codons in the scheme encoding it
    (``UNIFORM`` → all 20 equal; ``include_stop`` keeps ``"*"``)."""
    name = name.upper()
    if name == "UNIFORM":
        weights = dict.fromkeys(PROTEIN_AMINO_ACIDS, 1.0)
        if include_stop:
            weights["*"] = 1.0
        return {"codons": [], "amino_acids": sorted(weights),
                "weights": weights}

    codons = _expand_degenerate_codon(name)
    weights: dict[str, float] = {}
    for codon in codons:
        aa = CODON_TO_AA.get(codon)
        if aa is None or (aa == "*" and not include_stop):
            continue
        weights[aa] = weights.get(aa, 0.0) + 1.0

    if not weights:
        raise ValueError(
            f"Codon scheme '{name}' produces no amino acids "
            f"(all stop codons).")

    return {"codons": codons, "amino_acids": sorted(weights),
            "weights": weights}


def amino_acid_weights(
    scheme: str,
    *,
    include_stop: bool = False,
    excluded_amino_acids: Collection[str] | None = None,
) -> dict[str, float]:
    """Sampling weights for a scheme after optional exclusions —
    proto's ``amino_acid_weights`` verbatim."""
    info = get_codon_scheme(scheme, include_stop=include_stop)
    weights = info["weights"]
    assert isinstance(weights, dict)
    if excluded_amino_acids:
        excluded = set(excluded_amino_acids)
        weights = {aa: w for aa, w in weights.items()
                   if aa not in excluded}
        if not weights:
            raise ValueError(
                f"excluded_amino_acids removes every residue reachable "
                f"by codon scheme '{scheme}'.")
    return weights


def sample_amino_acid(
    scheme: str,
    rng: random.Random,
    *,
    include_stop: bool = False,
    excluded_amino_acids: Collection[str] | None = None,
) -> str:
    """Weighted AA draw — proto's ``rng.choices(aas, weights, k=1)``."""
    weights = amino_acid_weights(
        scheme, include_stop=include_stop,
        excluded_amino_acids=excluded_amino_acids)
    return rng.choices(list(weights), weights=list(weights.values()),
                       k=1)[0]


@functools.cache
def get_substitution_pool(iupac: str) -> list[str]:
    """Expand an IUPAC ambiguity code into concrete nucleotides."""
    iupac = iupac.upper()
    if iupac not in IUPAC_DNA:
        raise ValueError(
            f"Unknown IUPAC code '{iupac}'. Valid codes: "
            f"{', '.join(sorted(IUPAC_DNA))}")
    return list(IUPAC_DNA[iupac])


def sample_nucleotide(iupac: str, rng: random.Random) -> str:
    """Uniform draw from an IUPAC pool — proto's ``rng.choice(pool)``."""
    return rng.choice(get_substitution_pool(iupac))


def alphabet_chars(alphabet: str, custom_chars: str = "") -> str:
    """The pattern-level character set for an alphabet name."""
    if alphabet == "dna":
        return DNA_NUCLEOTIDES
    if alphabet == "rna":
        return RNA_NUCLEOTIDES
    if alphabet == "protein":
        return PROTEIN_AMINO_ACIDS
    return custom_chars
