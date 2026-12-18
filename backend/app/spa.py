# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""SPA serving — the built frontend mounted same-origin so relative
/api + /ws paths resolve against the worker itself.

Resolution order: SORCERY_FRONTEND_DIR > compiled-binary anchors
(<exe dir>/frontend, Nuitka/PyInstaller payload dirs) > <repo>/
frontend/dist. main.py mounts the catch-all only when
SORCERY_SERVE_SPA is set — serve() exports it before importing
app.main so BOTH the direct-instance path and uvicorn --reload's
import-string path get the mount (the reload re-import bypasses the
instance serve() configured).
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

ENV_FRONTEND = "SORCERY_FRONTEND_DIR"

# paths an unregistered catch-all must NOT swallow — they belong to the
# API surface and a typo'd route should 404, not return index.html
RESERVED_PREFIXES = ("api/", "ws", "health", "policy/", "docs", "redoc", "openapi")


def frontend_dir() -> Path | None:
    if env := os.environ.get(ENV_FRONTEND):
        return Path(env).expanduser()
    # Compiled-binary layouts vary: Nuitka --onefile puts sys.executable in
    # the temp payload dir and marks the real binary via env vars —
    # NUITKA_ORIGINAL_ARGV0 is the exe path; NUITKA_ONEFILE_DIRECTORY is
    # its directory; NUITKA_ONEFILE_PARENT is the bootstrap PID (or a path
    # in older versions — skip pure digits). PyInstaller onefile keeps
    # sys.executable on the real binary. Check every anchor that could
    # sit next to resources/backend/frontend.
    anchors: list[Path] = []
    if arg0 := os.environ.get("NUITKA_ORIGINAL_ARGV0"):
        anchors.append(Path(arg0).parent)
    if d := os.environ.get("NUITKA_ONEFILE_DIRECTORY"):
        p = Path(d)
        anchors.append(p)
        anchors.append(p.parent)
    if parent := os.environ.get("NUITKA_ONEFILE_PARENT"):
        if not parent.isdigit():
            p = Path(parent)
            anchors.append(p if p.is_dir() else p.parent)
    if sys.argv and sys.argv[0]:
        anchors.append(Path(sys.argv[0]).parent)
    anchors.append(Path(sys.executable).parent)
    for anchor in anchors:
        candidate = anchor.resolve() / "frontend"
        if candidate.is_dir():
            return candidate
    # dev fallback: backend/app/spa.py → <repo>/frontend/dist
    repo_dist = Path(__file__).resolve().parent.parent.parent / "frontend" / "dist"
    return repo_dist if repo_dist.is_dir() else None


def mount_spa(app, frontend: Path) -> None:
    from fastapi import HTTPException
    from fastapi.responses import FileResponse

    @app.get("/{full_path:path}", include_in_schema=False)
    def serve_spa(full_path: str) -> FileResponse:
        if full_path.startswith(RESERVED_PREFIXES):
            raise HTTPException(404)
        candidate = (frontend / full_path).resolve()
        if candidate.is_file() and candidate.is_relative_to(frontend.resolve()):
            return FileResponse(candidate)
        index = frontend / "index.html"
        if index.is_file():
            # index.html is the bundle's entry point — a stale cached copy
            # pins users to an old build after every deploy. no-cache
            # forces revalidation (etag still makes it a 304 when
            # unchanged); hashed /assets/* keep their long-lived cache.
            return FileResponse(index, headers={"Cache-Control": "no-cache"})
        raise HTTPException(404)
