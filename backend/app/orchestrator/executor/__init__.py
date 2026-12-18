# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Executor backends — where a node runs (MODULES.md §executor).
Detached by contract: submit returns a handle; poll/stream_logs observe
it. LocalSubprocessBackend = 'detached job that starts immediately';
slurm/k8s slot in behind the same interface later."""

from .base import ExecutorBackend, JobHandle, JobStatus
from .local import LocalSubprocessBackend

__all__ = ["ExecutorBackend", "JobHandle", "JobStatus", "LocalSubprocessBackend"]
