# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""LocalSubprocessBackend — asyncio.create_subprocess_exec + process-
group kill. A node IS a subprocess (the boundary keeps the event loop
free and contains crashes). stdout/stderr stream to log files AND a
line callback — the supervisor demuxes __SORCERY_EVENT__ markers vs
plain log lines.
"""

from __future__ import annotations

import asyncio
import itertools
import os
import signal
from pathlib import Path
from typing import Any, Awaitable, Callable

from .base import ExecutorBackend, JobHandle, JobStatus
from ...hub.spawn import chown_tree, demote_exec

LineSink = Callable[[JobHandle, str, str], None]   # (handle, stream, line)

# stream buffer ceiling — a node printing a >64KB line must not kill the
# pump (readline() raises LimitOverrunError at the default limit)
_STREAM_LIMIT = 4 << 20


class LocalSubprocessBackend(ExecutorBackend):
    def __init__(self, stop_grace_s: float = 5.0) -> None:
        self.stop_grace_s = stop_grace_s
        self._procs: dict[str, asyncio.subprocess.Process] = {}
        self._sinks: dict[str, LineSink] = {}
        self._pumps: dict[str, list[asyncio.Task]] = {}
        self._ref_ctr = itertools.count()

    async def submit(self, spec: dict[str, Any]) -> JobHandle:
        """spec: {argv, workdir, env, on_line, timeout_s}"""
        workdir = Path(spec["workdir"])
        workdir.mkdir(parents=True, exist_ok=True)
        # unique per submit — id(spec) can repeat after gc and would
        # silently alias two live jobs onto one registry entry
        handle = JobHandle(
            ref=f"local_{os.getpid()}_{next(self._ref_ctr):x}",
            node_id=spec.get("node_id", ""),
            scope_path=spec.get("scope_path", ""),
        )
        argv = list(spec["argv"])
        if runas := spec.get("runas"):
            # tier-1 (server) demotion - run the node as the run owner's
            # OS account. demote_exec RAISES when the host can't demote;
            # an undemoted node runs as the backend uid and reads every
            # user's data - never spawn undemoted on a shared box.
            # demote_exec itself no-ops on Windows (no uid demotion).
            argv = demote_exec(argv, runas, cwd=workdir)
            geteuid = getattr(os, "geteuid", None)
            if geteuid is not None and geteuid() == 0:
                import pwd
                pw = pwd.getpwnam(runas)
                chown_tree(workdir, pw.pw_uid, pw.pw_gid)
        proc = await asyncio.create_subprocess_exec(
            *argv,
            cwd=str(workdir),
            env=spec.get("env"),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            stdin=asyncio.subprocess.DEVNULL,
            start_new_session=True,          # own pgid → group kill works
            limit=_STREAM_LIMIT,
        )
        handle.pid = proc.pid
        handle.meta["stdout_path"] = str(workdir / "stdout.log")
        handle.meta["stderr_path"] = str(workdir / "stderr.log")
        self._procs[handle.ref] = proc
        sink: LineSink = spec.get("on_line") or (lambda h, s, l: None)
        self._sinks[handle.ref] = sink
        self._pumps[handle.ref] = [
            asyncio.create_task(self._pump(handle, proc.stdout, "stdout")),
            asyncio.create_task(self._pump(handle, proc.stderr, "stderr")),
        ]
        return handle

    async def _pump(self, handle: JobHandle, stream, name: str) -> None:
        sink = self._sinks.get(handle.ref)
        assert stream is not None
        # stderr also lands in its own file — the path JobHandle.meta
        # advertises is real so failure diagnostics can read the tail
        log_f = None
        if name == "stderr" and handle.meta.get("stderr_path"):
            try:
                log_f = open(handle.meta["stderr_path"], "a",
                           encoding="utf-8", errors="replace", buffering=1)
            except OSError:
                log_f = None
        try:
            while True:
                try:
                    line = await stream.readline()
                except asyncio.LimitOverrunError as e:
                    # a line larger than the stream limit — read what was
                    # accumulated and keep pumping instead of dying
                    line = await stream.read(e.consumed)
                if not line:
                    break
                text = line.decode("utf-8", "replace")
                if log_f is not None:
                    try:
                        log_f.write(text if text.endswith("\n") else text + "\n")
                    except OSError:
                        pass
                try:
                    sink(handle, name, text)
                except Exception:
                    pass          # a log sink bug never kills the pump
        finally:
            if log_f is not None:
                log_f.close()

    async def poll(self, handle: JobHandle) -> JobStatus:
        proc = self._procs.get(handle.ref)
        if proc is None:
            return JobStatus(running=False, exit_code=handle.meta.get("exit_code"))
        rc = proc.returncode
        if rc is None:
            return JobStatus(running=True, stdout_path=handle.meta.get("stdout_path", ""),
                             stderr_path=handle.meta.get("stderr_path", ""))
        sig = -rc if rc < 0 else None
        exit_code = rc if rc >= 0 else 128 + (-rc)
        handle.meta["exit_code"] = exit_code
        return JobStatus(
            running=False,
            exit_code=exit_code,
            signal=sig,
            stdout_path=handle.meta.get("stdout_path", ""),
            stderr_path=handle.meta.get("stderr_path", ""),
        )

    async def wait(self, handle: JobHandle, timeout: float | None = None) -> JobStatus:
        proc = self._procs.get(handle.ref)
        if proc is None:
            return JobStatus(running=False, exit_code=handle.meta.get("exit_code"))
        try:
            await asyncio.wait_for(proc.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            await self.cancel(handle)
            await proc.wait()
            handle.meta["timeout"] = True
        # let pumps drain the pipes — on the timeout path too: the last
        # lines before a kill are usually the ones that explain it
        for t in self._pumps.get(handle.ref, []):
            try:
                await asyncio.wait_for(t, timeout=2)
            except Exception:
                pass
        st = await self.poll(handle)
        if handle.meta.get("timeout") and st.signal is None:
            st.signal = 9
        return st

    async def cancel(self, handle: JobHandle) -> None:
        proc = self._procs.get(handle.ref)
        if proc is None or proc.returncode is not None:
            return
        try:
            os.killpg(proc.pid, signal.SIGTERM)   # children die with parent
        except (ProcessLookupError, PermissionError, OSError):
            try:
                proc.terminate()
            except ProcessLookupError:
                return
        try:
            await asyncio.wait_for(proc.wait(), timeout=self.stop_grace_s)
        except asyncio.TimeoutError:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
            await proc.wait()

    def release(self, handle: JobHandle) -> None:
        self._procs.pop(handle.ref, None)
        self._sinks.pop(handle.ref, None)
        self._pumps.pop(handle.ref, None)

    async def stream_logs(self, handle: JobHandle):
        """Detached contract — tail the on-disk logs (survives reconnect)."""
        for name in ("stdout.log", "stderr.log"):
            p = Path(handle.meta.get(f"{name.split('.')[0]}_path", ""))
            if p.exists():
                for line in p.read_text(errors="replace").splitlines():
                    yield name.split(".")[0], line
