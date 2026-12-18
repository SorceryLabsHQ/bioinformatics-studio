# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Pack `environment:` → a provisioned interpreter.

install.sh never runs on the Sorcery host — the manifest's declared
environment is the contract. Install resolves it through PackageService:
ensure the conda/venv env exists (create it if missing), install the
declared deps as tracked pkg jobs, and hand back the interpreter path
that installed node entries pin to (node.env["python"]).

Declared schema (manifest.json / local draft):

    "environment": {
        "manager": "conda" | "venv",     // default "conda"
        "name": "rdkit-biostudio",       // required → env id conda:<name>
        "python": "3.12",                // optional, create-time only
        "packages": ["rdkit"],           // manager-native installs
        "pip": ["requests>=2"],          // pip-only deps (any manager)
        "channels": ["conda-forge"]      // conda channels, first wins
    }
"""

from __future__ import annotations

import os
import re
import shlex
import shutil
from typing import Any

from fastapi import HTTPException

from ..packages.service import PackageError

_NAME = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$")
_ENV_NAME = re.compile(r"""^\s*ENV_NAME\s*=\s*["']?([A-Za-z0-9._-]+)""",
                       re.M)


def normalize_env(decl: Any) -> dict[str, Any] | None:
    """None when the pack declares no environment; a validated spec
    otherwise. Bad declarations are 400s — silent typos in the contract
    must not look like 'no environment needed'."""
    if decl is None:
        return None
    if not isinstance(decl, dict):
        raise HTTPException(400, "environment must be an object")
    manager = str(decl.get("manager") or "conda")
    name = str(decl.get("name") or "")
    if manager not in ("conda", "venv"):
        raise HTTPException(
            400, f"environment.manager must be conda|venv, got {manager!r}")
    if not _NAME.match(name):
        raise HTTPException(400, "environment.name is missing or invalid")

    def _strs(key: str) -> list[str]:
        v = decl.get(key) or []
        if not isinstance(v, list):
            raise HTTPException(400, f"environment.{key} must be a list")
        return [str(x) for x in v if str(x).strip()]

    return {
        "manager": manager,
        "name": name,
        "python": str(decl.get("python") or "") or None,
        "packages": _strs("packages"),
        "pip": _strs("pip"),
        "channels": _strs("channels"),
    }


def _interp(env) -> str | None:
    if not env.path:
        return None
    for rel in ("bin/python", "bin/python3", "Scripts/python.exe"):
        p = os.path.join(env.path, rel)
        if os.path.isfile(p):
            return p
    return None


async def provision_environment(request, user, decl: Any,
                                on_job=None) -> dict[str, Any] | None:
    """Ensure the declared env exists and carries its deps. Returns
    {id, python, status, jobs} — python is None when the interpreter
    couldn't be located (env created but not discoverable yet).

    Fails the install (502) on provisioning errors rather than landing
    nodes that can never run."""
    spec = normalize_env(decl)
    if spec is None:
        return None
    svc = request.app.state.packages
    env_id = f"{spec['manager']}:{spec['name']}"
    jobs: list[str] = []

    async def _wait(job, what: str) -> None:
        if on_job is not None:
            on_job(job.id)
        await svc.jobs.wait(job)
        jobs.append(job.id)
        if job.status != "done":
            verb = "cancelled" if job.status == "cancelled" else "failed"
            raise HTTPException(502, {
                "message": f"environment {what} {verb} for {env_id}",
                "job": job.id,
                "jobs": list(jobs),
                "log_tail": list(job.log)[-12:],
            })

    known = {e["id"] for e in await svc.envs(user)}
    created = env_id not in known
    try:
        if created:
            await _wait(
                await svc.create_env(user, spec["manager"], spec["name"],
                                     spec["python"]),
                "creation")
            # env discovery is cached (MAP_TTL) — drop the entry so the
            # fresh env resolves to a real path
            svc._map_cache.pop(user.id, None)

        if spec["packages"]:
            await _wait(
                await svc.submit(user, env_id, "install", spec["packages"],
                                 spec["channels"][0] if spec["channels"] else None),
                "install")

        if spec["pip"]:
            await _wait(
                await svc.install_pip(user, env_id, spec["pip"]),
                "pip install")
    except PackageError as e:
        raise HTTPException(502, {"message": str(e)})

    _, env = await svc.resolve(env_id, user)
    return {
        "id": env_id,
        "python": _interp(env),
        "status": "created" if created else "existing",
        "jobs": jobs,
    }


async def provision_script(request, user, pack_id: str,
                           script: str, on_job=None) -> dict[str, Any] | None:
    """Fallback for packs that ship an install.sh instead of a declared
    environment: run it once, as a tracked + audited job, inside a
    per-user scratch dir.

    Node code is already arbitrary execution at runtime, so running the
    pack's own setup script at install is the same trust boundary — but
    it goes through PkgJobService so it's logged, cancellable, and its
    output lands in the pkg job log, not the backend's stderr.

    After the run, the corpus convention (`ENV_NAME="x"` + `conda create
    -n "$ENV_NAME"`) lets us resolve the env it built and pin it."""
    if not isinstance(script, str) or not script.strip():
        return None
    svc = request.app.state.packages

    # a stable workdir — scripts that write relative paths land somewhere
    # owned and inspectable, not the backend's cwd
    workdir = (request.app.state.config.data_dir / "users" / user.id
               / "pack-install" / re.sub(r"[^A-Za-z0-9._-]", "-", pack_id))
    workdir.mkdir(parents=True, exist_ok=True)
    script_path = workdir / "install.sh"
    # utf-8: pack scripts often contain ✓/✗ (and other non-cp1252);
    # Windows locale encoding would UnicodeEncodeError → bare HTTP 500
    script_path.write_text(script, encoding="utf-8", newline="\n")

    # Resolve bash up front — packaged/dev Windows workers may lack a
    # bare `bash` on PATH even when Git Bash is installed.
    bash = (shutil.which("bash") or shutil.which("bash.exe")
            or (r"C:\Program Files\Git\usr\bin\bash.exe"
                if os.name == "nt" else "bash"))
    argv = [bash, "-lc",
            f"cd {shlex.quote(str(workdir))} && {shlex.quote(bash)} ./install.sh"]
    job = await svc.jobs.submit(user.id, f"pack:{pack_id}", "install-sh",
                                [], argv)
    if on_job is not None:
        on_job(job.id)
    await svc.jobs.wait(job)
    if job.status != "done":
        verb = "cancelled" if job.status == "cancelled" else "failed"
        raise HTTPException(502, {
            "message": f"install.sh {verb} for {pack_id}",
            "job": job.id,
            "jobs": [job.id],
            "log_tail": list(job.log)[-12:],
        })

    # discover the env the script built — ENV_NAME=… is the corpus
    # convention; without it there's nothing to pin but the run did count
    env_id = None
    interp = None
    m = _ENV_NAME.search(script)
    if m:
        env_id = f"conda:{m.group(1)}"
        svc._map_cache.pop(user.id, None)
        try:
            _, env = await svc.resolve(env_id, user)
            interp = _interp(env)
        except PackageError:
            pass
    return {
        "id": env_id,
        "python": interp,
        "status": "script",
        "jobs": [job.id],
    }


async def provision_pack(request, user, pack_id: str,
                         *, environment: Any,
                         install_sh: str | None,
                         on_job=None) -> dict[str, Any] | None:
    """The one entry both install routes share: declared `environment`
    wins; otherwise a non-empty install.sh runs as the provisioner."""
    prov = await provision_environment(request, user, environment,
                                       on_job=on_job)
    if prov is not None:
        return prov
    return await provision_script(request, user, pack_id, install_sh,
                                  on_job=on_job)
