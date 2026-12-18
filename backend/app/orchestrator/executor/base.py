# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""ExecutorBackend protocol — the HPC seam. submit() never blocks on
completion; the supervisor polls. cancel() = graceful → SIGTERM →
SIGKILL after the grace window."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Protocol


@dataclass
class JobHandle:
    """Opaque per-backend handle — pid for local, job id for slurm."""
    ref: str
    node_id: str = ""
    scope_path: str = ""
    pid: int | None = None
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass
class JobStatus:
    running: bool
    exit_code: int | None = None
    signal: int | None = None
    stdout_path: str = ""
    stderr_path: str = ""


class ExecutorBackend(Protocol):
    async def submit(self, spec: dict[str, Any]) -> JobHandle:
        """spec: {argv, workdir, env, timeout_s} — returns immediately."""
        ...

    async def poll(self, handle: JobHandle) -> JobStatus:
        ...

    async def wait(self, handle: JobHandle,
                   timeout: float | None = None) -> JobStatus:
        """Block until exit (or timeout → cancel + killed status)."""
        ...

    async def cancel(self, handle: JobHandle) -> None:
        """SIGTERM → grace → SIGKILL; kill the process GROUP (bash nodes
        spawn children — killing only the pid orphans them)."""
        ...

    def release(self, handle: JobHandle) -> None:
        """Drop per-handle bookkeeping — called once the job's final
        status was read; without it backend registries grow forever."""
        ...

    async def stream_logs(self, handle: JobHandle) -> AsyncIterator[tuple[str, str]]:
        """(stream, chunk) — stdout/stderr interleaved arrival order."""
        ...
