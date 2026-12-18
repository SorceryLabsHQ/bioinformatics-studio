# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""git status decorations for the explorer — read-only porcelain.

The workspace root may be the repo root or any subdir of it; returned
paths are always relative to the workspace root. GIT_OPTIONAL_LOCKS=0
keeps status reads from ever touching the index lock, so a parallel
`git commit` can't wedge the explorer.
"""

import os
import subprocess
from pathlib import Path

_TIMEOUT = 10

_ENV = {**os.environ, "GIT_OPTIONAL_LOCKS": "0"}


def _run(root: Path, *args: str) -> subprocess.CompletedProcess | None:
    try:
        return subprocess.run(
            ["git", "-C", str(root), *args],
            capture_output=True,
            timeout=_TIMEOUT,
            env=_ENV,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return None


def _kind(x: str, y: str) -> str:
    if x == "?" and y == "?":
        return "untracked"
    if x == "!" and y == "!":
        return "ignored"
    if "U" in (x, y) or (x, y) in {("A", "A"), ("D", "D")}:
        return "conflicted"
    return "modified"


def status_map(root: Path) -> dict[str, str] | None:
    """relpath -> untracked|modified|ignored|conflicted, or None when
    the folder isn't inside a work tree (or git isn't installed)."""
    pre = _run(root, "rev-parse", "--show-prefix")
    if pre is None or pre.returncode != 0:
        return None
    prefix = pre.stdout.decode().strip()

    st = _run(
        root,
        "status",
        "--porcelain=v1",
        "-z",
        "--ignored=matching",
        "--untracked-files=all",
    )
    if st is None or st.returncode != 0:
        return None

    out: dict[str, str] = {}
    records = st.stdout.decode("utf-8", "replace").split("\0")
    i = 0
    while i < len(records):
        rec = records[i]
        i += 1
        if len(rec) < 4:
            continue
        x, y, path = rec[0], rec[1], rec[3:]
        if x in "RC":
            i += 1  # rename/copy: second NUL field is the source — skip it
        if prefix:
            if not path.startswith(prefix):
                continue
            path = path[len(prefix) :]
        # untracked dirs arrive with a trailing slash — strip it so the
        # key matches the tree's rel path exactly
        if path.endswith("/"):
            path = path[:-1]
        if path:
            out[path] = _kind(x, y)
    return out
