# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""File routes — thin HTTP layer over files.FileService.

All endpoints are workspace-confined: paths are relative to a
registered workspace folder root; escapes are rejected before any
syscall. Sync defs run on the threadpool — file IO never blocks the
uvicorn loop.
"""

import base64
import os
import tempfile
import threading
import zipfile
from pathlib import Path
from typing import Any, Literal
from ...deps import require_auth, verify_token

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel

from ...files.errors import IsDirectoryError
from ...files.git import status_map
from ...files.service import FileService
from ...files.types import FileType

router = APIRouter(prefix="/api/files/{folder_id}", tags=["files"])


def _files(request: Request) -> FileService:
    user = require_auth(request)
    return request.app.state.user_ctx.files_for(user.id, user.home_dir)


def _files_query_auth(request: Request, token: str | None) -> FileService:
    """Auth for downloads — a plain <a href> can't carry an Authorization
    header, so the session token travels as ?token= (the /ws endpoints
    already accept the same credential the same way)."""
    if not token:
        raise HTTPException(401, "authentication required")
    verified = verify_token(request, token)
    user = verified and request.app.state.users.get(verified["user_id"])
    if not user:
        raise HTTPException(401, "invalid or expired session")
    return request.app.state.user_ctx.files_for(user["id"], user.get("home_dir"))


MAX_WRITE_BYTES = 32 * 1024 * 1024  # same cap as reads — anything bigger needs streaming, not a JSON envelope


class WriteBody(BaseModel):
    content: str
    encoding: Literal["utf-8", "base64"] = "utf-8"
    etag: str | None = None


class PathBody(BaseModel):
    path: str


class CopyMoveBody(BaseModel):
    src: str
    dst: str
    overwrite: bool = False


@router.get("/list")
def list_dir(request: Request, folder_id: str, path: str = "") -> list[dict[str, Any]]:
    files = _files(request)
    return [s.as_dict() for s in files.list(files.resolve(folder_id, path))]


@router.get("/tree")
def tree(request: Request, folder_id: str, path: str = "", depth: int = 2) -> dict[str, Any]:
    files = _files(request)
    return files.tree(files.resolve(folder_id, path), depth)


@router.get("/git-status")
def git_status(request: Request, folder_id: str) -> dict[str, Any]:
    """Explorer decorations — `repo:false` when the root isn't in a work
    tree; `files` maps workspace-rel paths to a status otherwise."""
    files = _files(request)
    statuses = status_map(files.resolve(folder_id, ""))
    return {"repo": statuses is not None, "files": statuses or {}}


@router.get("/search")
def search(request: Request, folder_id: str, q: str, limit: int = 50) -> list[dict[str, Any]]:
    files = _files(request)
    return files.search(folder_id, q, limit=min(limit, 200))


@router.get("/stat")
def stat(request: Request, folder_id: str, path: str) -> dict[str, Any]:
    files = _files(request)
    return files.stat(files.resolve(folder_id, path)).as_dict()


@router.get("/file")
def read_file(request: Request, folder_id: str, path: str,
              offset: int = 0, limit: int | None = None) -> dict[str, Any]:
    files = _files(request)
    return files.read(files.resolve(folder_id, path),
                      offset=offset, limit=limit)


@router.get("/raw")
def raw_file(request: Request, folder_id: str, path: str) -> FileResponse:
    """Bytes over the wire, no JSON envelope — viewer components
    (NGL/HiGlass) fetch structure/track files by URL. Same workspace
    confinement as every other endpoint: resolve() rejects escapes."""
    files = _files(request)
    p = files.resolve(folder_id, path)
    # FileResponse on a missing file surfaces as an unhandled 500 —
    # stat first so callers get a clean 404 / 400
    st = files.stat(p)
    if st.type is FileType.DIRECTORY:
        raise IsDirectoryError(p)
    return FileResponse(p)


@router.put("/file")
def write_file(request: Request, folder_id: str, path: str, body: WriteBody) -> dict[str, Any]:
    files = _files(request)
    # pre-decode bound: base64 holds ≤ 3 bytes per 4 chars, so a too-long
    # payload is refused before it ever inflates in memory
    if len(body.content) > (MAX_WRITE_BYTES + 3) * 4 // 3:
        raise HTTPException(413, f"file too large (max {MAX_WRITE_BYTES} bytes)")
    data = (
        base64.b64decode(body.content)
        if body.encoding == "base64"
        else body.content.encode("utf-8")
    )
    if len(data) > MAX_WRITE_BYTES:
        raise HTTPException(413, f"file too large (max {MAX_WRITE_BYTES} bytes)")
    return files.write(files.resolve(folder_id, path), data, etag=body.etag).as_dict()


@router.post("/mkdir", status_code=201)
def mkdir(request: Request, folder_id: str, body: PathBody) -> dict[str, Any]:
    files = _files(request)
    return files.mkdir(files.resolve(folder_id, body.path)).as_dict()


@router.delete("/file")
def delete(request: Request, folder_id: str, path: str, recursive: bool = False) -> dict[str, Any]:
    files = _files(request)
    files.delete(files.resolve(folder_id, path), recursive=recursive)
    return {"deleted": path}


@router.post("/move")
def move(request: Request, folder_id: str, body: CopyMoveBody) -> dict[str, Any]:
    files = _files(request)
    src = files.resolve(folder_id, body.src)
    dst = files.resolve(folder_id, body.dst)
    return files.move(src, dst, overwrite=body.overwrite).as_dict()


@router.post("/copy")
def copy(request: Request, folder_id: str, body: CopyMoveBody) -> dict[str, Any]:
    files = _files(request)
    src = files.resolve(folder_id, body.src)
    dst = files.resolve(folder_id, body.dst)
    return files.copy(src, dst, overwrite=body.overwrite).as_dict()


@router.put("/upload")
async def upload_file(request: Request, folder_id: str, path: str) -> dict[str, Any]:
    """Streaming upload — the body lands on disk chunk-by-chunk, never
    through memory, so there is no size cap (genomic data hits 10GB+).
    Writes go to a .part temp sibling then os.replace(): a reader or the
    watcher only ever sees the file once it is complete."""
    files = _files(request)
    target = files.resolve(folder_id, path)
    if target.is_dir():
        raise HTTPException(409, "upload target is a directory")
    # dropped folders arrive as nested rel paths — mkdirs their parents.
    # A path component that exists as a FILE is a real conflict (e.g. a
    # higlass.runbook file where the drop wants higlass.runbook/), not a
    # 500 — surface it so the transfer UI can show why it failed.
    missing_parents = [p for p in target.parents if not p.exists()]
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
    except (NotADirectoryError, FileExistsError):
        raise HTTPException(
            409, f"a file already exists where a folder is needed: {path}"
        )
    for p in missing_parents:
        files._chown(p)
    fd, tmp = tempfile.mkstemp(dir=target.parent, prefix=".upload-", suffix=".part")
    try:
        with os.fdopen(fd, "wb") as out:
            async for chunk in request.stream():
                out.write(chunk)
        os.chmod(tmp, 0o644)  # mkstemp is 0600 — match normal file writes
        os.replace(tmp, target)
        files._chown(target)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    return files.stat(target).as_dict()


def _zip_stream(root: Path):
    """Yield a zip of `root`'s parent-relative tree through an os.pipe —
    zipfile streams members into the pipe in a thread while the response
    drains the read end, so a 10GB folder never materializes in memory
    or in a temp file. Client abort → generator GC → writer gets EPIPE
    and the daemon thread exits."""
    read_fd, write_fd = os.pipe()

    def fill() -> None:
        with os.fdopen(write_fd, "wb") as out:
            try:
                with zipfile.ZipFile(
                    out, "w", zipfile.ZIP_DEFLATED, compresslevel=1, allowZip64=True
                ) as z:
                    for child in sorted(root.rglob("*")):
                        # NEVER archive symlinks: zipfile.write follows
                        # them — a planted link would embed the outside
                        # target's bytes (another user's data, hub.key)
                        # as a regular member, and a dangling link
                        # aborts the whole stream mid-zip. Skipping is
                        # the only portable-safe semantic.
                        if child.is_symlink():
                            continue
                        if child.is_file():
                            z.write(child, child.relative_to(root.parent))
            except (OSError, zipfile.BadZipFile):
                pass  # truncated stream — client sees an incomplete file

    threading.Thread(target=fill, daemon=True).start()
    with os.fdopen(read_fd, "rb") as inp:
        while chunk := inp.read(256 * 1024):
            yield chunk


@router.get("/download")
def download(request: Request, folder_id: str, path: str = "",
             token: str | None = None):
    """File → bytes with a download filename; directory → a streamed zip.
    Same workspace confinement as every other route."""
    files = _files_query_auth(request, token)
    p = files.resolve(folder_id, path)
    st = files.stat(p)
    if st.type is FileType.DIRECTORY:
        return StreamingResponse(
            _zip_stream(p),
            media_type="application/zip",
            headers={
                "Content-Disposition": f'attachment; filename="{p.name}.zip"'
            },
        )
    return FileResponse(p, filename=p.name)
