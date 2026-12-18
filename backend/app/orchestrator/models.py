# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Shared model types for the orchestrator — the vocabulary every module
speaks. Deliberately dependency-free (no ORM, no pydantic): these dataclasses
are the wire/storage shape and serialize with asdict()."""

from __future__ import annotations

import json
from dataclasses import dataclass, field, asdict
from types import MappingProxyType
from typing import Any, Literal

# -- status vocabularies ------------------------------------------------------

RunStatus = Literal[
    "queued", "running", "paused", "completed",
    "failed", "cancelled", "interrupted",
]
RUN_TERMINAL = frozenset({"completed", "failed", "cancelled"})

NodeStatus = Literal[
    "queued", "running", "waiting", "completed", "failed",
    "cancelled", "skipped",
]
NODE_TERMINAL = frozenset({"completed", "failed", "cancelled", "skipped"})

# Gate auto-rule operators — validated at compile, evaluated in bp_exec
GATE_OPS = frozenset({"is", "is_not", "lt", "le", "gt", "ge",
                      "contains", "exists", "missing",
                      "non_empty", "finite", "in_range", "unique"})

ErrorStage = Literal[
    "validate", "env_provision", "dispatch",
    "inputs", "runtime", "killed", "timeout",
]

# run_events.kind — the replay vocabulary. 'log' carries bounded chunks;
# 'log_tick' carries counters only (collapsed node — see runtime/logs.py).
EventKind = Literal[
    "queued", "running", "waiting", "log", "log_tick", "output",
    "display", "completed", "failed", "cancelled", "artifact",
    "progress", "skipped", "run_status",
]

EVENT_KINDS = frozenset({
    "queued", "running", "waiting", "log", "log_tick", "output",
    "display", "completed", "failed", "cancelled", "artifact",
    "progress", "skipped", "run_status",
})


@dataclass(frozen=True)
class PortDecl:
    """One socket. `id` is stable (edges address node.port); `name` is the
    code-level variable. Dedup key is (direction, name) — same name may
    appear as both input and output ("override in, value out" is legal),
    never twice on one side (BUG_duplicate_handles)."""
    id: str
    name: str
    dtype: str = "any"
    description: str = ""
    required: bool = False
    default: Any = None
    multi: bool = False
    # dtype came from a name-sniff guess, not annotation/literal evidence
    # — a hint never outranks an authored declaration
    hinted: bool = False
    # socket job: 'data' carries pipeline values, 'param' is a scalar
    # knob, 'sink' is a write destination (out_file/png_path — edges
    # into it are compile errors). Empty = not yet classified
    role: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class NodeError:
    """Structured failure (ERRORS_AND_LOGGING §1). Two audiences: `headline`
    + `hint` for the badge/tooltip, the full object for the agent."""
    stage: ErrorStage
    headline: str
    node_id: str = ""
    scope_path: str = ""
    exit_code: int | None = None
    signal: str | None = None
    source: dict[str, int] | None = None   # {line, col} in USER code
    stderr_tail: str = ""
    hint: str = ""
    upstream: dict[str, str] | None = None  # {node_id, port}

    def to_dict(self) -> dict[str, Any]:
        return {k: v for k, v in asdict(self).items() if v is not None}

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "NodeError":
        known = {f for f in cls.__dataclass_fields__}  # type: ignore[attr-defined]
        return cls(**{k: v for k, v in d.items() if k in known})  # type: ignore[arg-type]


@dataclass
class DisplayObject:
    """Jupyter-style MIME bundle emitted by a node (NODE_OUTPUTS.md).
    The UI picks the richest representation it supports."""
    mime: dict[str, str] = field(default_factory=dict)
    metadata: dict[str, Any] = field(default_factory=dict)
    node_id: str = ""
    scope_path: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class OrchestratorError(Exception):
    """Service-level failure → HTTP-mappable at the route boundary."""
    def __init__(self, detail: str, status_code: int = 400) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code


@dataclass
class CompileError:
    """One structured compile problem — canvas renders these as
    annotations; the compiler collects ALL of them, never raises."""
    code: str            # cycle|type_mismatch|missing_required|bad_ref|...
    message: str
    node_id: str = ""
    socket: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def dumps(obj: Any) -> str:
    """Canonical JSON for hashing/payloads — sorted keys, no whitespace.
    MappingProxyType (PlanNode's frozen dicts) unwraps to dict so keys
    still sort — repr() would leak insertion order into the hash."""
    def default(o: Any) -> Any:
        if isinstance(o, MappingProxyType):
            return dict(o)
        return str(o)
    return json.dumps(obj, sort_keys=True, separators=(",", ":"),
                      default=default)
