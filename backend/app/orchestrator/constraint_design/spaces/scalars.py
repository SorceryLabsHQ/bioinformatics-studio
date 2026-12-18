# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Scalar domain kinds — values list, numeric range, iteration index."""

from __future__ import annotations

from typing import Any

from . import Space


class ListSpace(Space):
    """An explicit candidate list — ``values: [...]``."""

    def __init__(self, target: str, values: list[Any]) -> None:
        if not values:
            raise ValueError(
                f"tunable {target!r}: list domain has no values")
        self.target = target
        self.values = values

    def sample(self, rng) -> Any:
        if not self.values:
            return None
        return rng.choice(self.values)

    def mutate(self, value: Any, rng) -> Any:
        others = [v for v in self.values if v != value]
        return rng.choice(others or self.values) if self.values else None

    def size(self) -> int | None:
        return len(self.values) or None

    def enumerate(self) -> list[Any] | None:
        return list(self.values)

    def contains(self, value: Any) -> bool:
        return value in self.values


class RangeSpace(Space):
    """A numeric ``min..max`` domain — continuous by default, a grid
    when ``step`` is set (matches search.py's range semantics)."""

    def __init__(self, target: str, lo: float, hi: float,
                 step: float | None = None) -> None:
        self.target = target
        self.lo, self.hi, self.step = lo, hi, step

    def _grid(self) -> list[float]:
        vals, v, guard = [], self.lo, 0
        step = self.step or 1.0
        while v <= self.hi + 1e-9 and guard < 100_000:
            vals.append(v)
            v += step
            guard += 1
        return vals

    def sample(self, rng) -> Any:
        if self.step:
            return rng.choice(self._grid())
        return rng.uniform(self.lo, self.hi)

    def mutate(self, value: Any, rng) -> Any:
        if self.step:
            others = [v for v in self._grid() if v != value]
            return rng.choice(others or self._grid())
        cur = value if isinstance(value, (int, float)) else self.lo
        span = (self.hi - self.lo) or 1.0
        return max(self.lo, min(self.hi,
                                cur + rng.gauss(0, span / 4)))

    def size(self) -> int | None:
        return len(self._grid()) if self.step else None

    def enumerate(self) -> list[Any] | None:
        return self._grid() if self.step else None

    def contains(self, value: Any) -> bool:
        if not isinstance(value, (int, float)) \
                or isinstance(value, bool):
            return False
        if not (self.lo - 1e-9 <= value <= self.hi + 1e-9):
            return False
        if self.step:
            k = (value - self.lo) / self.step
            return abs(k - round(k)) < 1e-9
        return True


class IterSpace(Space):
    """The iteration index — the engine binds it directly, so sample
    and mutate both yield ``None`` (the policy skips this target and
    the loop fills ``iter`` itself)."""

    def __init__(self, target: str) -> None:
        self.target = target

    def sample(self, rng) -> Any:
        return None

    def mutate(self, value: Any, rng) -> Any:
        return None
