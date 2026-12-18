# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Package-manager backends — the long-term abstraction.

One Env is an install target (a conda env, a venv, the host apt, brew on
macOS). One PackageManager knows how to enumerate envs, list/search
packages, and produce argv for a mutating job. Mutations never run
inline — the router hands the argv to PkgJobService which streams logs
over the event bus. Detection is best-effort: a manager that isn't
installed simply contributes no envs.

Security posture: argv only, no shell. Package/env names are validated
before they reach argv — conda names can't smuggle flags because every
spec passes through a strict charset check.

Privilege: jobs run as the backend uid today (per-user worker demotion
is the tracked end-state — a demoted user can't write /opt/conda anyway).
Visibility and audit are per-owner; the envs themselves are host
resources, same as shared modules on an HPC login node.
"""

from __future__ import annotations

import asyncio
import glob
import json
import logging
import os
import re
import shutil
import subprocess
from dataclasses import dataclass, field
from typing import Any

from ..core import endpoints

log = logging.getLogger(__name__)

# package/env name charset — blocks option smuggling ("--foo") and
# shell metas (defense in depth; argv isn't shell-parsed anyway)
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
SPEC_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._=<>!*, \-]{0,127}$")

SEARCH_LIMIT = 200
CMD_TIMEOUT = 120.0


@dataclass
class Env:
    id: str            # "conda:base", "venv:foo", "apt:system", "brew:system"
    manager: str       # conda | pip | apt | brew
    name: str          # display name
    path: str          # env prefix or marker
    is_default: bool = False
    kind: str = "env"  # env | system | library
    exe: str | None = None    # manager binary that owns it (per-user installs)
    origin: str = ""          # "user" | "system" | "sorcery" — whose env this is

    def as_dict(self) -> dict[str, Any]:
        return self.__dict__.copy()


@dataclass
class Pkg:
    name: str
    version: str = ""
    channel: str = ""
    build: str = ""
    extra: dict[str, Any] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        d = {"name": self.name, "version": self.version,
             "channel": self.channel, "build": self.build}
        d.update(self.extra)
        return d


def _runuser() -> str | None:
    """runuser lives in /usr/sbin — service PATHs often exclude sbin dirs,
    so probe both."""
    return shutil.which("runuser") or (
        "/usr/sbin/runuser" if os.access("/usr/sbin/runuser", os.X_OK) else None)


def demote(argv: list[str], runas: str | None) -> list[str]:
    """Wrap argv to run as an OS user — `runuser -u` keeps our scrubbed
    env but switches uid/gid, so writes land user-owned. `env HOME=…`
    inside the wrap gives conda/mamba the right per-user state dir
    (~/.conda, repodata cache) instead of the backend's /root.

    Privilege: euid 0 invokes runuser directly; an unprivileged backend
    goes through `sudo -n` — the deployment grants the service account
    NOPASSWD sudo (helper installs document this). No sudo → argv runs
    undemoted as before."""
    runuser = _runuser()
    if not runas or runuser is None:
        return argv
    import pwd
    try:
        home = pwd.getpwnam(runas).pw_dir
    except KeyError:
        home = os.path.expanduser(f"~{runas}")
    wrap = [runuser, "-u", runas, "--", "env",
            f"HOME={home}", f"USER={runas}", f"LOGNAME={runas}", *argv]
    # geteuid is Unix-only; when present, root skips sudo — same as
    # before. Platforms without it fall through to the sudo / raw path.
    geteuid = getattr(os, "geteuid", None)
    if geteuid is not None and geteuid() == 0:
        return wrap
    if shutil.which("sudo"):
        return ["sudo", "-n", *wrap]
    return argv


async def run_cmd(argv: list[str], timeout: float = CMD_TIMEOUT,
                  runas: str | None = None) -> tuple[int, str, str]:
    """Bounded subprocess for read ops. Same env scrub as elsewhere —
    never leak the backend's LD_*/conda vars into a package manager.
    `runas` demotes to the owning OS user — required for envs living in
    their home (repodata caches would otherwise land root-owned)."""
    argv = demote(argv, runas)
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("LD_", "CONDA_", "PYTHONPATH", "VIRTUAL_ENV"))}
    try:
        proc = await asyncio.create_subprocess_exec(
            *argv,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env,
        )
        out, err = await asyncio.wait_for(proc.communicate(), timeout)
        return proc.returncode or 0, out.decode(errors="replace"), err.decode(errors="replace")
    except NotImplementedError:
        # Windows SelectorEventLoop (uvicorn --reload) can't spawn — thread it
        def _run() -> tuple[int, str, str]:
            r = subprocess.run(
                argv, capture_output=True, env=env, timeout=timeout)
            return (r.returncode or 0,
                    r.stdout.decode(errors="replace"),
                    r.stderr.decode(errors="replace"))
        try:
            return await asyncio.to_thread(_run)
        except subprocess.TimeoutExpired:
            return -1, "", "timed out"
        except FileNotFoundError:
            return -1, "", f"executable not found: {argv[0]}"
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return -1, "", "timed out"
    except FileNotFoundError:
        return -1, "", f"executable not found: {argv[0]}"


class PackageManager:
    id = "base"
    label = "base"
    actions: tuple[str, ...] = ()  # install/remove/create-env/remove-env

    @staticmethod
    def available() -> bool:
        raise NotImplementedError

    async def envs(self) -> list[Env]:
        return []

    async def installed(self, env: Env) -> list[Pkg]:
        return []

    async def search(self, env: Env, query: str) -> list[Pkg]:
        return []

    def argv(self, action: str, env: Env, packages: list[str], channel: str | None) -> list[str]:
        raise NotImplementedError(f"{self.id} doesn't support {action}")


# ---------------------------------------------------------------- conda

# dirs probed for a conda/mamba-family exe under a user's $HOME —
# covers miniconda/anaconda/miniforge/mambaforge and pip-installed
# micromamba-style layouts that ship a `conda` shim
_USER_CONDA_DIRS = (
    "miniconda3", "anaconda3", "miniforge3", "mambaforge",
    ".miniconda3", ".anaconda3", "conda", ".conda/conda",
)
_USER_CONDA_BINS = (
    ".local/bin/conda", "bin/conda", ".local/bin/mamba", "bin/mamba",
)


def _conda_candidate_ok(path: str) -> bool:
    if not os.path.isfile(path):
        return False
    # Windows: os.access(X_OK) is unreliable for .exe/.bat; existence is enough
    if os.name == "nt" and path.lower().endswith((".exe", ".bat", ".cmd")):
        return True
    return os.access(path, os.X_OK)


def find_conda_exes(home: str | None) -> list[str]:
    """Ordered list of conda-family executables visible to a user:
    installs under their $HOME first (theirs), then PATH, then
    system-wide prefixes. Realpath-deduped — PATH conda often IS the
    home install."""
    exes: list[str] = []
    if home:
        for d in _USER_CONDA_DIRS:
            for exe_name in ("conda", "mamba"):
                # Unix: <prefix>/bin/conda — Windows: Scripts\conda.exe
                # (+ condabin shims)
                for rel in (
                    os.path.join("bin", exe_name),
                    os.path.join("Scripts", f"{exe_name}.exe"),
                    os.path.join("condabin", f"{exe_name}.exe"),
                    os.path.join("condabin", f"{exe_name}.bat"),
                ):
                    p = os.path.join(home, d, rel)
                    if _conda_candidate_ok(p):
                        exes.append(p)
        for rel in _USER_CONDA_BINS:
            p = os.path.join(home, rel)
            if _conda_candidate_ok(p):
                exes.append(p)
    for name in ("conda", "conda.exe", "mamba", "mamba.exe"):
        found = shutil.which(name)
        if found:
            exes.append(found)
            break
    for d in ("/opt/conda/bin", "/opt/anaconda3/bin", "/opt/miniconda3/bin",
              "/opt/homebrew/anaconda3/bin", "/opt/homebrew/miniconda3/bin",
              "/usr/local/anaconda3/bin", "/usr/local/miniconda3/bin"):
        p = os.path.join(d, "conda")
        if _conda_candidate_ok(p):
            exes.append(p)
    seen, out = set(), []
    for e in exes:
        r = os.path.realpath(e)
        if r not in seen:
            seen.add(r)
            out.append(e)
    return out


def user_env_paths(home: str | None) -> list[str]:
    """~/.conda/environments.txt — conda's registry of every env prefix
    the user has ever created (any install, `-n` or `-p`)."""
    if not home:
        return []
    f = os.path.join(home, ".conda", "environments.txt")
    try:
        with open(f, encoding="utf-8", errors="replace") as fh:
            return [ln.strip() for ln in fh if ln.strip() and os.path.isdir(ln.strip())]
    except OSError:
        return []


def conda_install_label(exe: str, home: str | None) -> str:
    """Short human tag for an install — 'miniconda3' for a home install,
    'system' for /opt/conda etc."""
    if home and exe.startswith(home.rstrip("/") + "/"):
        # <home>/<install>/bin/conda → install dir name
        rel = exe[len(home.rstrip("/")) + 1:]
        return rel.split("/")[0]
    return "system"


class CondaManager(PackageManager):
    id = "conda"
    label = "conda (anaconda/miniconda)"
    actions = ("install", "remove", "create-env", "remove-env")

    def __init__(self, exe: str | None = None, runas: str | None = None,
                 label: str | None = None) -> None:
        self.exe = exe if exe is not None else (find_conda_exes(None) or [None])[0]
        self.runas = runas
        if label:
            self.label = label

    def available(self) -> bool:
        return self.exe is not None

    async def envs(self, home: str | None = None) -> list[Env]:
        rc, out, _ = await run_cmd([self.exe, "env", "list", "--json"],
                                   runas=self.runas)
        if rc != 0:
            return []
        try:
            data = json.loads(out)
        except json.JSONDecodeError:
            return []
        default_prefix = data.get("default_prefix")
        envs = []
        for p in data.get("envs", []):
            name = p.replace("\\", "/").rstrip("/").split("/")[-1] or "base"
            if name in ("anaconda3", "miniconda3", "conda") or p.endswith(("anaconda3", "miniconda3")):
                name = "base"
            envs.append(Env(id=f"conda:{name}", manager="conda", name=name,
                            path=p, is_default=p == default_prefix,
                            exe=self.exe))
        # envs the user created elsewhere (`-p` prefixes, other installs)
        # registered in their own ~/.conda/environments.txt
        known = {os.path.realpath(e.path) for e in envs}
        for p in user_env_paths(home):
            if os.path.realpath(p) in known:
                continue
            name = p.rstrip("/").split("/")[-1] or p
            envs.append(Env(id=f"conda:{name}", manager="conda", name=name,
                            path=p, exe=self.exe, origin="user"))
        return envs

    def _env_for(self, env_name: str) -> Env:
        return Env(id=f"conda:{env_name}", manager="conda", name=env_name,
                   path="", exe=self.exe)

    async def installed(self, env: Env) -> list[Pkg]:
        target = ["-p", env.path] if env.path else ["-n", env.name]
        rc, out, err = await run_cmd([self.exe, "list", *target, "--json"],
                                     runas=self.runas)
        if rc != 0:
            raise RuntimeError(err.strip() or "conda list failed")
        pkgs = []
        for p in json.loads(out or "[]"):
            pkgs.append(Pkg(name=p.get("name", ""), version=p.get("version", ""),
                            channel=p.get("channel", ""), build=p.get("build_string", "")))
        return pkgs

    async def search(self, env: Env, query: str) -> list[Pkg]:
        # One search across the user's configured channels (condarc already
        # has conda-forge/bioconda/defaults). Parallel per-channel searches
        # each load full repodata and starve each other past the timeout.
        rc, out, _ = await run_cmd([self.exe, "search", query, "--json"],
                                   timeout=240, runas=self.runas)
        if rc != 0:
            return []
        try:
            data = json.loads(out)
        except json.JSONDecodeError:
            return []
        best: dict[str, Pkg] = {}
        for name, versions in (data or {}).items():
            if not versions:
                continue
            latest = versions[-1]
            ch = latest.get("channel", "")
            if "/" in ch:  # "…/conda-forge/noarch" → "conda-forge"
                ch = ch.rstrip("/").split("/")[-2] if ch.rstrip("/").split("/")[-1] in (
                    "noarch", "linux-64", "osx-64", "osx-arm64", "win-64", "linux-aarch64") else ch.rstrip("/").split("/")[-1]
            hit = Pkg(name=name, version=latest.get("version", ""),
                      channel=ch,
                      build=latest.get("build", ""),
                      extra={"subdir": latest.get("subdir", ""),
                             "versions": len(versions)})
            cur = best.get(name)
            if cur is None or hit.version >= cur.version:
                best[name] = hit
        return sorted(best.values(), key=lambda p: p.name)[:SEARCH_LIMIT]

    def argv(self, action: str, env: Env, packages: list[str], channel: str | None) -> list[str]:
        # target by path (-p) — works for envs from ~/.conda/environments.txt
        # created under any prefix, not just this install's envs dir
        target = ["-p", env.path] if env.path else ["-n", env.name]
        if action == "install":
            argv = [self.exe, "install", *target, "-y"]
            if channel:
                argv += ["-c", channel]
            return argv + packages
        if action == "remove":
            return [self.exe, "remove", *target, "-y", *packages]
        if action == "create-env":
            name = packages[0] if packages else env.name
            return [self.exe, "create", "-n", name, "-y"]
        if action == "remove-env":
            return [self.exe, "env", "remove", *target, "-y"]
        raise ValueError(action)


# ---------------------------------------------------------------- pip (venv)

VENV_BASE_NAME = ".sorcery-venvs"


def find_venvs(home: str | None, extra_bases: list[str] | None = None,
               max_results: int = 50) -> list[str]:
    """Bounded scan for python venvs in a user's home: `pyvenv.cfg` is
    the marker (every venv/virtualenv has one). Probes the usual spots
    + one project level — deliberately shallow so a huge home tree
    doesn't stall discovery."""
    if not home or not os.path.isdir(home):
        return []
    out: list[str] = []
    seen: set[str] = set()

    def add(p: str) -> None:
        if len(out) >= max_results:
            return
        rp = os.path.realpath(p)
        # conda envs ship pyvenv.cfg too — conda-meta is the discriminator
        if (rp not in seen
                and os.path.isfile(os.path.join(p, "pyvenv.cfg"))
                and os.path.isfile(os.path.join(p, "bin", "pip"))
                and not os.path.isdir(os.path.join(p, "conda-meta"))):
            seen.add(rp)
            out.append(p)

    # conventional dirs holding several venvs
    for base in (".venvs", "venvs", ".virtualenvs",
                 *(extra_bases or [])):
        b = os.path.join(home, base)
        if os.path.isdir(b):
            try:
                for name in sorted(os.listdir(b)):
                    add(os.path.join(b, name))
            except OSError:
                pass
    # ~/<project>/.venv and ~/<project>/venv — one level deep
    try:
        for name in sorted(os.listdir(home)):
            d = os.path.join(home, name)
            if not os.path.isdir(d):
                continue
            add(os.path.join(d, ".venv"))
            add(os.path.join(d, "venv"))
    except OSError:
        pass
    return out


class VenvManager(PackageManager):
    """Plain-python venvs — sorcery-owned ones under the caller's base
    dir plus whatever the scan found in the user's home."""

    id = "venv"
    label = "python venv"
    actions = ("install", "remove", "create-env", "remove-env")

    def __init__(self, base_dir: str, runas: str | None = None) -> None:
        self.base = base_dir
        self.runas = runas
        self.python = shutil.which("python3") or shutil.which("python")

    def available(self) -> bool:
        return self.python is not None

    def _pip(self, env: Env) -> str:
        return os.path.join(env.path, "bin", "pip")

    @staticmethod
    def env_at(path: str, origin: str = "user") -> Env | None:
        """Env descriptor for an arbitrary venv path — id is the parent
        dir's name since `.venv`/`venv` tell you nothing."""
        if not os.path.isfile(os.path.join(path, "bin", "pip")):
            return None
        name = os.path.basename(path.rstrip("/"))
        if name in (".venv", "venv"):
            parent = os.path.basename(os.path.dirname(path.rstrip("/")))
            name = f"{parent}/.{name.lstrip('.')}" if parent else name
        env_id = name.replace("/", "-")
        if not NAME_RE.match(env_id):
            env_id = re.sub(r"[^A-Za-z0-9._-]", "-", env_id)
        return Env(id=f"venv:{env_id}", manager="venv", name=name,
                   path=path, origin=origin)

    async def envs(self, home: str | None = None) -> list[Env]:
        out: list[Env] = []
        if os.path.isdir(self.base):
            for name in sorted(os.listdir(self.base)):
                p = os.path.join(self.base, name)
                e = self.env_at(p, origin="sorcery")
                if e:
                    e.id, e.name = f"venv:{name}", name
                    out.append(e)
        for p in find_venvs(home):
            e = self.env_at(p)
            if e:
                out.append(e)
        return out

    async def installed(self, env: Env) -> list[Pkg]:
        rc, out, err = await run_cmd([self._pip(env), "list", "--format=json"],
                                     runas=self.runas)
        if rc != 0:
            raise RuntimeError(err.strip() or "pip list failed")
        return [Pkg(name=p["name"], version=p.get("version", ""), channel="pypi")
                for p in json.loads(out or "[]")]

    async def search(self, env: Env, query: str) -> list[Pkg]:
        # PyPI has no search API anymore — exact name lookup via the JSON
        # API; the UI shows the hit plus its metadata when it exists.
        import httpx
        q = query.strip().lower()
        if not NAME_RE.match(q):
            return []
        try:
            async with httpx.AsyncClient(timeout=15) as c:
                r = await c.get(
                    f"{endpoints.resolve().pypi_url}/pypi/{q}/json")
                if r.status_code != 200:
                    return []
                d = r.json()
                info = d.get("info", {})
                return [Pkg(name=info.get("name", q), version=info.get("version", ""),
                            channel="pypi",
                            extra={"summary": info.get("summary", ""),
                                   "versions": len(d.get("releases", {}))})]
        except Exception:
            return []

    def argv(self, action: str, env: Env, packages: list[str], channel: str | None) -> list[str]:
        if action == "install":
            return [self._pip(env), "install", *packages]
        if action == "remove":
            return [self._pip(env), "uninstall", "-y", *packages]
        if action == "create-env":
            return [self.python, "-m", "venv", env.path]
        raise ValueError(action)


# ---------------------------------------------------------------- apt

class AptManager(PackageManager):
    id = "apt"
    label = "apt (system)"
    actions = ("install", "remove")

    def available(self) -> bool:
        return shutil.which("apt-get") is not None and shutil.which("dpkg-query") is not None

    async def envs(self) -> list[Env]:
        return [Env(id="apt:system", manager="apt", name="apt",
                    path="/", is_default=True, kind="system")]

    async def installed(self, env: Env) -> list[Pkg]:
        rc, out, err = await run_cmd(
            ["dpkg-query", "-W", "-f=${Package}\t${Version}\n"], timeout=60)
        if rc != 0:
            raise RuntimeError(err.strip() or "dpkg-query failed")
        return [Pkg(name=n, version=v, channel="apt")
                for line in out.splitlines() if (parts := line.split("\t")) and len(parts) >= 2
                for n, v in [parts]]

    async def search(self, env: Env, query: str) -> list[Pkg]:
        q = query.replace("*", "").strip()
        if not q:
            return []
        rc, out, _ = await run_cmd(["apt-cache", "search", "--names-only", q])
        if rc != 0:
            return []
        pkgs = []
        for line in out.splitlines():
            if " - " in line:
                name, desc = line.split(" - ", 1)
                pkgs.append(Pkg(name=name.strip(), channel="apt",
                                extra={"summary": desc.strip()}))
        ql = q.lower()
        pkgs.sort(key=lambda p: (0 if p.name == ql else 1 if p.name.startswith(ql)
                                 else 2 if ql in p.name else 3, p.name))
        return pkgs[:SEARCH_LIMIT]

    def argv(self, action: str, env: Env, packages: list[str], channel: str | None) -> list[str]:
        geteuid = getattr(os, "geteuid", None)
        sudo = [] if (geteuid is not None and geteuid() == 0) else ["sudo", "-n"]
        if action == "install":
            return [*sudo, "apt-get", "install", "-y", *packages]
        if action == "remove":
            return [*sudo, "apt-get", "remove", "-y", *packages]
        raise ValueError(action)


# ---------------------------------------------------------------- brew (macOS)

class BrewManager(PackageManager):
    id = "brew"
    label = "homebrew (system)"
    actions = ("install", "remove")

    def available(self) -> bool:
        return shutil.which("brew") is not None

    async def envs(self) -> list[Env]:
        return [Env(id="brew:system", manager="brew", name="brew",
                    path=shutil.which("brew") or "", is_default=True, kind="system")]

    async def installed(self, env: Env) -> list[Pkg]:
        rc, out, err = await run_cmd(["brew", "list", "--versions"])
        if rc != 0:
            raise RuntimeError(err.strip() or "brew list failed")
        return [Pkg(name=p[0], version=" ".join(p[1:]), channel="brew")
                for line in out.splitlines() if (p := line.split())]

    async def search(self, env: Env, query: str) -> list[Pkg]:
        q = query.replace("*", "").strip()
        if not q:
            return []
        rc, out, _ = await run_cmd(["brew", "search", q])
        if rc != 0:
            return []
        return [Pkg(name=line.strip(), channel="brew")
                for line in out.splitlines() if line.strip()][:SEARCH_LIMIT]

    def argv(self, action: str, env: Env, packages: list[str], channel: str | None) -> list[str]:
        if action == "install":
            return ["brew", "install", *packages]
        if action == "remove":
            return ["brew", "uninstall", *packages]
        raise ValueError(action)
