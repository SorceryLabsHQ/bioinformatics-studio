# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""PkgJobService — runs package mutations as tracked, streamed jobs.

Each job = one subprocess. stdout/stderr stream into a bounded ring
buffer AND a per-user log file AND the event bus (`pkg.job` events,
owner-tagged) — so the UI gets live logs, a reconnecting client can
re-read the log file, and a slow subscriber can't grow memory.

Cancellation SIGTERMs the process group. Env scrub mirrors the read path.
"""

from __future__ import annotations

import asyncio
import logging
import os
import signal
import subprocess
import sys
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Any

from ..core.bus import EventBus

log = logging.getLogger(__name__)

LOG_RING = 2000          # lines kept in memory per job
JOB_TTL_S = 3600         # finished jobs pruned after an hour
_IS_WIN = sys.platform == "win32"


class PkgJob:
    __slots__ = ("id", "owner", "env_id", "action", "packages", "argv",
                 "status", "created_at", "started_at", "ended_at",
                 "returncode", "log", "log_path", "proc", "_sync_proc", "_fh")

    def __init__(self, owner: str, env_id: str, action: str,
                 packages: list[str], argv: list[str], log_path: Path) -> None:
        self.id = f"pkg_{uuid.uuid4().hex[:10]}"
        self.owner = owner
        self.env_id = env_id
        self.action = action
        self.packages = packages
        self.argv = argv
        self.status = "queued"
        self.created_at = time.time()
        self.started_at: float | None = None
        self.ended_at: float | None = None
        self.returncode: int | None = None
        self.log: deque[str] = deque(maxlen=LOG_RING)
        self.log_path = log_path
        self.proc: asyncio.subprocess.Process | None = None
        # threaded Popen fallback when the running loop can't spawn
        # (Windows SelectorEventLoop under uvicorn --reload)
        self._sync_proc: subprocess.Popen[bytes] | None = None
        self._fh = None

    def as_dict(self, include_log: bool = False) -> dict[str, Any]:
        d = {
            "id": self.id, "env_id": self.env_id, "action": self.action,
            "packages": self.packages, "argv": self.argv,
            "status": self.status, "created_at": self.created_at,
            "started_at": self.started_at, "ended_at": self.ended_at,
            "returncode": self.returncode,
            "duration": ((self.ended_at or time.time()) - self.started_at
                         if self.started_at else None),
        }
        if include_log:
            d["log"] = list(self.log)
        return d


# Whitelist for pack-job environments — install.sh/pip hooks are
# pack-author-controlled code running on the host. The backend env
# carries deployment secrets (gateway/ingest/provider keys); a
# deny-list always misses the next one, so ONLY session shaping and
# network-plumbing vars pass through. Residual risk (no sandbox, no
# network restriction) is inherent to running pack code at all and is
# documented in the hub trust model.
_JOB_ENV_KEYS = (
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL",
    "LC_CTYPE", "TZ", "TMPDIR", "TERM", "SSL_CERT_FILE", "SSL_CERT_DIR",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "no_proxy",
    # Windows process lookup / conda home resolution — still non-secret
    "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT",
    "USERNAME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA",
    "LOCALAPPDATA", "TEMP", "TMP",
)


def _job_env() -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k in _JOB_ENV_KEYS}
    if os.name == "nt":
        env.setdefault(
            "PATH",
            os.environ.get("PATH")
            or r"C:\Windows\System32;C:\Windows;C:\Windows\System32\WindowsPowerShell\v1.0",
        )
        # conda (and pathlib.expanduser) need a home; USERPROFILE is the
        # Windows source of truth when HOME was never set for the worker
        if not env.get("HOME") and env.get("USERPROFILE"):
            env["HOME"] = env["USERPROFILE"]
    else:
        env.setdefault("PATH", "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")
    env.setdefault("LANG", "C.UTF-8")
    return env



class PkgJobService:
    def __init__(self, bus: EventBus, data_dir: Path, audit=None) -> None:
        self._bus = bus
        self._data_dir = data_dir
        self._audit = audit
        self._jobs: dict[str, PkgJob] = {}
        self._tasks: dict[str, asyncio.Task] = {}
        self._lock = asyncio.Lock()

    def list_for(self, owner: str) -> list[dict[str, Any]]:
        return [j.as_dict() for j in self._jobs.values() if j.owner == owner]

    def get(self, job_id: str, owner: str) -> PkgJob | None:
        j = self._jobs.get(job_id)
        return j if j and j.owner == owner else None

    async def submit(self, owner: str, env_id: str, action: str,
                     packages: list[str], argv: list[str]) -> PkgJob:
        log_dir = self._data_dir / "users" / owner / "pkglogs"
        log_dir.mkdir(parents=True, exist_ok=True)
        job = PkgJob(owner, env_id, action, packages, argv,
                     log_dir / f"pkg_{int(time.time())}_{uuid.uuid4().hex[:6]}.log")
        async with self._lock:
            self._jobs[job.id] = job
            self._prune()
        self._tasks[job.id] = asyncio.create_task(self._run(job))
        self._emit(job, {"type": "pkg.job", "job": job.as_dict()})
        return job

    async def wait(self, job: PkgJob) -> PkgJob:
        """Await the job's task — used by flows (pack environment
        provisioning) that chain jobs inside one request."""
        t = self._tasks.get(job.id)
        if t is not None:
            await t
        return job

    async def cancel(self, job: PkgJob) -> bool:
        sync = job._sync_proc
        if sync is not None and sync.poll() is None:
            try:
                if _IS_WIN:
                    # CREATE_NEW_PROCESS_GROUP → CTRL_BREAK reaches the tree
                    sync.send_signal(signal.CTRL_BREAK_EVENT)
                else:
                    os.killpg(os.getpgid(sync.pid), signal.SIGTERM)
            except (ProcessLookupError, PermissionError, OSError):
                try:
                    sync.terminate()
                except ProcessLookupError:
                    pass
            return True
        if job.proc is None or job.proc.returncode is not None:
            return False
        try:
            os.killpg(os.getpgid(job.proc.pid), signal.SIGTERM)
        except (ProcessLookupError, PermissionError, AttributeError, OSError):
            try:
                job.proc.terminate()
            except ProcessLookupError:
                pass
        return True

    def _prune(self) -> None:
        now = time.time()
        for jid in [jid for jid, j in self._jobs.items()
                    if j.ended_at and now - j.ended_at > JOB_TTL_S]:
            self._jobs.pop(jid, None)

    def _emit(self, job: PkgJob, ev: dict) -> None:
        self._bus.publish("pkg.job", ev, owner=job.owner)

    def _line(self, job: PkgJob, stream: str, text: str) -> None:
        ts = time.strftime("%H:%M:%S")
        line = f"{ts} {text}"
        job.log.append(line)
        try:
            if job._fh:
                job._fh.write(line + "\n")
                job._fh.flush()
        except OSError:
            pass
        self._emit(job, {"type": "pkg.job", "job_id": job.id,
                         "stream": stream, "line": line})

    async def _drain_asyncio_proc(self, job: PkgJob, env: dict[str, str]) -> None:
        # Unix: new session so cancel can killpg. Windows Proactor accepts
        # start_new_session too; SelectorEventLoop raises NotImplementedError
        # before we get here (caught by caller → threaded fallback).
        kwargs: dict[str, Any] = dict(
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            env=env,
        )
        if not _IS_WIN:
            kwargs["start_new_session"] = True
        proc = await asyncio.create_subprocess_exec(*job.argv, **kwargs)
        job.proc = proc
        assert proc.stdout is not None
        while True:
            raw = await proc.stdout.readline()
            if not raw:
                break
            for chunk in raw.decode(errors="replace").splitlines():
                self._line(job, "out", chunk)
        job.returncode = await proc.wait()
        job.status = "done" if job.returncode == 0 else "failed"

    async def _drain_threaded_proc(self, job: PkgJob, env: dict[str, str]) -> None:
        """Popen in a worker thread — used when asyncio subprocess is
        unavailable (Windows + uvicorn --reload → SelectorEventLoop)."""
        loop = asyncio.get_running_loop()
        q: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()

        def pump() -> None:
            try:
                kw: dict[str, Any] = dict(
                    args=job.argv,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    env=env,
                )
                if _IS_WIN:
                    kw["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
                else:
                    kw["start_new_session"] = True
                proc = subprocess.Popen(**kw)
                job._sync_proc = proc
                assert proc.stdout is not None
                for raw in iter(proc.stdout.readline, b""):
                    loop.call_soon_threadsafe(q.put_nowait, ("out", raw))
                rc = proc.wait()
                loop.call_soon_threadsafe(q.put_nowait, ("end", rc))
            except Exception as exc:  # noqa: BLE001 — marshalled to async side
                loop.call_soon_threadsafe(q.put_nowait, ("err", exc))

        thread = threading.Thread(target=pump, name=f"pkg-{job.id}", daemon=True)
        thread.start()
        while True:
            kind, payload = await q.get()
            if kind == "out":
                for chunk in payload.decode(errors="replace").splitlines():
                    self._line(job, "out", chunk)
            elif kind == "end":
                job.returncode = int(payload)
                job.status = "done" if job.returncode == 0 else "failed"
                break
            elif kind == "err":
                raise payload
        thread.join(timeout=5)

    async def _run(self, job: PkgJob) -> None:
        env = _job_env()
        job.status = "running"
        job.started_at = time.time()
        job.log_path.parent.mkdir(parents=True, exist_ok=True)
        job._fh = open(job.log_path, "a", encoding="utf-8")
        self._line(job, "sys", f"$ {' '.join(job.argv)}")
        if self._audit:
            self._audit.emit(actor_user_id=job.owner, category="packages",
                             action=job.action, resource=job.env_id,
                             detail={"packages": job.packages, "job": job.id},
                             result="ok")
        try:
            try:
                await self._drain_asyncio_proc(job, env)
            except NotImplementedError:
                # uvicorn --reload on Windows picks SelectorEventLoop, which
                # cannot create subprocesses. Fall back to threaded Popen.
                self._line(job, "sys",
                           "asyncio subprocess unavailable — using thread")
                await self._drain_threaded_proc(job, env)
        except asyncio.CancelledError:
            job.status = "cancelled"
            raise
        except Exception as e:
            job.returncode = -1
            job.status = "failed"
            detail = f"{type(e).__name__}: {e}" if str(e) else type(e).__name__
            self._line(job, "sys", f"spawn failed: {detail}")
            log.exception("pkg job %s failed to spawn", job.id)
        finally:
            job.ended_at = time.time()
            self._line(job, "sys",
                       f"exited rc={job.returncode} status={job.status}")
            try:
                if job._fh:
                    job._fh.close()
                    job._fh = None
            except OSError:
                pass
            if self._audit:
                # CHECK constraint: result ∈ ok|denied|error — map job
                # terminal states, never pass 'done'/'failed' raw
                self._audit.emit(
                    actor_user_id=job.owner, category="packages",
                    action=job.action, resource=job.env_id,
                    detail={"packages": job.packages, "job": job.id,
                            "rc": job.returncode, "status": job.status},
                    result=("ok" if job.status == "done"
                            else "denied" if job.status == "cancelled"
                            else "error"))
            self._emit(job, {"type": "pkg.job", "job": job.as_dict()})
