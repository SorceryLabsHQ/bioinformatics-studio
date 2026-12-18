# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Search spaces — every bind domain kind compiles to a ``Space``:
``sample`` (uniform proposal), ``mutate`` (local move for
mcmc/evolutionary), ``size``/``enumerate`` (grid). Policies stay
generic — a new domain kind never touches a policy.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any


class Space(ABC):
    """One tunable's search domain."""

    target: str

    @abstractmethod
    def sample(self, rng) -> Any:
        """A uniform/initializer draw — random policy, cold starts."""

    @abstractmethod
    def mutate(self, value: Any, rng) -> Any:
        """A local move from ``value`` — mcmc / evolutionary steps."""

    def size(self) -> int | None:
        """Finite space cardinality for grid enumeration; None = not
        enumerable (continuous range, iter, unbounded seq)."""
        return None

    def enumerate(self) -> list[Any] | None:
        """The finite value list for grid; None when not enumerable."""
        return None

    def contains(self, value: Any) -> bool:
        """Is ``value`` inside the domain — the hard validation an
        AI/item proposal gets (policy output is in-domain by
        construction and never checked). Default True: engine-owned
        targets (iter) and unverifiable kinds pass."""
        return True


def space_of(tunable: dict) -> Space:
    """Compile one ``params.optimizer.tunables[]`` entry into a Space.

    Dispatch mirrors the frontend ``domainKind`` inference: seq > iter
    > range (min or max) > values.
    """
    from .scalars import IterSpace, ListSpace, RangeSpace
    from .seqspace import SeqSpace

    target = str(tunable.get("target") or "")
    if not target:
        raise ValueError("tunable missing 'target'")
    if tunable.get("seq"):
        return SeqSpace(target, tunable["seq"])
    if tunable.get("iter"):
        return IterSpace(target)
    if isinstance(tunable.get("min"), (int, float)) or \
            isinstance(tunable.get("max"), (int, float)):
        return RangeSpace(
            target,
            lo=float(tunable.get("min") or 0),
            hi=float(tunable.get("max") or 1),
            step=tunable.get("step"))
    return ListSpace(target, list(tunable.get("values") or []))


__all__ = ["Space", "space_of", "IterSpace", "ListSpace", "RangeSpace",
           "SeqSpace"]
