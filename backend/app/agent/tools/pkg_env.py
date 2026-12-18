# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Package-env resolution shared by `db_query state envs` (the list
the UI env-selects show) and `canvas_apply set_env` (the runbook
env block those selects write).

PackageService is async + user-scoped — tool handlers run in a
dispatch thread so asyncio.run is safe here, and the ctx's
user-lite fields reconstruct the per-user env map (home venvs and
conda installs demote to the owning OS account).
"""

from __future__ import annotations

import asyncio
import os
from types import SimpleNamespace
from typing import Any

from .base import ToolContext, ToolError

# values that mean "no env override — use the default interpreter"
_CLEAR_WORDS = {"", "default", "system", "none", "null", "clear"}


def _user_lite(ctx: ToolContext) -> Any:
    return SimpleNamespace(
        id=ctx.user_id,
        home_dir=getattr(ctx, "home_dir", None),
        os_username=getattr(ctx, "os_username", None))


def list_envs(ctx: ToolContext) -> list[dict[str, Any]]:
    """Every env the package service knows, with the python binary each
    would select — the exact rows the env dropdowns offer."""
    svc = getattr(ctx, "packages", None)
    if svc is None:
        raise ToolError(
            "unavailable",
            "package service is not bound — can't list environments")
    rows = asyncio.run(svc.envs(_user_lite(ctx)))
    out: list[dict[str, Any]] = []
    for e in rows:
        py = ""
        if e.get("path"):
            cand = os.path.join(str(e["path"]).rstrip("/"), "bin", "python")
            if os.path.isfile(cand):
                py = cand
        out.append({
            "id": e.get("id"),
            "name": e.get("name"),
            "manager": e.get("manager"),
            "kind": e.get("kind"),
            "is_default": e.get("is_default"),
            "path": e.get("path"),
            "origin": e.get("origin"),
            "python": py or None,
        })
    return out


def resolve_env(ctx: ToolContext, spec: Any) -> dict[str, str] | None:
    """`set_env`'s env argument → the {python_env, python} block the
    runbook env field stores, or None when the spec means "clear".

    Accepts: "conda:base" (an env id), {python_env: id}, {python:
    "/abs/path"} (a literal interpreter), or null/""/"default"/
    "system" to clear. Unknown ids fail listing the real ones — never
    silently write a dangling path."""
    if spec is None or (isinstance(spec, str)
                        and spec.strip().lower() in _CLEAR_WORDS):
        return None
    if isinstance(spec, dict):
        if spec.get("python_env"):
            spec = spec["python_env"]
        elif spec.get("python"):
            py = str(spec["python"])
            if not os.path.isfile(py):
                raise ToolError(
                    "bad_path",
                    f"python '{py}' is not a file — pass an env id "
                    "(db_query state envs lists them) or a real "
                    "interpreter path")
            return {"python_env": "", "python": py}
        else:
            raise ToolError(
                "bad_args",
                "env dict needs {python_env} or {python} — or pass an "
                "env id string like 'conda:base'")
    if not isinstance(spec, str):
        raise ToolError("bad_args", f"env must be an env id or dict — {spec!r}")
    rows = list_envs(ctx)
    hit = next((e for e in rows if e["id"] == spec), None)
    if hit is None:
        raise ToolError(
            "not_found",
            f"no env '{spec}' — known envs: "
            + (", ".join(str(e["id"]) for e in rows) or "none listed"))
    if not hit.get("python"):
        raise ToolError(
            "bad_args",
            f"env '{spec}' ({hit.get('manager')}) has no bin/python — "
            "only conda/venv envs select a runbook interpreter")
    return {"python_env": hit["id"], "python": hit["python"]}
