# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""The one contract every proposer and evaluator shares.

``Candidate`` is what a policy (or the agent, or a seeds artifact)
emits; ``Evaluation`` is what the loop records after the body runs.
``Outcome`` is proto's ``_proposal_outcomes`` — it drives results
rows, keep ranking, reject accounting, and the .tracebook spans.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from enum import Enum
from typing import Any


class Outcome(str, Enum):
    """Per-candidate verdict — proto's ``_proposal_outcomes``.

    ACCEPTED means the candidate passed every gate; REJECTED means a
    ``reject`` rule failed it cheap (remaining body eval skipped);
    FAILED means a body node errored; STOPPED is loop termination,
    not a candidate verdict — it marks the final record.
    """

    ACCEPTED = "accepted"
    REJECTED = "rejected"
    FAILED = "failed"
    STOPPED = "stopped"


@dataclass
class Candidate:
    """One proposal — what this iteration binds and who proposed it."""

    iter: int
    proposal_id: str           # f"{seed}:{iter}:{idx}" — replay identity
    bindings: dict[str, Any]   # slot → value (joined seq for seq domains)
    proposed_by: str           # "policy:grid" | "ai:<routine>" | "seeds"


@dataclass
class Evaluation:
    """What the loop knows about one candidate after the body ran.

    ``scores`` maps the optimizer term's ``out`` ref to its value;
    ``energy`` is the direction-normalized weighted composite
    (always minimize-oriented — ``max`` negates its terms).
    """

    proposal_id: str
    iter: int
    bindings: dict[str, Any] = field(default_factory=dict)
    outs: dict[str, Any] = field(default_factory=dict)
    scores: dict[str, float] = field(default_factory=dict)
    energy: float = math.nan  # unset must never rank (minimize)
    outcome: Outcome = Outcome.ACCEPTED
    rejected_by: str = ""      # rule label/index when REJECTED
    proposed_by: str = ""

    def row(self) -> dict[str, Any]:
        """History-row form the policies consume."""
        return {
            "proposal_id": self.proposal_id,
            "iter": self.iter,
            "bindings": self.bindings,
            "outs": self.outs,
            "scores": self.scores,
            "energy": self.energy,
            "outcome": self.outcome.value,
            "rejected_by": self.rejected_by,
            "proposed_by": self.proposed_by,
        }
