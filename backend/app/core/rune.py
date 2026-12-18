# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""RUNE-1 recommender client — the thin seam between studio and the
runbook suggestion service.

Deliberately small: the server owns ranking, wiring prediction and
personalization; this client owns transport + timeout + the down/
unconfigured signal shapes. The recommender is a copilot, never a
dependency — every failure mode here must read as 'no suggestions',
not as a broken canvas.
"""

from __future__ import annotations

import logging
from typing import Any

import httpx

log = logging.getLogger(__name__)

# suggestions are interactive — a slow copilot is worse than none. The
# server itself answers in ~7ms p50; the budget here is LAN+noise.
TIMEOUT_S = 4.0


class RuneDown(Exception):
    """The recommender is unreachable or misconfigured — callers map
    this to their own 'no suggestions' shape, never a user-facing 500."""


def _post(
    rune_url: str,
    path: str,
    payload: dict[str, Any],
    *,
    auth_bearer: str | None = None,
) -> dict[str, Any]:
    """POST one JSON payload. Raises RuneDown on any transport/HTTP
    failure; the server's own payload otherwise passes through verbatim.

    When ``rune_url`` points at the llm-gateway ``/v1/rune`` prefix,
    pass ``auth_bearer`` (sk-gw-*) so the gateway can authenticate and
    rewrite ``user_id``. Direct RUNE URLs ignore the header.
    """
    headers: dict[str, str] = {}
    if auth_bearer:
        headers["authorization"] = f"Bearer {auth_bearer}"
    try:
        with httpx.Client(timeout=TIMEOUT_S) as client:
            r = client.post(f"{rune_url}{path}", json=payload, headers=headers)
            r.raise_for_status()
            return r.json()
    except (httpx.HTTPError, ValueError) as e:
        raise RuneDown(str(e)) from e


def suggest_next(
    rune_url: str,
    user_id: str,
    source_type: str,
    *,
    exclude_types: list[str] | None = None,
    top_k: int = 3,
    task: str = "next",
    auth_bearer: str | None = None,
) -> dict[str, Any]:
    """Next-node suggestions for a source node type."""
    return _post(
        rune_url,
        "/v1/suggest/next",
        {
            "user_id": user_id,
            "source_type": source_type,
            "exclude_types": exclude_types or [],
            "top_k": top_k,
            "task": task,
        },
        auth_bearer=auth_bearer,
    )


def suggest_wiring(
    rune_url: str,
    user_id: str,
    pairs: list[dict[str, str]],
    *,
    auth_bearer: str | None = None,
) -> dict[str, Any]:
    """Edge prediction over existing-node type pairs — the graph-completion
    question: both nodes already sit on the canvas unwired, so the model
    scores the A→B edge itself rather than proposing new nodes."""
    return _post(
        rune_url,
        "/v1/suggest/wiring",
        {"user_id": user_id, "pairs": pairs},
        auth_bearer=auth_bearer,
    )


def suggest_prev(
    rune_url: str,
    user_id: str,
    target_type: str,
    *,
    exclude_types: list[str] | None = None,
    top_k: int = 3,
    auth_bearer: str | None = None,
) -> dict[str, Any]:
    """Predecessor suggestions — the upstream mirror of suggest_next:
    rank node types that should feed this target."""
    return _post(
        rune_url,
        "/v1/suggest/prev",
        {
            "user_id": user_id,
            "target_type": target_type,
            "exclude_types": exclude_types or [],
            "top_k": top_k,
        },
        auth_bearer=auth_bearer,
    )


def send_feedback(
    rune_url: str,
    user_id: str,
    kind: str,
    *,
    source_type: str | None = None,
    candidate_type: str | None = None,
    task: str = "next",
    rank_shown: int | None = None,
    meta: dict[str, Any] | None = None,
    auth_bearer: str | None = None,
) -> dict[str, Any]:
    """Record one impression/accept/reject/ignore-style feedback event."""
    return _post(
        rune_url,
        "/v1/feedback",
        {
            "user_id": user_id,
            "kind": kind,
            "source_type": source_type,
            "candidate_type": candidate_type,
            "task": task,
            "rank_shown": rank_shown,
            "meta": meta or {},
        },
        auth_bearer=auth_bearer,
    )


def send_transition(
    rune_url: str,
    user_id: str,
    source_type: str,
    target_type: str,
    *,
    auth_bearer: str | None = None,
) -> dict[str, Any]:
    """Record a real wired edge — the strongest learning signal."""
    return _post(
        rune_url,
        "/v1/transition",
        {"user_id": user_id, "source_type": source_type, "target_type": target_type},
        auth_bearer=auth_bearer,
    )


def save_canvas_snapshot(
    rune_url: str,
    user_id: str,
    canvas_id: str,
    graph: dict[str, Any],
    *,
    title: str | None = None,
    auth_bearer: str | None = None,
) -> dict[str, Any]:
    """Persist a full canvas snapshot (id + graph) for training/backup."""
    return _post(
        rune_url,
        "/v1/canvas/snapshot",
        {
            "user_id": user_id,
            "canvas_id": canvas_id,
            "title": title,
            "graph": graph,
        },
        auth_bearer=auth_bearer,
    )


def send_execution(
    rune_url: str,
    user_id: str,
    *,
    canvas_id: str | None = None,
    status: str,
    runtime_s: float | None = None,
    error: str | None = None,
    meta: dict[str, Any] | None = None,
    auth_bearer: str | None = None,
) -> dict[str, Any]:
    """Record a workflow run outcome (success/failed/…) for training weight."""
    return _post(
        rune_url,
        "/v1/execution",
        {
            "user_id": user_id,
            "canvas_id": canvas_id,
            "status": status,
            "runtime_s": runtime_s,
            "error": error,
            "meta": meta or {},
        },
        auth_bearer=auth_bearer,
    )
