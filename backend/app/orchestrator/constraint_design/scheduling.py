# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Annealing/interpolation schedules — ported verbatim from
proto-language ``utils/scheduling.py`` so MCMC temperature ramps
match proto exactly. ``temperature_at`` adds proto's step-shift:
step 1 = max_temp, step N = min_temp (``base(max(step-1,0), n-1)``).
"""

from __future__ import annotations

import math
from collections.abc import Callable

Schedule = Callable[[float, float], float]
"""f(step, total) → value."""


def _with_progress(fn: Callable[[float], float]) -> Schedule:
    def wrapped(step: float, total: float) -> float:
        t = 1.0 if total <= 0 else max(0.0, min(1.0, step / total))
        return fn(t)
    return wrapped


def constant_schedule(start: float, end: float = 0.0) -> Schedule:
    if not math.isfinite(start):
        raise ValueError(f"start must be finite, got {start}")
    return _with_progress(lambda _: start)


def linear_decay(start: float, end: float) -> Schedule:
    delta = end - start
    return _with_progress(lambda t: start + (delta * t))


def cosine_anneal(start: float, end: float) -> Schedule:
    amplitude = 0.5 * (start - end)
    return _with_progress(
        lambda t: end + amplitude * (1.0 + math.cos(math.pi * t)))


def exponential_decay(start: float, end: float) -> Schedule:
    for name, value in (("start", start), ("end", end)):
        if value <= 0:
            raise ValueError(
                f"{name} must be > 0 for exponential decay, got {value}")
    ratio = end / start
    return _with_progress(lambda t: start * (ratio ** t))


def hinge_schedule(start: float, end: float) -> Schedule:
    return _with_progress(lambda t: max(end * t, start))


def quadratic_decay(start: float, end: float) -> Schedule:
    return _with_progress(
        lambda t: end + (start - end) * (1.0 - t) ** 2)


SCHEDULES: dict[str, Callable[[float, float], Schedule]] = {
    "constant": constant_schedule,
    "cosine": cosine_anneal,
    "exponential": exponential_decay,
    "hinge": hinge_schedule,
    "linear": linear_decay,
    "quadratic": quadratic_decay,
}


def temperature_at(
    schedule: str, step: int, num_steps: int,
    max_temp: float, min_temp: float,
) -> float:
    """MCMC temperature at ``step`` — proto's wrapper: for
    ``num_steps > 1`` the base schedule sees ``max(step-1, 0)`` over
    ``n-1`` so step 1 is exactly max_temp and step N exactly min_temp;
    ``num_steps <= 1`` degenerates to constant max_temp."""
    if schedule not in SCHEDULES:
        raise ValueError(
            f"unknown schedule {schedule!r} — one of "
            f"{sorted(SCHEDULES)}")
    base = SCHEDULES[schedule](max_temp, min_temp)
    if num_steps <= 1:
        return max_temp
    return base(max(step - 1, 0), num_steps - 1)


MAX_EXP_ARG = 50.0
"""Cap on the Metropolis-Hastings exponent — proto's overflow guard."""


def mcmc_alpha(
    current_energy: float, proposed_energy: float,
    temperature: float,
) -> float:
    """Metropolis-Hastings acceptance — proto's ``_compute_mcmc_alpha``:

    ``min(1, exp(-(E_new - E_old) / T))``; infinite proposals reject,
    finite proposals always beat infinite current state.
    """
    if math.isinf(proposed_energy):
        return 0.0
    if math.isinf(current_energy):
        return 1.0
    log_ratio = -(proposed_energy - current_energy) / temperature
    return float(min(1.0, math.exp(min(log_ratio, MAX_EXP_ARG))))
