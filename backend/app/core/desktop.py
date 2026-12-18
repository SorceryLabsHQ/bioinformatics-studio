# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Desktop-mode flag — SORCERY_DESKTOP=1 marks the single-user local
worker (set by app.__main__ / the packaged sidecar). Multi-user
deployments run `uvicorn app.main:app` under a supervisor and never
set it, so gates that only make sense on a shared host — workspace
path confinement, OS-account binding, no self-serve signup — key off
this and stay strict there.

build_mode() is the baked-in counterpart: `build.sh --desktop`
bakes a `build_mode` marker file into the sidecar binary (same
anchor resolution as the auth_mode marker). When SORCERY_DESKTOP is
unset, a desktop-built binary still reports desktop_mode() — the
packaged .app can't accidentally gain the admin surface, the
OS-binding terminal gate stays relaxed, and signup stays available.
SORCERY_BUILD_MODE env outranks the marker for ops.
"""

import os
import sys
from pathlib import Path

ENV_BUILD_MODE = "SORCERY_BUILD_MODE"
VALID = ("desktop", "server")

# Deployment edition — the product tier this build/server represents.
# "desktop" is the standalone single-user app; "server" is the generic
# multi-user/self-hosted tier; "teams"/"enterprise" are the managed
# tiers that expose the admin console UI. Resolved by edition():
# `edition` marker file (baked at build time) > SORCERY_EDITION env >
# SORCERY_DESKTOP=1 > legacy build_mode marker/env > "server".
# The baked marker outranks env ON PURPOSE — a shipped image's tier
# can't be re-tagged upward by whoever runs it.
ENV_EDITION = "SORCERY_EDITION"
EDITIONS = ("desktop", "server", "teams", "enterprise")
# editions that surface the admin console — server stays API-capable
# (OS-account provisioning needs it) but hides the panel for now
ADMIN_EDITIONS = ("teams", "enterprise")


def _bundled_marker(name: str) -> str | None:
    """Marker file baked into packaged builds — same exe-dir anchors the
    auth_mode resolver uses (onefile binaries unpack to a temp dir, so
    argv[0]/sys.executable alone aren't reliable)."""
    dirs: list[Path] = []
    meipass = getattr(sys, "_MEIPASS", None)  # PyInstaller extraction dir
    if meipass:
        dirs.append(Path(meipass))
    if onefile := os.environ.get("NUITKA_ONEFILE_PARENT"):
        dirs.append(Path(onefile))
    dirs.append(Path(sys.argv[0]).resolve().parent)
    dirs.append(Path(sys.executable).resolve().parent)
    dirs.append(Path(__file__).resolve().parent.parent)  # backend/app/../
    for d in dirs:
        try:
            v = (d / name).read_text().strip()
        except OSError:
            continue
        if v:
            return v
    return None


def build_mode() -> str:
    v = os.environ.get(ENV_BUILD_MODE, "").strip()
    if v not in VALID:
        v = _bundled_marker("build_mode") or ""
    return v if v in VALID else "server"


def edition() -> str:
    """Product tier: desktop | server | teams | enterprise. See the
    EDITIONS comment for the resolution order."""
    v = _bundled_marker("edition") or ""
    if v in EDITIONS:
        return v
    v = os.environ.get(ENV_EDITION, "").strip()
    if v in EDITIONS:
        return v
    desktop_env = os.environ.get("SORCERY_DESKTOP")
    if desktop_env == "1":
        return "desktop"
    # SORCERY_DESKTOP set to a non-"1" value pins non-desktop the same
    # way desktop_mode() does — don't let a stale build_mode marker
    # resurrect the desktop tier behind the operator's back
    if desktop_env is None:
        bm = build_mode()
        if bm in EDITIONS:
            return bm
    return "server"


def admin_surface() -> bool:
    """True when this deployment should show the admin console — the
    managed teams/enterprise tiers. The admin API itself stays mounted
    on every non-desktop tier (OS-account provisioning depends on it)."""
    return edition() in ADMIN_EDITIONS


def desktop_mode() -> bool:
    env = os.environ.get("SORCERY_DESKTOP")
    if env is not None:
        return env == "1"
    return build_mode() == "desktop"


# Hosted-pot flag — potctl stamps SORCERY_INSTANCE_OWNER with the
# brewing user's Firebase uid. Pots are single-tenant: sign-in is
# restricted to that uid (see auth_router /firebase). Empty or unset
# means "not a pot" — regular deployments never set it.
def app_version() -> str:
    """Product version — baked `version` marker > SORCERY_VERSION env >
    pyproject.toml in a dev checkout > "0.1.0". The marker is a data
    file next to the binary, so it survives the Nuitka compile where
    importlib.metadata doesn't."""
    if v := _bundled_marker("version"):
        return v
    if v := os.environ.get("SORCERY_VERSION", "").strip():
        return v
    try:
        import tomllib
        py = Path(__file__).resolve().parents[2] / "pyproject.toml"
        return tomllib.loads(py.read_text())["project"]["version"]
    except Exception:
        return "0.1.0"


def pot_owner_uid() -> str:
    return os.environ.get("SORCERY_INSTANCE_OWNER", "").strip()
