# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Search policies — the deterministic proposers behind
``params.optimizer.policy``.

A policy is a stateful object: built once per loop run from the
tunable ``Space``s + config + seed, it consumes the evaluation
``history`` (``Evaluation.row()`` dicts) and yields the next
``bindings`` dict — or ``None`` when exhausted/converged.

Every draw comes from ``rng_for(seed, "policy", ...)``-partitioned
streams, so the same config + history always proposes the same
candidate and no component's stream perturbs another's.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any

from ..spaces import Space


class Policy(ABC):
    """One running search over a fixed set of Spaces."""

    name: str

    def __init__(self, spaces: dict[str, Space], cfg: dict,
                 seed: int | str, num_steps: int = 0) -> None:
        self.spaces = dict(spaces)
        # iter-bound targets are the engine's, not ours
        self.tunables = [t for t, s in spaces.items()
                         if s.__class__.__name__ != "IterSpace"]
        self.cfg = cfg
        self.seed = seed
        self.num_steps = num_steps
        # the id a policy assigned to its most recent proposal — the
        # engine records it verbatim so internal bookkeeping (mcmc's
        # pending pool) keys to the same identity the history rows do
        self.last_pid: str | None = None

    @abstractmethod
    def propose(self, history: list[dict], it: int,
                ) -> dict[str, Any] | None:
        """The next candidate's bindings — ``None`` seals the loop."""


POLICIES: dict[str, type[Policy]] = {}


def policy(key: str):
    """``@policy("mcmc")`` registry — mirrors proto's @optimizer."""
    def wrap(cls: type[Policy]) -> type[Policy]:
        POLICIES[key] = cls
        cls.name = key
        return cls
    return wrap


def make_policy(name: str, tunables: list[dict], cfg: dict,
                seed: int | str, num_steps: int = 0,
                ) -> Policy | None:
    """Build a policy from frontend-shaped params — tunables compile
    to Spaces; an unknown or empty name yields ``None`` (no search)."""
    from ..spaces import space_of
    if not name:
        return None
    cls = POLICIES.get(name)
    if cls is None:
        raise ValueError(
            f"unknown policy {name!r} — one of {sorted(POLICIES)}")
    spaces = {}
    for t in tunables:
        sp = space_of(t)
        spaces[sp.target] = sp
    return cls(spaces, cfg, seed, num_steps)


from . import evolutionary, grid, mcmc, random_  # noqa: E402,F401

__all__ = ["Policy", "POLICIES", "policy", "make_policy"]
