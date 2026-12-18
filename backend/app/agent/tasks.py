# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Background task registry — coroutine handles + durable status rows.

Two job kinds:
  task     — a coroutine run in the background (long operations the
             turn shouldn't block on)
  subagent — a child agent session: spawn creates a new agent session
             with its own transcript and runs the AgentRunner against
             it; the parent's mode narrows the child's (a spawned
             agent never exceeds its parent's permissions)

The durable projection lives in the store under `agent.tasks` so
`list`/`status` survive restarts; asyncio handles stay in-process, so
a restarted task reports its last persisted state.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from dataclasses import asdict, dataclass, field
from typing import Any, Awaitable, Callable

KEY = "agent.tasks"
_CAP = 200


@dataclass
class TaskInfo:
    id: str
    kind: str                       # task | subagent
    name: str
    status: str = "queued"          # queued|running|completed|failed|cancelled|interrupted
    created_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    output: str = ""                # tail of result/error
    session_id: str | None = None   # subagent: its session
    parent_session: str | None = None


class TaskManager:
    """Live-handle side of the ledger — spawn/cancel against asyncio
    tasks; every status transition also lands in the store."""

    def __init__(self) -> None:
        self._handles: dict[str, asyncio.Task] = {}
        self._loop: asyncio.AbstractEventLoop | None = None

    def bind(self) -> None:
        """Capture the agent's running loop — tool dispatch runs in
        worker threads with no loop of their own, so spawn/cancel hops
        back here via call_soon_threadsafe."""
        try:
            self._loop = asyncio.get_running_loop()
        except RuntimeError:
            pass

    def spawn(self, store: Any, name: str,
              coro: Awaitable[Any], *, kind: str = "task",
              session_id: str | None = None,
              parent_session: str | None = None) -> TaskInfo:
        info = TaskInfo(
            id=f"task-{uuid.uuid4().hex[:10]}", kind=kind, name=name,
            session_id=session_id, parent_session=parent_session)
        _store_row(store, info)
        try:
            self._handles[info.id] = self._start(
                _drive(store, info, coro))
        except BaseException:
            # _start closed the _drive wrapper — the caller's coroutine
            # inside it needs closing too or the GC warns never-awaited
            _close_aw(coro)
            raise
        return info

    def _start(self, aw: Awaitable[Any]) -> asyncio.Task:
        """Create the asyncio.Task on the agent loop. On the loop this
        is a plain create_task; from a dispatch thread we hop through
        call_soon_threadsafe. On failure the coroutine is closed so it
        can't die un-awaited."""
        try:
            return asyncio.create_task(aw)
        except RuntimeError:
            pass
        loop = self._loop
        if loop is None or not loop.is_running():
            _close_aw(aw)
            raise RuntimeError(
                "no agent loop to spawn the task on — TASKS.bind() "
                "runs when a turn is enqueued")
        import concurrent.futures
        box: concurrent.futures.Future = concurrent.futures.Future()

        def create() -> None:
            try:
                box.set_result(asyncio.create_task(aw))
            except BaseException as e:  # noqa: BLE001 — must not strand
                try:
                    _close_aw(aw)
                finally:
                    box.set_exception(e)

        loop.call_soon_threadsafe(create)
        return box.result(timeout=5)

    def cancel(self, store: Any, task_id: str) -> bool:
        info = _lookup(store, task_id)
        if info is None:
            return False
        # a finished task is history — marking it cancelled rewrites
        # what actually happened
        if info.status not in ("queued", "running"):
            return False
        h = self._handles.get(task_id)
        if h is not None and not h.done():
            # Task.cancel() isn't thread-safe — hop to its loop; the
            # fallback only fires when we're already on it
            try:
                h.get_loop().call_soon_threadsafe(h.cancel)
            except (RuntimeError, AttributeError):
                h.cancel()
        info.status = "cancelled"
        info.finished_at = time.time()
        _store_row(store, info)
        return True

    def running(self) -> list[str]:
        return [tid for tid, h in self._handles.items() if not h.done()]


TASKS = TaskManager()


def _close_aw(aw: Awaitable[Any]) -> None:
    """A coroutine that never got scheduled would warn 'never awaited'
    — close it so the GC path stays quiet."""
    close = getattr(aw, "close", None)
    if close is not None:
        close()


async def _drive(store: Any, info: TaskInfo, coro: Awaitable[Any]) -> None:
    info.status = "running"
    _store_row(store, info)
    try:
        result = await coro
        info.status = "completed"
        info.output = str(result)[-4000:] if result is not None else ""
    except asyncio.CancelledError:
        info.status = "cancelled"
        raise
    except Exception as e:
        info.status = "failed"
        info.output = f"{type(e).__name__}: {e}"[-4000:]
    finally:
        info.finished_at = time.time()
        _store_row(store, info)


def _rows(store: Any) -> list[dict[str, Any]]:
    v = store.get_setting(KEY)
    return list(v) if isinstance(v, list) else []


def _store_row(store: Any, info: TaskInfo) -> None:
    row = {k: v for k, v in asdict(info).items() if v is not None}

    def apply(current: list | None) -> list:
        rows = [r for r in (current or []) if r["id"] != info.id]
        rows.append(row)
        return rows[-_CAP:]

    # under the store lock — spawn/cancel/status writes can't lose
    # each other to a read-modify-write race
    store.update_setting_json(KEY, apply)


def _lookup(store: Any, task_id: str) -> TaskInfo | None:
    for r in _rows(store):
        if r["id"] == task_id:
            return TaskInfo(**r)
    return None


def list_tasks(store: Any, *, status: str | None = None,
               limit: int = 50) -> list[dict[str, Any]]:
    rows = _rows(store)
    if status:
        rows = [r for r in rows if r.get("status") == status]
    return rows[-limit:]


def sweep_orphans(store: Any) -> int:
    """Boot sweep — asyncio handles die with the process, so a row
    still 'queued'/'running' at startup describes work that can never
    settle. Mark it 'interrupted' instead of leaving a zombie 'running'
    (same rule routines.mark_orphans_interrupted applies to run rows)."""
    def go(current: list | None) -> list:
        for r in current or []:
            if r.get("status") in ("queued", "running"):
                r["status"] = "interrupted"
                r["finished_at"] = time.time()
                r["output"] = (r.get("output") or
                               "process exited before the task settled")
        return current or []
    rows = _rows(store)
    store.update_setting_json(KEY, go)
    return sum(1 for r in rows if r.get("status") in ("queued", "running"))
