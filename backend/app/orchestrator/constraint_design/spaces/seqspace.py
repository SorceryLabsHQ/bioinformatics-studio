# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""SeqSpace — a ``seq`` bind domain compiled into a Space.

The pattern is ``{alphabet, custom_chars?, spans:[{fixed,seq} |
{var,name,len,seed_seq?,mut?,rate?,exclude?,strategy?,scheme?}]}``.
``join`` concatenates spans in order (fixed verbatim); ``sample``
fills every var position (de novo, or mutates ``seed_seq`` when the
span carries one); ``mutate`` re-splits the joined sequence at the
declared boundaries and mutates only var spans.

Mutation is a faithful port of proto-tools' masking semantics:
positions are chosen by ``np.random.RandomState(seed)`` uniform
weighted-draw (``weighted_sample``), bases are filled left-to-right
by ``random.Random(seed)`` — the same two-stream split proto uses,
which is what makes the differential tests bit-exact. Count
resolution is proto's ``_resolve_count``: ``mut`` > ``rate`` >
default 30%, ``max(1, round(designable * rate))``, error when the
count exceeds designable tokens.
"""

from __future__ import annotations

import random
from typing import Any

import numpy as np

from . import Space
from ..alphabets import (
    CODON_TO_AA, IUPAC_DNA, alphabet_chars, amino_acid_weights,
    get_codon_scheme, get_substitution_pool)

MASK_TOKEN = "_"

# strategies our span model supports; anything else falls back to
# uniform character resampling over the alphabet
_STRATEGIES = {"random-nt", "codon", "kmer", "random-aa"}


def _resolve_count(num_mutations: int | None,
                   mask_fraction: float | None,
                   n_designable: int) -> int:
    """proto's ``_resolve_count`` verbatim — exact > fraction > 30%,
    fraction over designable tokens, at least 1 when any exist."""
    if num_mutations is not None and mask_fraction is not None:
        raise ValueError("Set mut or rate, not both")
    if num_mutations is not None:
        if num_mutations < 0:
            raise ValueError(f"mut must be >= 0, got {num_mutations}")
        return num_mutations
    if mask_fraction is not None:
        count = round(n_designable * mask_fraction)
        return max(1, count) if n_designable > 0 else 0
    return max(1, round(n_designable * 0.3)) if n_designable > 0 else 0


def _uniform_choice(np_rng: np.random.RandomState, n: int, k: int,
                    ) -> np.ndarray:
    """proto's ``weighted_sample`` on uniform scores — softmax(uniform)
    is ``1/n`` each, so this is ``choice(k, replace=False, p=1/n)``."""
    p = np.full(n, 1.0 / n)
    return np_rng.choice(n, size=k, replace=False, p=p)


def _tokenize(seq: str, token_size: int) -> list[str]:
    return [seq[i:i + token_size]
            for i in range(0, len(seq) - len(seq) % token_size,
                           token_size)]


class SeqSpace(Space):
    """A sequence-pattern domain — one bind = one molecule."""

    def __init__(self, target: str, pattern: dict) -> None:
        self.target = target
        self.alphabet = str(pattern.get("alphabet") or "dna")
        self.chars = alphabet_chars(self.alphabet,
                                    str(pattern.get("custom_chars") or ""))
        self.spans: list[dict] = []
        pos = 0
        for i, s in enumerate(pattern.get("spans") or []):
            kind = str(s.get("kind") or "fixed")
            if kind == "fixed":
                seq = str(s.get("seq") or "")
                length = len(seq)
            else:
                seq = ""
                length = max(0, int(s.get("len") or 0))
            self.spans.append({
                "kind": kind, "idx": i, "seq": seq, "len": length,
                "name": str(s.get("name") or f"span{i}"),
                "seed_seq": str(s.get("seed_seq") or ""),
                "mut": s.get("mut"), "rate": s.get("rate"),
                "exclude": str(s.get("exclude") or ""),
                "strategy": str(s.get("strategy") or "random-nt"),
                "scheme": str(s.get("scheme") or ""),
                "start": pos,
            })
            pos += length
        self.total_len = pos
        for s in self.spans:
            if s["kind"] != "var" or s["strategy"] not in ("codon", "kmer"):
                continue
            # proto's split_tokens: a codon sequence must divide
            # evenly — partial trailing tokens can't be masked/filled
            if s["len"] % 3:
                raise ValueError(
                    f"span {s['name']!r}: {s['strategy']} strategy "
                    f"requires len a multiple of 3, got {s['len']}")
            seed = s["seed_seq"]
            if seed and len(seed) < s["len"] and len(seed) % 3:
                raise ValueError(
                    f"span {s['name']!r}: {s['strategy']} strategy "
                    f"requires seed_seq a whole number of codons, "
                    f"got {len(seed)} bases")

    # -- span layout -----------------------------------------------------

    def var_spans(self) -> list[dict]:
        return [s for s in self.spans if s["kind"] == "var"]

    def split(self, seq: str) -> list[str]:
        """Re-split a joined sequence at the declared boundaries."""
        if len(seq) != self.total_len:
            raise ValueError(
                f"seq length {len(seq)} != pattern length "
                f"{self.total_len}")
        return [seq[s["start"]:s["start"] + s["len"]]
                for s in self.spans]

    def join(self, parts: list[str]) -> str:
        return "".join(parts)

    # -- per-span samplers -------------------------------------------------

    def _fill_char(self, sp: dict, py: random.Random) -> str:
        """One character draw honoring strategy + scheme + exclude —
        proto's per-position fill order (left to right)."""
        strategy, chars = sp["strategy"], self.chars
        excl = set(sp["exclude"])
        if strategy == "random-aa" and self.alphabet == "protein":
            weights = amino_acid_weights(
                sp["scheme"] or "UNIFORM",
                excluded_amino_acids=excl or None)
            return py.choices(list(weights),
                              weights=list(weights.values()), k=1)[0]
        scheme = sp["scheme"]
        if strategy == "random-nt" and self.alphabet in ("dna", "rna") \
                and scheme in IUPAC_DNA:
            # proto's substitution_scheme — an IUPAC code IS the pool
            pool = [c.replace("T", "U") if self.alphabet == "rna" else c
                    for c in get_substitution_pool(scheme)]
            pool = [c for c in pool if c in chars]
        else:
            pool = list(chars)
        pool = [c for c in pool if c not in excl]
        if not pool:
            raise ValueError(
                f"exclude removes every character of span "
                f"{sp['name']!r}")
        return py.choice(pool)

    def _fill_codon(self, sp: dict, py: random.Random) -> str:
        """One whole-codon draw — uniform over the scheme's concrete
        codons (``NNN`` → all 64; stops stay in — proto draws them too
        unless the scheme excludes them). ``exclude`` removes codons
        containing excluded bases; RNA converts T→U."""
        excl = set(sp["exclude"])
        codons = [c for c in (get_codon_scheme(
            sp["scheme"] or "NNN", include_stop=True)["codons"]
            or list(CODON_TO_AA))
            if not excl & set(c)]
        if not codons:
            raise ValueError(
                f"exclude removes every codon of span {sp['name']!r}")
        codon = py.choice(codons)
        return codon.replace("T", "U") if self.alphabet == "rna" else codon

    # -- the proto mask→fill sequence --------------------------------------

    def _mutate_span(self, seq: str, sp: dict, seed: int) -> str:
        """One var span: mask positions (np.RandomState) then fill
        masked tokens left-to-right (random.Random) — call-for-call
        identical to proto's strategy-mask → sample fill."""
        strategy = sp["strategy"]
        if strategy not in _STRATEGIES:
            strategy = "random-nt"
        token = 3 if strategy in ("codon", "kmer") else 1
        np_rng = np.random.RandomState(seed % (2 ** 32))
        py = random.Random(seed)

        tokens = _tokenize(seq, token)
        whole = MASK_TOKEN * token
        for t in tokens:
            if MASK_TOKEN in t and t != whole:
                raise ValueError(
                    f"partial mask in span {sp['name']!r}: a mask must "
                    f"cover a whole token ({whole!r})")
        designable = [i for i, t in enumerate(tokens) if t != whole]
        count = _resolve_count(sp["mut"], sp["rate"], len(designable))
        if count > len(designable):
            raise ValueError(
                f"span {sp['name']!r}: requested {count} mutations but "
                f"only {len(designable)} designable tokens")

        if designable and count > 0:
            chosen = set(int(i) for i in
                         _uniform_choice(np_rng, len(designable),
                                         min(count, len(designable))))
            for di in chosen:
                tokens[designable[di]] = whole

        for i, t in enumerate(tokens):
            if t != whole:
                continue
            if token == 3 and strategy == "codon":
                tokens[i] = self._fill_codon(sp, py)
            else:
                tokens[i] = "".join(
                    self._fill_char(sp, py) for _ in range(token))
        tail = seq[len(tokens) * token:]
        return "".join(tokens) + tail

    def _fill_span_whole(self, sp: dict, seed: int) -> str:
        """De novo span fill — every token masked, count bypassed
        (proto's empty-segment random init uses a default strategy:
        zero designable → zero masks → every ``_`` filled)."""
        return self._mutate_span(MASK_TOKEN * sp["len"],
                                 {**sp, "mut": None, "rate": None},
                                 seed)

    # -- Space API ---------------------------------------------------------

    def _seed_base(self, sp: dict) -> str:
        """The span's starting sequence — seed_seq normalized to the
        span length (truncated, or ``_``-padded so the remainder is
        sampled); blank → fully masked (de novo)."""
        seed_seq = sp["seed_seq"][:sp["len"]]
        if len(seed_seq) < sp["len"]:
            seed_seq += MASK_TOKEN * (sp["len"] - len(seed_seq))
        return seed_seq

    def sample(self, rng) -> Any:
        """Initializer draw — fixed verbatim; var = seed_seq mutated,
        or de novo fill when no seed_seq (proto's random init)."""
        parts = []
        for s in self.spans:
            if s["kind"] == "fixed":
                parts.append(s["seq"])
                continue
            seed = rng.getrandbits(64)
            if s["seed_seq"]:
                # starting sequence → mutate it (proto's
                # STARTING_SEQUENCE path; its own mut/rate applies)
                parts.append(
                    self._mutate_span(self._seed_base(s), s, seed))
            else:
                # no starting sequence → de novo fill (proto's
                # empty-segment random init — count bypassed)
                parts.append(self._fill_span_whole(s, seed))
        return self.join(parts)

    def mutate(self, value: Any, rng) -> Any:
        """One local move — each var span mutates by its own count
        spec; fixed spans pass through byte-identical."""
        seq = str(value or "")
        parts = self.split(seq)
        out = []
        for s, part in zip(self.spans, parts):
            if s["kind"] == "fixed":
                out.append(part)
            else:
                out.append(self._mutate_span(part, s,
                                             rng.getrandbits(64)))
        return self.join(out)

    def size(self) -> int | None:
        return None

    def contains(self, value: Any) -> bool:
        """Domain validation for externally-proposed sequences —
        right length, alphabet-clean, fixed spans byte-identical.
        Var-span chars are the only free positions."""
        if not isinstance(value, str) or len(value) != self.total_len:
            return False
        chars = set(self.chars)
        for s in self.spans:
            part = value[s["start"]:s["start"] + s["len"]]
            if s["kind"] == "fixed":
                if part != s["seq"]:
                    return False
            elif any(c not in chars for c in part):
                return False
        return True
