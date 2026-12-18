# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Worker spawn — the privilege-drop helper for tier-1 deployments.

Per MULTI_USER_OS_ACCOUNTS: the drop happens exactly once, inside
preexec_fn between fork and exec — NEVER setuid inside a running
asyncio process (UID is process-wide; with an event loop you'd run
user B's ops as user A).

Nothing calls spawn_worker in-process today: the supervisor is the
caller when it lands. This module exists so that day is a caller,
not a rewrite — and so the demote() logic is reviewed in isolation.
"""

import os
import shutil
import subprocess
import sys
from typing import Sequence

try:
    import pwd  # Unix only — absent on Windows
except ImportError:  # pragma: no cover - win32
    pwd = None  # type: ignore[assignment]

_IS_WIN = sys.platform == "win32"


def demote_to(os_username: str):
    """Returns a preexec_fn that drops to the named OS account:
    supplementary groups first, then gid, then uid — order matters,
    you can't initgroups after losing privilege."""
    if _IS_WIN or pwd is None:
        raise NotImplementedError(
            "OS account demotion is not available on Windows")
    pw = pwd.getpwnam(os_username)

    def demote() -> None:
        # already the target uid → nothing to drop. Desktop/dev mode binds
        # the app user to the machine owner's account while the backend
        # runs unprivileged, where initgroups() EPERMs — and macOS has no
        # setresuid at all.
        if os.geteuid() != pw.pw_uid:
            os.initgroups(pw.pw_name, pw.pw_gid)
            if hasattr(os, "setresuid"):
                os.setresgid(pw.pw_gid, pw.pw_gid, pw.pw_gid)
                os.setresuid(pw.pw_uid, pw.pw_uid, pw.pw_uid)
            else:
                # macOS/BSD: called as root, setgid/setuid set real+eff+saved
                os.setgid(pw.pw_gid)
                os.setuid(pw.pw_uid)
        os.chdir(pw.pw_dir)
        os.environ["HOME"] = pw.pw_dir
        os.environ["USER"] = pw.pw_name
        os.environ["LOGNAME"] = pw.pw_name

    return demote


def spawn_worker(os_username: str, args: Sequence[str]) -> subprocess.Popen:
    """Spawn a worker process AS os_username. Caller must be root (or
    hold CAP_SETUID via a service account / systemd-run --uid)."""
    if _IS_WIN or pwd is None:
        raise NotImplementedError(
            "spawn_worker is not available on Windows")
    pw = pwd.getpwnam(os_username)
    env = {
        "HOME": pw.pw_dir,
        "USER": pw.pw_name,
        "LOGNAME": pw.pw_name,
        "PATH": "/usr/local/bin:/usr/bin:/bin",
        "SHELL": pw.pw_shell or "/bin/sh",
    }
    return subprocess.Popen(
        list(args),
        preexec_fn=demote_to(os_username),
        env=env,
        cwd=pw.pw_dir,
    )


def _runuser() -> str | None:
    """runuser lives in /usr/sbin — service PATHs often exclude sbin dirs,
    so probe both. Same probe as packages.managers._runuser."""
    return shutil.which("runuser") or (
        "/usr/sbin/runuser" if os.access("/usr/sbin/runuser", os.X_OK)
        else None)


def demote_exec(argv: Sequence[str], runas: str,
                cwd: str | None = None) -> list[str]:
    """Wrap argv so the spawned node process runs as `runas` — the
    demotion path for supervisor subprocesses on tier-1 (server)
    deployments. `env -C cwd` re-enters the workdir AFTER the uid
    switch — a path the demoted process can't traverse fails closed
    instead of running privileged.

    - euid == target uid → argv unchanged (nothing to drop; the app
      user is bound to the backend's own account)
    - euid 0 → `runuser -u` … env -C <cwd> HOME=… (runuser keeps the
      scrubbed child env — no login shell, no profile)
    - unprivileged backend → `sudo -n` front-wrap (same shape as
      packages.managers.demote — the deployment grants the service
      account NOPASSWD sudo)
    - can't demote → PermissionError. NEVER return argv unchanged on a
      multi-user host: an undemoted node runs as the backend uid and
      reads every user's data — the failure must be loud.

    Windows desktop has no uid demotion — return argv unchanged (single-
    user machine; the process already runs as the logged-in user)."""
    argv = list(argv)
    if _IS_WIN or pwd is None or not hasattr(os, "geteuid"):
        return argv
    try:
        pw = pwd.getpwnam(runas)
    except KeyError:
        raise PermissionError(
            f"cannot demote node process: no OS account {runas!r}"
        ) from None
    if os.geteuid() == pw.pw_uid:
        return argv
    envwrap = ["env"]
    if cwd:
        envwrap += ["-C", str(cwd)]
    envwrap += [f"HOME={pw.pw_dir}", f"USER={runas}", f"LOGNAME={runas}",
                *argv]
    if os.geteuid() == 0:
        if runuser := _runuser():
            return [runuser, "-u", runas, "--", *envwrap]
        if shutil.which("sudo"):
            return ["sudo", "-n", "-u", runas, "--", *envwrap]
    elif shutil.which("sudo"):
        return ["sudo", "-n", "-u", runas, "--", *envwrap]
    raise PermissionError(
        f"cannot demote node process to {runas}: backend is neither "
        "root nor has sudo")


def chown_tree(path: str, uid: int, gid: int) -> None:
    """chown -R — the run workdir/artifact tree must be writable by the
    demoted node process. Only called when the backend is privileged
    (euid 0); an unprivileged backend can't re-own files anyway.

    NEVER follow symlinks: the tree contents are written by the node
    process, which is attacker-controlled — a symlink planted before a
    retry re-chowns the tree would otherwise make root chown the
    symlink TARGET (hub.key, another user's data, /etc/passwd).
    follow_symlinks=False chowns the link itself, which is harmless —
    the link already belongs to whoever created it."""
    if _IS_WIN or not hasattr(os, "chown"):
        return
    os.chown(path, uid, gid, follow_symlinks=False)
    for root, dirs, files in os.walk(path):
        for name in dirs + files:
            os.chown(os.path.join(root, name), uid, gid,
                     follow_symlinks=False)
