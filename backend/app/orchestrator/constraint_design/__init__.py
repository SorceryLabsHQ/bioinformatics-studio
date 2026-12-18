# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""constraint_design — the deterministic propose→evaluate→decide
engine behind Blueprint loops.

Pure search-space logic: ``spaces`` compile bind domains into
samplers/mutators, ``policies`` propose candidates, ``energy`` +
``rules`` evaluate, ``seeding`` partitions determinism, ``journal``
records. Body execution stays in ``bp_exec`` — nothing here runs a
node.
"""

from . import energy, rules, scheduling, seeding  # noqa: F401
from .energy import FILTER_PENALTY, apply_outcome, combine, term_value
from .policies import POLICIES, Policy, make_policy
from .records import Candidate, Evaluation, Outcome
from .rules import evaluate, fired
from .seeding import derive, proposal_id, rng_for
from .spaces import Space, space_of

__all__ = [
    "Candidate", "Evaluation", "Outcome",
    "Space", "space_of",
    "Policy", "POLICIES", "make_policy",
    "combine", "term_value", "apply_outcome", "FILTER_PENALTY",
    "evaluate", "fired",
    "derive", "rng_for", "proposal_id",
]
