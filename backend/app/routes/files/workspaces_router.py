# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Workspace folders — register/remove watched roots.

POST adds the folder (persisted in the store) and starts its recursive
watch; DELETE stops watching and unregisters. The folder list survives
restarts — userctx re-arms watches on first contact.

Confinement: a user may only register roots INSIDE their own root —
their OS home when bound, else their private dir under data_dir. Without
this a user could register "/" or "/etc" and the FileService (running
as the backend uid, root in dev) would read/write host files with
backend privileges — the workspace boundary would be decorative.
"""

import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel

from ...deps import CurrentUser, require_auth, require_workspace_path, desktop_mode

router = APIRouter(prefix="/api/workspaces", tags=["workspaces"])


class AddFolderBody(BaseModel):
    path: str
    name: str | None = None
    watch: bool = True


@router.get("")
def list_folders(request: Request, user: CurrentUser = Depends(require_auth)) -> list[dict[str, Any]]:
    mgr = request.app.state.user_ctx.workspaces_for(user.id, user.home_dir)
    return [f.as_dict() for f in mgr.list()]


@router.post("", status_code=201)
def add_folder(request: Request, body: AddFolderBody, user: CurrentUser = Depends(require_auth)) -> dict[str, Any]:
    # desktop mode: the worker runs as the user's own uid — confinement
    # to a private dir would be pure friction, there is no privilege to
    # escalate into
    path = require_workspace_path(request, user, Path(body.path))
    mgr = request.app.state.user_ctx.workspaces_for(user.id, user.home_dir)
    folder = mgr.add(path, body.name)
    if body.watch and not folder.missing:
        request.app.state.watcher.watch(folder, owner=user.id)
    return folder.as_dict()


def _real_user_home(user_home_dir: str | None) -> Path:
    """OS profile directory for the folder picker — never the private
    ``~/.sorcery/users/<id>/workspace`` tree. Bound ``home_dir`` is used
    only when it looks like a real profile (not under ``.sorcery``)."""
    candidates: list[Path] = []
    if user_home_dir:
        candidates.append(Path(user_home_dir))
    for key in ("USERPROFILE", "HOME"):
        if v := os.environ.get(key):
            candidates.append(Path(v))
    candidates.append(Path.home())
    for c in candidates:
        try:
            c = c.expanduser()
            if not c.is_dir():
                continue
            # reject the app-private workspace tree — that is where
            # unbound users' files live, not where projects are
            parts = {p.lower() for p in c.parts}
            if ".sorcery" in parts:
                continue
            return c.resolve()
        except OSError:
            continue
    return Path.home()


def _windows_drives() -> list[dict[str, str]]:
    """Drive letters that exist — the File Explorer 'This PC' list."""
    import string
    out: list[dict[str, str]] = []
    for letter in string.ascii_uppercase:
        root = Path(f"{letter}:/")
        try:
            if root.exists():
                out.append({"name": f"{letter}:", "path": str(root.resolve())})
        except OSError:
            continue
    return out


def _browse_shortcuts(os_home: Path) -> dict[str, str | None]:
    """Absolute shortcut targets for the folder-picker chrome — never
    derived by string-concat onto a wrong ``home`` (that previously
    produced ``~/.sorcery/.../workspace/Desktop``)."""
    desktop = os_home / "Desktop"
    documents = os_home / "Documents"
    return {
        "home": str(os_home),
        "desktop": str(desktop) if desktop.is_dir() else str(os_home),
        "documents": str(documents) if documents.is_dir() else None,
        "computer": "computer" if sys.platform == "win32" else None,
    }


@router.get("/browse")
def browse_dirs(request: Request, path: str | None = None, user: CurrentUser = Depends(require_auth)) -> dict[str, Any]:
    """Directory-only listing for the folder picker — the UI behind
    "open project folder" when typing absolute paths is the alternative
    (which is: always, for anyone who doesn't live in a terminal).

    Read-only, so the confinement question is narrower than workspace
    registration: server tier still refuses to wander outside the
    user's root (a listing of /etc is a host-fingerprinting leak);
    desktop mode browses freely — the worker IS the user, there is no
    boundary. Dotdirs are filtered unless hidden=1 — home directories
    are full of them and they are almost never the project folder.
    """
    root = request.app.state.user_ctx.workspace_dir(user.id, user.home_dir)
    os_home = _real_user_home(user.home_dir)
    shortcuts = _browse_shortcuts(os_home)
    desk = Path(shortcuts["desktop"] or os_home)

    # path=computer → Windows drive list (This PC). Handled before
    # Path() so we never 404 on a literal "computer" relative path.
    if path == "computer":
        if not (desktop_mode() and sys.platform == "win32"):
            raise HTTPException(403, "This PC browse is a desktop Windows feature")
        return {
            "path": "computer",
            "parent": None,
            "home": str(os_home),
            "shortcuts": shortcuts,
            "dirs": _windows_drives(),
            "truncated": False,
            "error": None,
        }

    if path:
        base = Path(path).expanduser()
    elif desktop_mode():
        # Desktop first, else real profile — NEVER ~/.sorcery/.../workspace
        base = desk if desk.is_dir() else os_home
    else:
        base = root
    try:
        base = base.resolve()
    except OSError:
        raise HTTPException(400, "unreadable path")
    if not desktop_mode():
        resolved_root = root.resolve()
        if base != resolved_root and resolved_root not in base.parents:
            raise HTTPException(403, f"browsing is confined to {resolved_root}")
    if not base.is_dir():
        raise HTTPException(404, "not a directory")
    show_hidden = request.query_params.get("hidden") == "1"
    dirs: list[dict[str, str]] = []
    truncated = False
    error = None
    try:
        entries = sorted(base.iterdir(), key=lambda e: e.name.lower())
        for e in entries:
            if len(dirs) >= 500:
                truncated = True
                break
            if not show_hidden and e.name.startswith("."):
                continue
            try:
                if e.is_dir() and not e.is_symlink():
                    dirs.append({"name": e.name, "path": str(e)})
            except OSError:
                continue  # dangling per-entry - never fatal to the listing
    except PermissionError:
        error = "permission denied"

    # At a drive root (C:\) on desktop Windows, parent goes to This PC
    # so the user can switch drives — same as File Explorer.
    if base.parent == base:
        parent = "computer" if (desktop_mode() and sys.platform == "win32") else None
    else:
        parent = str(base.parent)

    return {
        "path": str(base),
        "parent": parent,
        "home": str(os_home),
        "shortcuts": shortcuts,
        "dirs": dirs,
        "truncated": truncated,
        "error": error,
    }


def _win_shell_folder_picker() -> str | None:
    """Windows folder browser via Shell.Application.

    Important: do NOT use ``-WindowStyle Hidden`` — that was swallowing
    the BrowseForFolder UI (invisible hung powershell children). Launch
    through ``cmd /c start /wait`` so the dialog is a normal interactive
    window on the user's desktop. Writes the result to a temp file
    because ``start /wait`` detaches stdout from this process.

    Returns path, "" on cancel, None if the mechanism is unavailable.
    """
    import tempfile
    exe = shutil.which("powershell.exe") or shutil.which("powershell")
    if not exe:
        return None
    out = Path(tempfile.gettempdir()) / f"sorcery-pick-folder-{os.getpid()}.txt"
    try:
        out.unlink(missing_ok=True)
    except OSError:
        pass
    # 0x40 = BIF_NEWDIALOGSTYLE; 0x11 = start at This PC
    ps = (
        f"$out = '{out.as_posix()}';"
        "$shell = New-Object -ComObject Shell.Application;"
        "$f = $shell.BrowseForFolder(0, 'Open project folder', 0x40, 0x11);"
        "if ($f -ne $null) { Set-Content -LiteralPath $out -Value $f.Self.Path -Encoding utf8 }"
        "else { Set-Content -LiteralPath $out -Value '' -Encoding utf8 }"
    )
    # cmd start /wait → new console group, visible UI, we block until done
    try:
        r = subprocess.run(
            ["cmd.exe", "/c", "start", "/wait", "",
             exe, "-NoProfile", "-STA", "-Command", ps],
            capture_output=True, text=True, timeout=300,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    try:
        if not out.is_file():
            return None if r.returncode != 0 else ""
        text = out.read_text(encoding="utf-8", errors="replace").strip()
        try:
            out.unlink(missing_ok=True)
        except OSError:
            pass
        return text
    except OSError:
        return None


def _os_folder_picker() -> str | None:
    """Blocking OS-native folder dialog, best effort per platform.
    Returns the chosen path, "" when the user cancels, None when no
    dialog mechanism exists on this box (headless server, missing
    zenity) — the caller turns that into 501 so the frontend falls
    back to its in-app picker."""
    if sys.platform == "darwin":
        script = 'POSIX path of (choose folder with prompt "Open project folder")'
        r = subprocess.run(
            ["osascript", "-e", script], capture_output=True, text=True, timeout=600
        )
        if r.returncode != 0:
            return ""  # user cancel is osascript's only real failure mode
        # choose folder answers with a trailing slash — strip it so the
        # path round-trips through registration cleanly
        return r.stdout.strip().rstrip("/") or ""
    if sys.platform.startswith("linux"):
        for cmd in (
            ["zenity", "--file-selection", "--directory", "--title=Open project folder"],
            ["kdialog", "--getexistingdirectory"],
        ):
            if shutil.which(cmd[0]):
                r = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
                return r.stdout.strip() if r.returncode == 0 else ""
        return None
    if sys.platform == "win32":
        return _win_shell_folder_picker()
    return None


@router.post("/open-explorer")
def open_explorer(
    request: Request,
    user: CurrentUser = Depends(require_auth),
    path: str | None = Query(None),
) -> dict[str, Any]:
    """Open Windows File Explorer (or the platform file manager) on a
    folder — used when the user wants the real OS browser, not the
    in-app picker. Desktop-only."""
    if not desktop_mode():
        raise HTTPException(501, "open explorer is a desktop feature")
    os_home = _real_user_home(user.home_dir)
    target = Path(path).expanduser() if path else (os_home / "Desktop")
    if not target.is_dir():
        target = os_home if os_home.is_dir() else Path.cwd()
    try:
        target = target.resolve()
    except OSError:
        raise HTTPException(400, "unreadable path")
    if sys.platform == "win32":
        subprocess.Popen(["explorer.exe", str(target)], close_fds=True)
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(target)], close_fds=True)
    else:
        opener = shutil.which("xdg-open")
        if not opener:
            raise HTTPException(501, "no file manager available")
        subprocess.Popen([opener, str(target)], close_fds=True)
    return {"ok": True, "path": str(target)}


@router.post("/pick-folder")
def pick_folder(request: Request, user: CurrentUser = Depends(require_auth)) -> dict[str, Any]:
    """OS-native folder selection for browser-mode clients — the backend
    IS local to the user's machine in desktop mode, so it can spawn the
    real dialog even when the UI is a plain browser tab. Desktop-only:
    on server tier the host's desktop is not the user's desktop, and
    spawning UI there is nonsense at best. 501 when the platform has no
    dialog mechanism — the frontend's in-app picker is the fallback."""
    if not desktop_mode():
        raise HTTPException(501, "native folder picking is a desktop feature")
    try:
        path = _os_folder_picker()
    except (OSError, subprocess.TimeoutExpired):
        path = None
    if path is None:
        raise HTTPException(501, "no native folder dialog on this platform")
    return {"path": path or None}


@router.post("/default", status_code=200)
def ensure_default_folder(request: Request, user: CurrentUser = Depends(require_auth)) -> dict[str, Any]:
    """Re-seed the user's private workspace root as a registered folder
    and return it. First contact already seeds one — this exists for
    the empty-explorer recovery path: the user removed every folder and
    the create actions need somewhere to land. add() is idempotent by
    path, so an existing registration is returned untouched."""
    mgr = request.app.state.user_ctx.workspaces_for(user.id, user.home_dir)
    root = request.app.state.user_ctx.workspace_dir(user.id, user.home_dir)
    folder = mgr.add(root, name="workspace")
    if not folder.missing:
        request.app.state.watcher.watch(folder, owner=user.id)
    return folder.as_dict()


@router.delete("/{folder_id}")
def remove_folder(request: Request, folder_id: str, user: CurrentUser = Depends(require_auth)) -> dict[str, Any]:
    request.app.state.watcher.unwatch(folder_id)
    request.app.state.user_ctx.workspaces_for(user.id, user.home_dir).remove(folder_id)
    return {"removed": folder_id}

