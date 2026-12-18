# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Spatial viewer backend — h5ad → zarr prepare + zarr store serving.

Vitessce reads zarr stores over HTTP; it joins keys onto a base URL
(`<base>/obs/.zattrs`), which rules out the query-style `/download?path=`
route. So: `POST /api/spatial/prepare` converts a workspace .h5ad into a
hidden `.sorcery-cache/` sidecar (via the user's own env — the backend
has no anndata dep), and `GET /api/spatial/s/<token>/<cache_id>/<key…>`
serves the store files. The token rides in the path for the same reason
as /api/higlass: the loader's fetches can't carry an auth header.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import sys
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel

from ..deps import require_auth, verify_token
from ..hub.spawn import demote_exec
from ..files.service import FileService

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/spatial", tags=["spatial"])

# converter lives in node_runtime/ — running a script by path puts its
# dir on sys.path[0], and app/routes/ holds packages that shadow stdlib
# names numpy/pandas import (secrets, auth, audit…), breaking compiled
# imports inside the env's interpreter
CONVERTER = Path(__file__).resolve().parents[2] / "node_runtime" / "spatial_convert.py"
CONVERT_TIMEOUT = 20 * 60  # a big h5ad is minutes, not seconds
SIDECAR = ".sorcery-cache"


def _clean_env() -> dict[str, str]:
    """Spawn env pythons WITHOUT the backend's own python paths — a
    PYTHONPATH/PYTHONHOME pointing at the backend venv makes a conda
    interpreter import backend site-packages (numpy ABI mismatches that
    pass `import h5py` but die on `import numpy.random`)."""
    env = os.environ.copy()
    env.pop("PYTHONPATH", None)
    env.pop("PYTHONHOME", None)
    return env

# cache_id → resolved cache dir. In-memory like the higlass tileset
# registry — cheap to re-register, the cache itself is on disk.
_caches: dict[str, Path] = {}
# cache_id → lock — React StrictMode + multi-mount panes fire concurrent
# prepares; a second converter would race the first on the same cache
# dir (the rmtree-in-clear 500). Lock makes the second caller wait, then
# it hits meta_file and returns the finished cache instantly.
_locks: dict[str, asyncio.Lock] = {}


class PrepareBody(BaseModel):
    path: str                      # workspace-relative .h5ad
    convert: str = "full"          # "full" | "obs_only"
    env: str | None = None         # optional PackageService env id
    bin: str | None = None         # Visium HD level, e.g. "square_016um"


def _files(request: Request) -> FileService:
    user = require_auth(request)
    return request.app.state.user_ctx.files_for(user.id, user.home_dir)


def _verify(request: Request, token: str) -> None:
    """Path-segment session auth — the zarr loader can't send headers."""
    verified = verify_token(request, token)
    if not verified or not request.app.state.users.get(verified["user_id"]):
        raise HTTPException(401, "invalid or expired session")


# bump when the converter's output shape changes — a stale meta.json is
# missing newer keys (cluster_expr) and would gate the new panels off
_CACHE_VERSION = "v2"

def _cache_key(p: Path, convert: str, bin_level: str | None = None) -> str:
    st = p.stat()
    return hashlib.sha256(
        f"{p.resolve()}:{st.st_mtime_ns}:{st.st_size}:{convert}:"
        f"{bin_level or 'auto'}:{_CACHE_VERSION}".encode()).hexdigest()[:16]


def _cache_root(request: Request, src: Path) -> Path:
    """Workspace sidecar next to the data; data_dir fallback when the
    workspace isn't writable (read-only mount, shared data)."""
    side = src.parent / SIDECAR / "spatial"
    try:
        side.mkdir(parents=True, exist_ok=True)
        if side.is_dir():
            return side
    except OSError:
        pass
    root = Path(request.app.state.config.data_dir) / "spatial_cache"
    root.mkdir(parents=True, exist_ok=True)
    return root


async def _env_pythons(request: Request, env_id: str | None) -> list[str]:
    """Interpreters to try, in order: the requested env, the backend's
    own interpreter (devs may have anndata in the backend venv), then
    every env the package manager knows."""
    cands: list[str] = []
    pkgs = request.app.state.packages
    user = require_auth(request)
    try:
        if env_id:
            _, env = await pkgs.resolve(env_id, user)
            cands.append(str(Path(env.path) / "bin" / "python"))
        for e in await pkgs.envs(user):
            p = Path(e.get("path") or "") / "bin" / "python"
            if p.is_file():
                cands.append(str(p))
    except Exception:  # env discovery is best-effort
        logger.debug("env discovery failed", exc_info=True)
    cands.append(sys.executable)
    seen, out = set(), []
    for c in cands:
        if c not in seen:
            seen.add(c)
            out.append(c)
    return out


def _demoted(argv: list[str], user, cwd: str | None = None) -> list[str]:
    """Interpreter paths come from USER-controlled env registries —
    executing them as the backend uid is a privilege-escalation vector.
    Wrap through the same demote_exec as hub workers; a bound user
    that cannot be demoted fails closed (never runs privileged)."""
    os_username = getattr(user, "os_username", None)
    if not os_username:
        return argv
    return demote_exec(argv, os_username, cwd=cwd)


async def _find_python(request: Request, env_id: str | None,
                       needs_scanpy: bool = False) -> str:
    user = require_auth(request)
    for py in await _env_pythons(request, env_id):
        try:
            argv = _demoted(
                [py, "-c",
                 "import numpy.random, anndata, zarr, h5py"
                 + (", scanpy" if needs_scanpy else "")], user)
        except PermissionError as e:
            raise HTTPException(503, f"cannot demote conversion: {e}")
        try:
            proc = await asyncio.create_subprocess_exec(
                # numpy.random first — a compiled-ext ABI break in an
                # env only surfaces there (h5py→numpy→numpy.random);
                # plain `import numpy` can pass on a broken env
                *argv,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
                env=_clean_env())
            if await proc.wait() == 0:
                return py
        except OSError:
            continue
    raise HTTPException(
        503,
        "no Python env with anndata+zarr found — pass `env` (a "
        "PackageService env id) or install anndata in the env your "
        "nodes use")


async def _convert(py: str, src: Path, out: Path, mode: str,
                   bin_level: str | None = None, user=None) -> None:
    work = out.parent
    work.mkdir(parents=True, exist_ok=True)
    argv = [py, str(CONVERTER), str(src), str(out), mode]
    if bin_level:
        argv.append(bin_level)
    try:
        argv = _demoted(argv, user, cwd=str(work))
    except PermissionError as e:
        raise HTTPException(503, f"cannot demote conversion: {e}")
    proc = await asyncio.create_subprocess_exec(
        *argv,
        cwd=str(work) if not getattr(user, "os_username", None) else None,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=_clean_env())
    try:
        _, err = await asyncio.wait_for(proc.communicate(), CONVERT_TIMEOUT)
    except asyncio.TimeoutError:
        proc.kill()
        raise HTTPException(504, "spatial conversion timed out")
    if proc.returncode == 3:  # known-unsupported input — message is for the user
        raise HTTPException(
            422, err.decode(errors="replace").strip().removeprefix("UNSUPPORTED: "))
    if proc.returncode != 0:
        detail = err.decode(errors="replace").strip()[-800:]
        raise HTTPException(500, f"spatial conversion failed: {detail}")


@router.post("/prepare")
async def prepare(request: Request, body: PrepareBody,
                  folder_id: str) -> dict:
    """Convert a workspace .h5ad to a zarr store + metadata. Idempotent:
    same file → same cache_id → instant return."""
    files = _files(request)
    src = files.resolve(folder_id, body.path)
    if not src.is_file():
        raise HTTPException(404, f"not found: {body.path}")
    if src.suffix.lower() not in (".h5ad", ".h5"):
        raise HTTPException(415, "supports .h5ad and 10x .h5 only")
    mode = "obs_only" if body.convert == "obs_only" else "full"
    key = _cache_key(src, mode, body.bin)
    cache_dir = _cache_root(request, src) / key
    meta_file = cache_dir / "meta.json"

    if not meta_file.is_file():
        if mode == "obs_only":
            raise HTTPException(409, "obs_only conversion not run yet")
        lock = _locks.setdefault(key, asyncio.Lock())
        async with lock:
            # re-check inside the lock — the holder may have just finished
            if not meta_file.is_file():
                needs_scanpy = src.suffix.lower() == ".h5"
                py = await _find_python(request, body.env, needs_scanpy)
                await _convert(py, src, cache_dir, mode, body.bin,
                       user=require_auth(request))
    if not meta_file.is_file():
        raise HTTPException(500, "converter ran but meta.json is missing")

    _caches[key] = cache_dir
    meta = json.loads(meta_file.read_text())
    return {"cache_id": key, **meta}


def _under(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


@router.get("/s/{token}/{cache_id}/{zarr_key:path}")
def store_key(request: Request, token: str, cache_id: str,
              zarr_key: str) -> FileResponse:
    """One file inside a registered zarr store. Keys are always relative
    paths; '..' segments are rejected by _under()."""
    _verify(request, token)
    root = _caches.get(cache_id)
    if root is None:
        raise HTTPException(404, "cache not registered — run prepare")
    # zarr_key already carries "store.zarr/…" — the frontend points
    # Vitessce's loader at <cache_id>/store.zarr as the store root
    p = root / zarr_key
    if not _under(p, root) or not p.is_file():
        raise HTTPException(404, "not found")
    return FileResponse(p)
