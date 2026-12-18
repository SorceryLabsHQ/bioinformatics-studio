# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Deterministic seed derivation — the replay contract.

proto partitions program randomness with ``SeedSequence.spawn`` so
each component draws from an independent stream; we partition by
*name*: ``derive(seed, parts...)`` hashes the run seed with the
component's identity, so adding a tunable or a rule never perturbs
another component's stream. The exact formula is the contract —
changing it silently invalidates every prior run's reproducibility
claim, so it lives in one place and tests pin it.

Scheme (from PLAN_constraint_design.md):

    rng_tunable = derive(seed | target | iter)
    rng_span    = derive(seed | target | span_name | iter)
    rng_policy  = derive(seed | "policy" | policy-name | iter)
"""

from __future__ import annotations

import hashlib
import random


def derive(seed: int | str, *parts: object) -> int:
    """Deterministic child seed — sha256 over the seed and identity
    parts, folded to a signed 63-bit int (fits ``random.Random`` and
    ``np.random.RandomState``)."""
    h = hashlib.sha256(str(seed).encode())
    for p in parts:
        h.update(b"\x1f")          # unit separator — unambiguous join
        h.update(str(p).encode())
    return int.from_bytes(h.digest()[:8], "big") & ((1 << 63) - 1)


def rng_for(seed: int | str, *parts: object) -> random.Random:
    """A seeded ``random.Random`` for one component at one step."""
    return random.Random(derive(seed, *parts))


def proposal_id(seed: int | str, it: int, idx: int = 0) -> str:
    """Replay identity for a candidate — stable across identical runs."""
    return f"{seed}:{it}:{idx}"
