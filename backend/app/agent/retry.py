# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Transient retry — one bounded retry for provider-level hiccups.

Transient failures (daemon hiccup, reset connection) get one backoff
retry. Non-transient errors (bad model, malformed request) surface
immediately — retrying a deterministic failure is a doom loop with
extra steps.
"""

from __future__ import annotations

import asyncio
import random
from typing import Any, Awaitable, Callable

_TRANSIENT_HINTS = ("connect", "timeout", "reset", "broken pipe",
                    "temporarily", "503", "502", "429", "rate limit",
                    "rate_limit", "overloaded", "too many", "529",
                    "upstream")


async def with_retry(fn: Callable[[], Awaitable[Any]], *,
                     attempts: int = 2, base_delay: float = 0.5,
                     is_transient: Callable[[BaseException], bool] | None = None,
                     ) -> Any:
    for attempt in range(attempts):
        try:
            return await fn()
        except Exception as e:
            if attempt + 1 >= attempts or not _transient(e, is_transient):
                raise
            await asyncio.sleep(base_delay * (2 ** attempt)
                                + random.random() * 0.1)


def _transient(e: BaseException, check: Any = None) -> bool:
    if check:
        return check(e)
    blob = f"{type(e).__name__} {e}".lower()
    return any(h in blob for h in _TRANSIENT_HINTS)
