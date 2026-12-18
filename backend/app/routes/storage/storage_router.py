# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Storage routes — where the data lives, and moving it.

GET  /api/storage          -> data dir, config path, db files + sizes
PUT  /api/storage/data-dir -> repoint the store, persists to config.json

Data-dir moves are live: the Store is swapped on app.state and old
thread-local connections die with the old instance. If SORCERY_DATA_DIR
is set it wins and the UI reports the path as env-pinned (read-only).
"""

import sqlite3
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from ...core.config import Config
from ...core.store import Store
from ...deps import CurrentUser, require_admin, require_auth

router = APIRouter(prefix="/api/storage", tags=["storage"])


def _databases(request: Request, user: CurrentUser,
               data_dir: Path) -> list[dict[str, Any]]:
    """The databases the app is actively using — deployment store,
    hub store (auth/users/secrets/audit), and each per-user store
    materialized this run. Deliberately NOT a filesystem scan: a
    db.sqlite under users/<uid>/ that's never been opened this boot
    isn't live, and a .sqlite inside a workspace is the user's data,
    not an app database."""
    names: dict[str, str] = {}
    try:
        for row in request.app.state.hub.read(
                "SELECT id, app_username FROM os_users"):
            names[str(row["id"])] = str(row["app_username"])
    except Exception:
        pass  # labels degrade to a uid prefix

    live: list[tuple[str, Path]] = [
        ("app", request.app.state.store.db_path),
        ("app", request.app.state.hub.db_path),
    ]
    # only the CALLER's store — other users' db paths and usernames
    # never leak across accounts
    user_ctx = getattr(request.app.state, "user_ctx", None)
    if user_ctx is not None:
        ustore = user_ctx.live_stores().get(user.id)
        if ustore is not None:
            live.append((
                f"user:{names.get(user.id, user.id[:8])}",
                ustore.db_path))

    dbs: list[dict[str, Any]] = []
    for scope, db_path in live:
        rel = str(db_path.relative_to(data_dir)) \
            if db_path.is_relative_to(data_dir) else db_path.name
        for p in (db_path, db_path.with_name(db_path.name + "-shm"),
                  db_path.with_name(db_path.name + "-wal")):
            if not p.is_file():
                continue  # -wal/-shm exist only once the store has written
            dbs.append({
                "name": p.name,
                "path": str(p),
                "rel": rel + p.name.removeprefix(db_path.name),
                "scope": scope,
                "size_bytes": p.stat().st_size,
            })
    return dbs


def _info(request: Request, user: CurrentUser) -> dict[str, Any]:
    config: Config = request.app.state.config
    store: Store = request.app.state.store
    data_dir = store.data_dir
    request_user = user
    return {
        "data_dir": str(data_dir),
        "config_path": str(config.path),
        "env_pinned": config.data_dir_from_env,
        "databases": _databases(request, request_user, data_dir),
    }


@router.get("")
def storage_info(
    request: Request, user: CurrentUser = Depends(require_auth)
) -> dict[str, Any]:
    return _info(request, user)


class DataDirBody(BaseModel):
    path: str


@router.put("/data-dir")
def set_data_dir(
    request: Request, body: DataDirBody, admin: CurrentUser = Depends(require_admin)
) -> dict[str, Any]:
    config: Config = request.app.state.config
    if config.data_dir_from_env:
        raise HTTPException(409, "data dir is pinned by SORCERY_DATA_DIR")

    target = Path(body.path).expanduser()
    try:
        target.mkdir(parents=True, exist_ok=True)
        probe = target / ".sorcery-probe"
        probe.touch()
        probe.unlink()
    except OSError as e:
        raise HTTPException(400, f"path not writable: {e}") from e

    moved = False
    if not (target / "db.sqlite").exists():
        # Relocate: SQLite's backup API copies committed state live —
        # safe even while the old store holds open WAL connections.
        old: Store = request.app.state.store
        if old.db_path.exists():
            src = sqlite3.connect(old.db_path)
            dst = sqlite3.connect(target / "db.sqlite")
            try:
                src.backup(dst)
            finally:
                src.close()
                dst.close()
            moved = True

    config.set("data_dir", str(target))
    request.app.state.store = Store(target)
    return {**_info(request, admin), "relocated": moved}
