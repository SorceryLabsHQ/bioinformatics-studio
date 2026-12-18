# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""RUNE-1 proxy routes — the browser never talks to the recommender
directly. Traffic goes:

  browser → Studio /api/rune/* → llm-gateway /v1/rune/* → RUNE-1

``endpoints.rune_url`` should be the gateway prefix
(``http://gateway:9100/v1/rune``). The gateway authenticates the
sk-gw-* key and overwrites ``user_id``; Studio still injects the
Firebase uid as a hint and never trusts a client-supplied one.

Failure posture: recommender down or unconfigured is a 503 the
frontend treats as 'no copilot' — the canvas must never break over a
suggestion.
"""

import logging
import os
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from ...core.config import feature_enabled
from ...core.endpoints import resolve
from ...core.rune import (
    RuneDown,
    save_canvas_snapshot,
    send_execution,
    send_feedback,
    send_transition,
    suggest_next,
    suggest_prev,
    suggest_wiring,
)
from ...deps import require_auth

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/rune", tags=["rune"])


class SuggestNextBody(BaseModel):
    source_type: str = Field(min_length=1, max_length=200)
    exclude_types: list[str] = Field(default_factory=list, max_length=50)
    top_k: int = Field(default=3, ge=1, le=8)
    task: str = Field(default="next", pattern="^(next|branch)$")


class SuggestPrevBody(BaseModel):
    target_type: str = Field(min_length=1, max_length=200)
    exclude_types: list[str] = Field(default_factory=list, max_length=50)
    top_k: int = Field(default=3, ge=1, le=8)


class WiringPair(BaseModel):
    source_type: str = Field(min_length=1, max_length=200)
    target_type: str = Field(min_length=1, max_length=200)


class WiringBody(BaseModel):
    pairs: list[WiringPair] = Field(default_factory=list, max_length=200)


class FeedbackBody(BaseModel):
    kind: str = Field(pattern="^(impression|accept|reject|ignore|insert|delete)$")
    source_type: str | None = Field(default=None, max_length=200)
    candidate_type: str | None = Field(default=None, max_length=200)
    task: str = Field(default="next", max_length=40)
    rank_shown: int | None = Field(default=None, ge=1, le=50)
    meta: dict[str, Any] = Field(default_factory=dict)


class TransitionBody(BaseModel):
    source_type: str = Field(min_length=1, max_length=200)
    target_type: str = Field(min_length=1, max_length=200)


class CanvasSnapshotBody(BaseModel):
    canvas_id: str = Field(min_length=1, max_length=128)
    title: str | None = Field(default=None, max_length=512)
    graph: dict[str, Any]


class ExecutionBody(BaseModel):
    canvas_id: str | None = Field(default=None, max_length=128)
    status: str = Field(pattern="^(success|failed|partial|cancelled)$")
    runtime_s: float | None = Field(default=None, ge=0)
    error: str | None = Field(default=None, max_length=2000)
    meta: dict[str, Any] = Field(default_factory=dict)


def _endpoint_url(require_telemetry: bool = False) -> str:
    if not feature_enabled("rune", default=False, env_var="SORCERY_RUNE"):
        raise HTTPException(503, "recommender disabled")
    if require_telemetry and not feature_enabled(
        "rune_telemetry", default=False, env_var="SORCERY_RUNE_TELEMETRY"
    ):
        raise HTTPException(503, "recommender telemetry disabled")
    rune_url = resolve().rune_url
    if not rune_url:
        raise HTTPException(503, "recommender not configured")
    return rune_url


def _gateway_bearer(request: Request, user_id: str) -> str | None:
    """Prefer the per-user sk-gw key from Studio secrets; fall back to
    the deployment mesh key."""
    try:
        secrets_svc = getattr(request.app.state, "secrets", None)
        if secrets_svc is not None:
            for ref in (f"gateway:api_key:u:{user_id}", "gateway:api_key"):
                try:
                    key = secrets_svc.resolve(ref)
                    if key:
                        return key
                except Exception:
                    continue
    except Exception:
        pass
    return os.environ.get("SORCERY_GATEWAY_API_KEY") or os.environ.get(
        "SORCERY_GW_API_KEY"
    )


@router.post("/suggest")
def suggest(request: Request, body: SuggestNextBody) -> dict:
    user = require_auth(request)
    rune_url = _endpoint_url()
    try:
        return suggest_next(
            rune_url,
            user.id,
            body.source_type,
            exclude_types=body.exclude_types,
            top_k=body.top_k,
            task=body.task,
            auth_bearer=_gateway_bearer(request, user.id),
        )
    except RuneDown as e:
        log.info("rune unreachable: %s", e)
        raise HTTPException(503, "recommender unreachable") from e


@router.post("/prev")
def prev(request: Request, body: SuggestPrevBody) -> dict:
    """Predecessor suggestions — node types that should feed the target."""
    user = require_auth(request)
    rune_url = _endpoint_url()
    try:
        return suggest_prev(
            rune_url,
            user.id,
            body.target_type,
            exclude_types=body.exclude_types,
            top_k=body.top_k,
            auth_bearer=_gateway_bearer(request, user.id),
        )
    except RuneDown as e:
        log.info("rune unreachable: %s", e)
        raise HTTPException(503, "recommender unreachable") from e


@router.post("/wiring")
def wiring(request: Request, body: WiringBody) -> dict:
    """Edge prediction between types of nodes already on the canvas."""
    user = require_auth(request)
    rune_url = _endpoint_url()
    try:
        return suggest_wiring(
            rune_url,
            user.id,
            [p.model_dump() for p in body.pairs],
            auth_bearer=_gateway_bearer(request, user.id),
        )
    except RuneDown as e:
        log.info("rune unreachable: %s", e)
        raise HTTPException(503, "recommender unreachable") from e


@router.post("/feedback")
def feedback(request: Request, body: FeedbackBody) -> dict:
    """Pass one recommendation-feedback event through with the authenticated
    user id; the client never supplies user_id and cannot spoof it."""
    user = require_auth(request)
    rune_url = _endpoint_url(require_telemetry=True)
    try:
        return send_feedback(
            rune_url,
            user.id,
            body.kind,
            source_type=body.source_type,
            candidate_type=body.candidate_type,
            task=body.task,
            rank_shown=body.rank_shown,
            meta=body.meta,
            auth_bearer=_gateway_bearer(request, user.id),
        )
    except RuneDown as e:
        log.info("rune feedback unreachable: %s", e)
        raise HTTPException(503, "recommender unreachable") from e


@router.post("/transition")
def transition(request: Request, body: TransitionBody) -> dict:
    """Pass a real canvas edge through as RUNE's strongest learning signal."""
    user = require_auth(request)
    rune_url = _endpoint_url(require_telemetry=True)
    try:
        return send_transition(
            rune_url,
            user.id,
            body.source_type,
            body.target_type,
            auth_bearer=_gateway_bearer(request, user.id),
        )
    except RuneDown as e:
        log.info("rune transition unreachable: %s", e)
        raise HTTPException(503, "recommender unreachable") from e


@router.post("/canvas/snapshot")
def canvas_snapshot(request: Request, body: CanvasSnapshotBody) -> dict:
    """Persist a full canvas under (user_id, canvas_id); gateway rewrites
    uid; RUNE upserts Postgres and archives to S3 when configured."""
    user = require_auth(request)
    rune_url = _endpoint_url(require_telemetry=True)
    try:
        return save_canvas_snapshot(
            rune_url,
            user.id,
            body.canvas_id,
            body.graph,
            title=body.title,
            auth_bearer=_gateway_bearer(request, user.id),
        )
    except RuneDown as e:
        log.info("rune canvas snapshot unreachable: %s", e)
        raise HTTPException(503, "recommender unreachable") from e


@router.post("/execution")
def execution(request: Request, body: ExecutionBody) -> dict:
    """Pass a workflow run outcome through — joins training against the
    same canvas_id used for snapshots. Client never supplies user_id."""
    user = require_auth(request)
    rune_url = _endpoint_url(require_telemetry=True)
    try:
        return send_execution(
            rune_url,
            user.id,
            canvas_id=body.canvas_id,
            status=body.status,
            runtime_s=body.runtime_s,
            error=body.error,
            meta=body.meta,
            auth_bearer=_gateway_bearer(request, user.id),
        )
    except RuneDown as e:
        log.info("rune execution unreachable: %s", e)
        raise HTTPException(503, "recommender unreachable") from e
