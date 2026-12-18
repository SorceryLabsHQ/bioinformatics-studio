# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""tasks db — background tasks/sub-agent runs as a queryable store.

Mirrors task_op's data plane through db_query so the catalog covers
the task ledger too:

    db_query(db="tasks", op="list")            -> task rows
    db_query(db="tasks", op="get", task_id=..) -> one row + session id
    db_query(db="tasks", op="cancel", task_id=..)
"""

from __future__ import annotations

from typing import Any

from .. import tasks as tasks_mod
from . import CatalogError


def _list(ctx: Any, status: str = "", limit: int = 50) -> list[dict[str, Any]]:
    return tasks_mod.list_tasks(
        ctx.store, status=str(status) or None, limit=min(int(limit), 200))


def _get(ctx: Any, task_id: str = "") -> dict[str, Any]:
    for row in tasks_mod.list_tasks(ctx.store, limit=500):
        if row.get("id") == str(task_id):
            return row
    raise CatalogError("not_found", f"no task '{task_id}'")


def _cancel(ctx: Any, task_id: str = "") -> dict[str, Any]:
    if not tasks_mod.TASKS.cancel(ctx.store, str(task_id)):
        raise CatalogError(
            "not_found", f"no cancellable task '{task_id}'")
    return {"cancelled": task_id}


OPS = {"list": _list, "get": _get, "cancel": _cancel}
