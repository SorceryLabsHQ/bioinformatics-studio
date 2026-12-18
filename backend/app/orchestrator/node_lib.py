# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Vendored node-runtime library — the `app` package a node's subprocess
can import.

Node code runs in a bare interpreter (system python3 or a pack conda
env) with the workdir as sys.path[0]; it can never see the backend's
own `app` package — and under the packaged onefile binary there is no
importable source tree anyway. Extension packs generated against the
Sorcery-Studio backend import `app.routes.ai_chat_agent.*`
(bio_fetchers + friends), so we keep a self-contained copy of just that
namespace under backend/node_runtime/ and copytree it into the node's
workdir at dispatch.

Layout (dev → packaged):

    backend/node_runtime/app/routes/ai_chat_agent/bio_*.py

resolves via this file's __file__: parents[2] is backend/ in a source
checkout and the onefile extraction root under Nuitka/PyInstaller (both
place data dirs next to the module tree). Server images can override
with SORCERY_NODE_RUNTIME."""

from __future__ import annotations

import os
import re
import shutil
from pathlib import Path

# `from app.` / `import app` at the top of node code — the trigger for
# materializing the vendored package. Kept loose on purpose: a false
# positive costs a workdir copytree, a false negative is a dead import.
_APP_IMPORT = re.compile(r"(?:^|\n)\s*(?:from|import)\s+app\b")

# `import prolif_runtime` — the ProLIF fingerprint helper shared by any
# script node that wants it; the NGL viewer's auto-annotations copy it
# into their workdir directly via prolif_runtime_src().
_PROLIF_IMPORT = re.compile(r"(?:^|\n)\s*(?:from|import)\s+prolif_runtime\b")


def _root() -> Path | None:
    env = os.environ.get("SORCERY_NODE_RUNTIME")
    if env and Path(env).is_dir():
        return Path(env)
    cand = Path(__file__).resolve().parents[2] / "node_runtime"
    return cand if cand.is_dir() else None


def prolif_runtime_src() -> Path | None:
    """Path to the vendored prolif_runtime.py — the supervisor's
    view:ngl handler copies it into viewer workdirs directly."""
    root = _root()
    if root is None:
        return None
    f = root / "prolif_runtime.py"
    return f if f.is_file() else None


def materialize(workdir: Path, code: str) -> None:
    """Copy vendored modules into a node's workdir when its code imports
    them. workdir is sys.path[0] for `python3 wrapper.py`, so
    `from app.routes.ai_chat_agent.bio_fetchers import …` (or
    `import prolif_runtime`) resolves to the vendored copy — no
    PYTHONPATH, no site-packages mutation."""
    if not code:
        return
    root = _root()
    if root is None:
        return
    if _APP_IMPORT.search(code):
        src = root / "app"
        if src.is_dir():
            shutil.copytree(src, Path(workdir) / "app", dirs_exist_ok=True)
    if _PROLIF_IMPORT.search(code):
        src = root / "prolif_runtime.py"
        if src.is_file():
            shutil.copy2(src, Path(workdir) / "prolif_runtime.py")
