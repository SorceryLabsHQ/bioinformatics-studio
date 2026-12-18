# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""PackageService — aggregates managers, resolves env ids, validates
input, and hands mutations to PkgJobService.

Env id grammar: "<manager>:<name>" (conda:base, venv:proj, apt:system).
Names pass the strict charset in managers.py — nothing client-supplied
reaches argv unvalidated.

Discovery is per *OS user*: the caller's bound `home_dir` is probed for
conda-family installs (~/miniconda3, ~/anaconda3, …), ~/.conda/
environments.txt (every env prefix the user created, any install), and
venv markers (`pyvenv.cfg`) under conventional dirs. Ops on envs inside
the user's home run demoted (`runuser -u`) so caches/writes land
user-owned; system installs stay backend-uid.
"""

from __future__ import annotations

import logging
import os
import re
import time
from pathlib import Path
from typing import Any

from ..core.desktop import desktop_mode
from .jobs import PkgJob, PkgJobService
from .managers import (AptManager, BrewManager, CondaManager, Env, NAME_RE,
                       PackageManager, SPEC_RE, VenvManager, demote,
                       find_conda_exes)

log = logging.getLogger(__name__)

ENV_ID_RE = re.compile(r"^(conda|venv|apt|brew):([A-Za-z0-9][A-Za-z0-9._-]{0,127}|system)$")

MAP_TTL = 30.0  # seconds — env discovery runs subprocesses; cache briefly


class PackageError(Exception):
    def __init__(self, detail: str, status_code: int = 400) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code


class PackageService:
    def __init__(self, jobs: PkgJobService, data_dir: Path) -> None:
        self.jobs = jobs
        self.data_dir = data_dir
        self._sys_conda = CondaManager()
        self._apt = AptManager()
        self._brew = BrewManager()
        self._data_dir = data_dir
        # owner-id → (built_at, {env_id: (manager, env)}); short-lived —
        # conda discovery shells out and is too slow to repeat per call
        self._map_cache: dict[str, tuple[float, dict[str, tuple[PackageManager, Env]]]] = {}

    # -- discovery --------------------------------------------------------------

    def _home_of(self, user: Any) -> str | None:
        """The home probed for user-owned installs (conda dirs,
        ~/.conda/environments.txt, home venvs). A bound OS account's
        home wins; on desktop tier an unbound account still probes the
        process's own home — the worker IS the user there, every
        package op runs as this uid, so its home is the only correct
        one. Server tier stays strict: no binding, no probe."""
        home = getattr(user, "home_dir", None)
        if home:
            return home
        if desktop_mode():
            h = os.path.expanduser("~")
            if h and h != "~" and os.path.isdir(h):
                return h
        return None

    def managers(self, user: Any) -> list[dict[str, Any]]:
        out = []
        if self._conda_exes(user):
            out.append({"id": "conda", "label": CondaManager.label,
                        "actions": list(CondaManager.actions)})
        out.append({"id": "venv", "label": "python venv",
                    "actions": list(VenvManager.actions)})
        if self._apt.available():
            out.append({"id": "apt", "label": self._apt.label,
                        "actions": list(self._apt.actions)})
        if self._brew.available():
            out.append({"id": "brew", "label": self._brew.label,
                        "actions": list(self._brew.actions)})
        return out

    def _conda_exes(self, user: Any) -> list[str]:
        """User's own conda installs first, then the shared/system one."""
        home = self._home_of(user)
        exes = find_conda_exes(home)
        if self._sys_conda.exe:
            sys_real = os.path.realpath(self._sys_conda.exe)
            exes = [e for e in exes if os.path.realpath(e) != sys_real] \
                + [self._sys_conda.exe]
        return exes

    def _conda_for(self, exe: str, user: Any) -> CondaManager:
        """Manager bound to one install; demoted when the install lives
        in the user's home (caches/transactions must land user-owned)."""
        home = self._home_of(user)
        os_user = getattr(user, "os_username", None)
        runas = os_user if (home and exe.startswith(home.rstrip("/") + "/")
                            and os_user) else None
        return CondaManager(exe=exe, runas=runas)

    def _venv(self, user: Any) -> VenvManager:
        """Sorcery-managed venv root (data_dir/users/<uid>/venvs) —
        backend-owned, no demotion. User-home venvs are discovered
        separately in _env_map."""
        base = self._data_dir / "users" / user.id / "venvs"
        return VenvManager(str(base))

    def _home_venv(self, user: Any) -> VenvManager:
        """Manager for user-home venvs — base stays the sorcery dir (the
        only dir whose listing semantics = 'created venvs'); home venvs
        come from find_venvs() in envs(), not the base scan."""
        base = self._data_dir / "users" / user.id / "venvs"
        return VenvManager(str(base), runas=getattr(user, "os_username", None))

    async def _env_map(self, user: Any) -> dict[str, tuple[PackageManager, Env]]:
        cached = self._map_cache.get(user.id)
        if cached and time.time() - cached[0] < MAP_TTL:
            return cached[1]
        home = self._home_of(user)
        out: dict[str, tuple[PackageManager, Env]] = {}
        taken_names: dict[str, str] = {}  # env_id → path, for collision suffixes

        def put(mgr: PackageManager, env: Env) -> None:
            eid = env.id
            if eid in taken_names and os.path.realpath(taken_names[eid]) != os.path.realpath(env.path):
                # same name in two installs — disambiguate with a path tag
                tag = os.path.basename(os.path.dirname(env.path.rstrip("/")))
                env.id = f"{env.id}-{tag}"
                env.name = f"{env.name} ({tag})"
                eid = env.id
            taken_names[eid] = env.path
            out[eid] = (mgr, env)

        home_prefix = (home.rstrip("/") + "/") if home else None
        for exe in self._conda_exes(user):
            mgr = self._conda_for(exe, user)
            try:
                for e in await mgr.envs(home=home):
                    e.origin = "user" if (home_prefix and
                                          e.path.startswith(home_prefix)) else "system"
                    put(mgr, e)
            except Exception as exc:
                log.warning("conda env list failed for %s: %s", exe, exc)

        vmgr = self._venv(user)
        for e in await vmgr.envs():
            put(vmgr, e)
        hvmgr = self._home_venv(user)
        for e in await hvmgr.envs(home=home):
            if e.path.startswith(str(self._data_dir)):
                continue  # sorcery venvs already listed
            put(hvmgr, e)

        if self._apt.available():
            for e in await self._apt.envs():
                put(self._apt, e)
        if self._brew.available():
            for e in await self._brew.envs():
                put(self._brew, e)
        self._map_cache[user.id] = (time.time(), out)
        return out

    async def envs(self, user: Any) -> list[dict[str, Any]]:
        env_map = await self._env_map(user)
        # user's own envs first, then sorcery-managed, then system
        rank = {"user": 0, "sorcery": 1, "system": 2, "": 3}
        return [e.as_dict() for _, e in
                sorted(env_map.values(), key=lambda me: (rank.get(me[1].origin, 3), me[1].name))]

    # -- resolution --------------------------------------------------------------

    async def resolve(self, env_id: str, user: Any) -> tuple[PackageManager, Env]:
        if not ENV_ID_RE.match(env_id):
            raise PackageError(f"bad env id: {env_id!r}", 400)
        env_map = await self._env_map(user)
        hit = env_map.get(env_id)
        if hit:
            return hit
        mid, name = env_id.split(":", 1)
        if mid == "venv":
            # name not yet created — treat as sorcery-managed target
            mgr = self._venv(user)
            env = Env(id=env_id, manager="venv", name=name,
                      path=os.path.join(mgr.base, name), origin="sorcery")
            return mgr, env
        if mid == "conda":
            exes = self._conda_exes(user)
            if not exes:
                raise PackageError("conda not found on this host", 404)
            mgr = self._conda_for(exes[0], user)
            env = Env(id=env_id, manager="conda", name=name, path="",
                      exe=exes[0])
            return mgr, env
        raise PackageError(f"env not found: {env_id}", 404)

    # -- read ops ------------------------------------------------------------------

    async def installed(self, env_id: str, user: Any) -> list[dict[str, Any]]:
        mgr, env = await self.resolve(env_id, user)
        try:
            return [p.as_dict() for p in await mgr.installed(env)]
        except RuntimeError as e:
            raise PackageError(str(e), 502)

    async def search(self, env_id: str, user: Any, query: str) -> list[dict[str, Any]]:
        mgr, env = await self.resolve(env_id, user)
        if not query.strip():
            raise PackageError("empty query", 400)
        try:
            return [p.as_dict() for p in await mgr.search(env, query)]
        except RuntimeError as e:
            raise PackageError(str(e), 502)

    # -- mutations (async jobs) ------------------------------------------------------

    def _runas_for(self, env: Env, user: Any) -> str | None:
        """Demote the job to the OS user when the env lives in their
        home — otherwise installs create root-owned files in it."""
        home = self._home_of(user)
        os_user = getattr(user, "os_username", None)
        if home and os_user and env.path and env.path.startswith(home.rstrip("/") + "/"):
            return os_user
        return getattr(self._conda_for(env.exe, user), "runas", None) if env.exe else None

    async def submit(self, user: Any, env_id: str, action: str,
                     packages: list[str], channel: str | None = None) -> PkgJob:
        mgr, env = await self.resolve(env_id, user)
        if action not in mgr.actions or action.endswith("-env"):
            raise PackageError(f"{mgr.id} doesn't support {action}", 400)
        if not packages:
            raise PackageError("no packages specified")
        for spec in packages:
            if not SPEC_RE.match(spec):
                raise PackageError(f"invalid package spec: {spec!r}")
        argv = demote(mgr.argv(action, env, packages, channel),
                      self._runas_for(env, user))
        return await self.jobs.submit(user.id, env.id, action, packages, argv)

    async def create_env(self, user: Any, manager_id: str, name: str,
                         python_version: str | None = None) -> PkgJob:
        if not NAME_RE.match(name):
            raise PackageError(f"invalid env name: {name!r}")
        if manager_id == "venv":
            home = self._home_of(user)
            mgr = self._home_venv(user)
            vdir = os.path.join(home, ".venvs") if home else mgr.base
            env = Env(id=f"venv:{name}", manager="venv", name=name,
                      path=os.path.join(vdir, name),
                      origin="user" if home else "sorcery")
            runas = getattr(user, "os_username", None) if home else None
        elif manager_id == "conda":
            exes = self._conda_exes(user)
            if not exes:
                raise PackageError("conda not found on this host", 404)
            # create under the user's own install when they have one
            mgr = self._conda_for(exes[0], user)
            env = Env(id=f"conda:{name}", manager="conda", name=name, path="",
                      exe=exes[0])
            runas = mgr.runas
        else:
            raise PackageError(f"{manager_id} cannot create envs", 400)
        argv = demote(mgr.argv("create-env", env, [name], None), runas)
        if python_version and manager_id == "conda":
            argv.append(f"python={python_version}")
        return await self.jobs.submit(user.id, env.id, "create-env", [name], argv)

    async def install_pip(self, user: Any, env_id: str,
                          packages: list[str]) -> PkgJob:
        """pip-only deps into ANY env — conda envs too. Goes through the
        env's own pip (…/bin/pip) so wheels land in the right site."""
        mgr, env = await self.resolve(env_id, user)
        if not env.path:
            raise PackageError(f"env {env_id} has no path yet", 400)
        for spec in packages:
            if not SPEC_RE.match(spec):
                raise PackageError(f"invalid package spec: {spec!r}")
        pip = os.path.join(env.path, "bin", "pip")
        argv = demote([pip, "install", *packages],
                      self._runas_for(env, user))
        return await self.jobs.submit(user.id, env.id, "install",
                                      packages, argv)

    async def remove_env(self, user: Any, env_id: str) -> PkgJob:
        mgr, env = await self.resolve(env_id, user)
        if "remove-env" not in mgr.actions:
            raise PackageError(f"{mgr.id} doesn't support env removal", 400)
        if env.name in ("base", "system") or env.is_default:
            raise PackageError(f"cannot remove {env.id} — it's the default env", 400)
        if mgr.id == "venv":
            argv = [mgr.python, "-c",
                    "import shutil,sys; shutil.rmtree(sys.argv[1])", env.path]
        else:
            argv = mgr.argv("remove-env", env, [], None)
        argv = demote(argv, self._runas_for(env, user))
        return await self.jobs.submit(user.id, env.id, "remove-env", [env.name], argv)
