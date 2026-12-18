# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Cron — persisted interval schedules that fire sub-agent turns.

Entries live in the store (`agent.cron`) so schedules survive restart —
runs outlive sessions, and schedules outlive the process. The runner
ticks `cron.tick(ctx)` once a second from its scheduler task; a due
entry spawns a sub-agent turn (own session, own transcript) through
the same path task_op uses — mode narrowing and the gate apply
verbatim, so a scheduled turn can't exceed the user's permissions.

agent_op action="cron" is the model's control surface:
    create {name, task, interval_seconds}
    list / delete {id} / set {id, enabled}

Interval-based (not cron syntax) — parsed durations are
reproducible and unambiguous; the schema documents seconds.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from typing import Any

from . import tasks as _tasks

KEY = "agent.cron"
MIN_INTERVAL = 5.0
MAX_ENTRIES = 50


def _entries(store: Any) -> list[dict[str, Any]]:
    v = store.get_setting(KEY, scope="user")
    return list(v) if isinstance(v, list) else []


def list_entries(store: Any) -> list[dict[str, Any]]:
    return _entries(store)


def create(store: Any, user_id: str, task_text: str, interval: float,
           name: str = "") -> dict[str, Any]:
    interval = max(float(interval), MIN_INTERVAL)
    row = {
        "id": f"cron-{uuid.uuid4().hex[:8]}",
        "name": (name or task_text)[:60],
        "task": task_text,
        "interval_seconds": interval,
        "enabled": True,
        "user_id": user_id,
        "created_at": time.time(),
        "last_fired_at": None,
        "fire_count": 0,
    }

    def apply(current: list | None) -> list:
        rows = list(current or [])
        rows.append(row)
        return rows[-MAX_ENTRIES:]

    store.update_setting_json(KEY, apply, scope="user")
    return row


def delete(store: Any, cron_id: str) -> bool:
    found = {"hit": False}

    def apply(current: list | None) -> list:
        rows = list(current or [])
        kept = [r for r in rows if r.get("id") != cron_id]
        found["hit"] = len(kept) != len(rows)
        return kept

    store.update_setting_json(KEY, apply, scope="user")
    return found["hit"]


def set_enabled(store: Any, cron_id: str, enabled: bool) -> bool:
    found = {"hit": False}

    def apply(current: list | None) -> list:
        rows = [dict(r) for r in (current or [])]
        for r in rows:
            if r.get("id") == cron_id:
                r["enabled"] = bool(enabled)
                found["hit"] = True
        return rows

    store.update_setting_json(KEY, apply, scope="user")
    return found["hit"]


def _mark_fired(store: Any, cron_id: str) -> None:
    def apply(current: list | None) -> list:
        rows = [dict(r) for r in (current or [])]
        for r in rows:
            if r.get("id") == cron_id:
                r["last_fired_at"] = time.time()
                r["fire_count"] = int(r.get("fire_count") or 0) + 1
        return rows
    store.update_setting_json(KEY, apply, scope="user")


def tick(ctx: Any, spawn_turn: Any) -> list[str]:
    """Fire every due entry once. ctx is the cached service ctx for the
    entry's user; spawn_turn(ctx, task_text, name) -> ids (task_ops'
    subagent path). Returns fired cron ids — side effects are a task
    row + a child session, exactly like a manual spawn."""
    fired = []
    now = time.time()
    for e in _entries(ctx.store):
        if not e.get("enabled"):
            continue
        due_at = float(e.get("last_fired_at") or e.get("created_at") or 0) \
            + float(e.get("interval_seconds") or 3600)
        if now < due_at:
            continue
        _mark_fired(ctx.store, e["id"])
        try:
            spawn_turn(ctx, str(e.get("task") or e.get("name") or ""),
                       f"cron:{e['id']}")
            fired.append(e["id"])
        except Exception:
            pass  # a bad entry must not kill the scheduler tick
    return fired


class CronScheduler:
    """Async tick loop owned by the AgentRunner — starts lazily on the
    first turn, ticks every interval, re-reading the store each time
    (a restarted backend re-arms automatically).

    `ctxs()` yields the runner's cached per-user ToolContexts — a user
    whose agent has never run has no service handles to run against,
    so their entries simply wait for their first turn (documented)."""

    def __init__(self, ctxs: Any, spawn_turn: Any,
                 interval: float = 1.0) -> None:
        self._ctxs = ctxs               # () -> Iterable[ToolContext]
        self._spawn_turn = spawn_turn
        self._interval = interval
        self._task: asyncio.Task | None = None

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._loop())

    def stop(self) -> None:
        if self._task is not None and not self._task.done():
            self._task.cancel()
        self._task = None

    async def _loop(self) -> None:
        while True:
            await asyncio.sleep(self._interval)
            for ctx in self._ctxs():
                try:
                    tick(ctx, self._spawn_turn)
                except Exception:
                    pass  # one bad user tick must not kill the scheduler
