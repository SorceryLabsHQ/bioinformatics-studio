# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Sorcery workflow orchestrator — the runtime plane.

Public surface (one import site):

    from app.orchestrator import (
        Orchestrator, OrchestratorFlags, RuntimeStore, EventLog,
        ArtifactStore, Compiler, ExecutionPlan,
        analyze_code, validate_node, parse_runbook,
    )

Pipeline: .runbook → parse_runbook → Compiler.compile → ExecutionPlan →
Orchestrator.cast → subprocess nodes → run_events/node_runs/artifacts.

Rules that make it production-grade:
  - runtime state lives in the per-user DB + artifact files, NEVER in
    the .runbook definition (Bug 1)
  - events are seq-monotonic and written BEFORE state transitions
  - one variable name = one socket; dedup is (direction, name)
  - blueprint internals log into the CALLER's run (origin_file)
  - the supervisor owns its asyncio loop on a daemon thread — callers
    are plain sync code
"""

from .flags import OrchestratorFlags
from .models import (
    PortDecl, NodeError, DisplayObject, CompileError, OrchestratorError,
    RUN_TERMINAL, NODE_TERMINAL,
)
from .analysis import analyze_code, AnalysisResult
from .validate import validate_node, validate_ports, ValidationResult
from .runbook import parse_runbook, RunbookDoc, RbNode, RbEdge
from .blueprint import BlueprintFlattener
from .plan import ExecutionPlan, PlanNode
from .compiler import Compiler
from . import mime
from .runtime import RuntimeStore, EventLog, ArtifactStore, LogBuffer
from .executor import LocalSubprocessBackend, ExecutorBackend, JobHandle
from .supervisor import Orchestrator

__all__ = [
    "OrchestratorFlags", "PortDecl", "NodeError", "DisplayObject",
    "CompileError", "OrchestratorError", "RUN_TERMINAL", "NODE_TERMINAL",
    "analyze_code", "AnalysisResult", "validate_node", "validate_ports",
    "ValidationResult", "parse_runbook", "RunbookDoc", "RbNode", "RbEdge",
    "BlueprintFlattener", "ExecutionPlan", "PlanNode", "Compiler", "mime",
    "RuntimeStore", "EventLog", "ArtifactStore", "LogBuffer",
    "LocalSubprocessBackend", "ExecutorBackend", "JobHandle", "Orchestrator",
]
