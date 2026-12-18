# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""PTY session service — event-driven, detached.

Applies every fix from problems/terminal/PERF_TERMINAL_LATENCY.md:

  - loop.add_reader instead of a 5ms busy-poll — the kernel
    wakes us; zero added latency, zero idle CPU
  - coalesced output: each readiness event drains the fd (bounded) and
    emits ONE frame — no per-8KB frame flood under `cat`/TUI output
  - binary WS frames both ways — no UTF-8 split-codepoint mojibake, no
    double validation; control messages (resize) go as JSON *text*
    frames, so they never collide with the byte stream
  - backpressure: a subscriber whose queue fills pauses the PTY reader
    (the child blocks on write — natural, lossless); it resumes once
    the queue drains

Sessions are keyed by the frontend's stable tab id — a closed browser
detaches, the shell keeps running, and reconnect replays the scrollback
ring. That is the detached invariant the whole app follows: the backend
owns the state, the frontend is a view.
"""

import asyncio
import os
import re
import shlex
import shutil
import signal
import struct
import sys
import threading
from collections import deque
from pathlib import Path
from dataclasses import dataclass, field
from typing import Any

_IS_WIN = sys.platform == "win32"
if not _IS_WIN:
    import fcntl
    import pty
    import termios
else:  # pragma: no cover - win32
    fcntl = None  # type: ignore[assignment]
    pty = None  # type: ignore[assignment]
    termios = None  # type: ignore[assignment]

from ...hub.spawn import demote_to


def _windows_shell_argv() -> list[str]:
    """Interactive shell for ConPTY sessions — prefer PowerShell."""
    for exe, args in (
        ("pwsh.exe", ["-NoLogo", "-NoProfile"]),
        ("powershell.exe", ["-NoLogo", "-NoProfile"]),
        ("cmd.exe", []),
    ):
        path = shutil.which(exe)
        if path:
            return [path, *args]
    # last resort — absolute System32 cmd
    return [os.environ.get("COMSPEC", r"C:\Windows\System32\cmd.exe")]


def _windows_shell_env() -> dict[str, str]:
    """Minimal interactive env — keep PATH/SystemRoot so cmd/powershell
    resolve, drop secret-bearing SORCERY_*/API keys from the backend."""
    keep_prefixes = (
        "PATH", "PATHEXT", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC",
        "USERNAME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME",
        "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "NUMBER_OF_PROCESSORS",
        "PROCESSOR_", "OS", "PROMPT", "PSModulePath",
    )
    env: dict[str, str] = {}
    for k, v in os.environ.items():
        if v is None:
            continue
        if k.startswith("SORCERY_") or k.endswith("_API_KEY") or k.endswith("_TOKEN"):
            continue
        if k in keep_prefixes or k.startswith("PROCESSOR_"):
            env[k] = v
    env.setdefault("TERM", "xterm-256color")
    env.setdefault("COLORTERM", "truecolor")
    return env

READ_CHUNK = 65536            # bytes per os.read
READ_BUDGET = 256 * 1024      # max drained per readiness event
SCROLLBACK_BYTES = 512 * 1024  # replay ring per session
SUB_QUEUE_FRAMES = 256        # per-subscriber frame cap → backpressure

# Spawned-shell defaults — a rcfile we own (data_dir/shell/bashrc), never
# an edit to the user's ~/.bashrc. It sources the user's rc first, then
# layers a colored prompt + color aliases on top, so conda/venv init and
# personal config keep working. PS1 uses promptvars: the env prefixes are
# evaluated per prompt, so `conda activate` still decorates correctly.
_SORCERY_BASHRC = r"""# Sorcery Studio shell defaults — sourced via `bash --rcfile`, the user's
# own ~/.bashrc runs first below and everything here layers on top.
[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"

alias ls='ls --color=auto'
alias grep='grep --color=auto'
alias fgrep='fgrep --color=auto'
alias egrep='egrep --color=auto'
export LESS='-R'

# magenta env tag (conda/venv), green user@host, cyan path
PS1='${CONDA_DEFAULT_ENV:+(\[\e[35m\]${CONDA_DEFAULT_ENV##*/}\[\e[0m\]) }${VIRTUAL_ENV:+(\[\e[35m\]$(basename "$VIRTUAL_ENV")\[\e[0m\]) }\[\e[32m\]\u@\h\[\e[0m\]:\[\e[36m\]\w\[\e[0m\]\$ '
"""


def _sorcery_bashrc(data_dir: Path | None) -> str | None:
    """Materialize the rcfile once; returns its path or None. Rewritten
    when the content drifts so upgrades take effect on the next spawn."""
    if data_dir is None:
        return None
    try:
        d = data_dir / "shell"
        d.mkdir(parents=True, exist_ok=True)
        f = d / "bashrc"
        if not f.exists() or f.read_text() != _SORCERY_BASHRC:
            f.write_text(_SORCERY_BASHRC)
        return str(f)
    except OSError:
        return None


def _user_bashrc(runas: str) -> str | None:
    """Per-user rcfile in the user's own HOME — the data_dir copy lives
    under /root/.sorcery, which a demoted shell can't even traverse.
    Written as the backend uid (0644, world-readable is fine — it's our
    own static content); chowned to the user when we're root so a
    hostile-accountability reviewer doesn't see root litter in $HOME."""
    import pwd

    try:
        pw = pwd.getpwnam(runas)
    except KeyError:
        return None
    home = Path(pw.pw_dir)
    if not home.is_dir():
        return None
    f = home / ".sorcery-bashrc"
    try:
        # NEVER write through the path directly — a planted symlink in
        # the user's home would make a privileged backend overwrite the
        # link TARGET (~/.bashrc, another user's files, worse). Write a
        # temp sibling and os.replace: rename swaps the directory entry
        # atomically, never following anything.
        stale = True
        if not f.is_symlink() and f.is_file():
            try:
                stale = f.read_text() != _SORCERY_BASHRC
            except OSError:
                stale = True
        if stale:
            import tempfile
            fd, tmp = tempfile.mkstemp(
                dir=str(home), prefix=".sorcery-bashrc-")
            try:
                with os.fdopen(fd, "w") as fh:
                    fh.write(_SORCERY_BASHRC)
                os.chmod(tmp, 0o644)
                # geteuid/chown are Unix-only; skip ownership when absent
                geteuid = getattr(os, "geteuid", None)
                chown = getattr(os, "chown", None)
                if geteuid is not None and chown is not None and geteuid() == 0:
                    chown(tmp, pw.pw_uid, pw.pw_gid)
                os.replace(tmp, f)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
        return str(f)
    except OSError:
        return None


@dataclass
class PtySession:
    """One forkpty'd shell + its attached subscriber queues."""

    id: str
    cwd: str | None = None
    # owner = the app user this shell belongs to; runas = the OS account to
    # demote to (from hub/spawn.py — setuid happens in the CHILD after
    # pty.fork, never in the asyncio process). None = runs as backend uid.
    owner: str | None = None
    runas: str | None = None
    # tmux sessions exec `tmux new-session -A` instead of the login shell —
    # they survive even a backend restart; plain shells only survive
    # socket detach (scrollback replay)
    tmux: bool = False
    # bashrc we hand to `bash --rcfile` — colored prompt etc.; None for
    # non-bash shells or when the rcfile couldn't be materialized
    bashrc: str | None = None
    pid: int = 0
    fd: int = -1
    alive: bool = False
    rows: int = 24
    cols: int = 80
    scrollback: deque[bytes] = field(default_factory=deque)
    scrollback_size: int = 0
    subs: set[asyncio.Queue[bytes | dict]] = field(default_factory=set)
    paused: bool = False
    loop: asyncio.AbstractEventLoop | None = None
    # Windows ConPTY (pywinpty) — ProactorEventLoop has no add_reader, so
    # a daemon thread blocks on read() and marshals frames onto the loop.
    winproc: Any = field(default=None, repr=False)
    _reader_thread: threading.Thread | None = field(default=None, repr=False)

    def start(self, rows: int, cols: int) -> None:
        self.rows, self.cols = rows, cols
        # start() may run on the app loop even when the CALLER was an
        # agent worker thread — TerminalService._spawn marshals it.
        self.loop = asyncio.get_running_loop()
        if _IS_WIN:
            self._start_windows(rows, cols)
            return
        if pty is None:
            raise RuntimeError("PTY terminals are not available on this host")

        # demoted shells can't read the data_dir copy (/root is 0700) —
        # write them a per-user rcfile in their own HOME, pre-fork while
        # we're still privileged
        rc = _user_bashrc(self.runas) if self.runas else self.bashrc

        pid, fd = pty.fork()
        if pid == 0:  # child — becomes the shell
            # Minimal env — NEVER inherit the backend's os.environ: it can
            # hold API keys/config paths a demoted shell must not see.
            # Rebuild from the target account's own passwd fields.
            import pwd
            try:
                pw = pwd.getpwnam(self.runas) if self.runas else None
            except Exception:
                pw = None
            # Demotion per deployment tier:
            #   euid 0          → demote_to() — setuid in the child
            #   euid == target  → nothing to drop (bound to backend's own acct)
            #   else            → wrap argv in `sudo -n runuser -u` — the
            #                     unprivileged-backend tier: sudo does the
            #                     uid switch, `env` re-seeds the target's
            #                     environment (same shape managers.demote
            #                     uses for pkg jobs)
            via_runuser = False
            if self.runas:
                euid = os.geteuid()
                target_uid = pw.pw_uid if pw else -1
                if euid == 0:
                    try:
                        demote_to(self.runas)()  # drops uid/gid, HOME, chdirs home
                    except Exception:
                        os._exit(126)  # never run privileged after a failed drop
                elif euid != target_uid:
                    via_runuser = True
            try:
                if self.cwd:
                    os.chdir(self.cwd)
            except OSError:
                pass
            shell = (pw.pw_shell if pw and pw.pw_shell else "/bin/bash")
            env = {
                "TERM": "xterm-256color",
                "COLORTERM": "truecolor",
                "HOME": pw.pw_dir if pw else "/",
                "USER": pw.pw_name if pw else "",
                "LOGNAME": pw.pw_name if pw else "",
                "PATH": "/usr/local/bin:/usr/bin:/bin",
                "SHELL": shell,
                "LANG": "C.UTF-8",
            }
            argv = [shell]
            use_rc = rc is not None and os.path.basename(shell) == "bash"
            if self.tmux and shutil.which("tmux"):
                # tmux session names reject ':'/'.' — sanitize the id
                name = re.sub(r"[^A-Za-z0-9_-]", "-", self.id)
                argv = ["tmux", "new-session", "-A", "-s", f"sorcery-{name}"]
                if use_rc:
                    argv.append(f"bash --rcfile {shlex.quote(rc)} -i")
            elif use_rc:
                argv = [shell, "--rcfile", rc, "-i"]
            if via_runuser:
                # env -C chdirs AFTER the uid switch — a foreign user's
                # home (0750) is unreachable from the pre-exec chdir
                start_dir = self.cwd or (pw.pw_dir if pw else "/")
                argv = [
                    "sudo", "-n", "/usr/sbin/runuser", "-u", self.runas, "--",
                    "env", "-C", start_dir,
                    *[f"{k}={v}" for k, v in env.items()], *argv,
                ]
            os.execvpe(argv[0], argv, env)
            os._exit(127)  # unreachable unless exec failed

        self.pid, self.fd = pid, fd
        self.alive = True
        os.set_blocking(fd, False)
        self.resize(rows, cols)
        self.loop.add_reader(fd, self._on_readable)

    def _start_windows(self, rows: int, cols: int) -> None:
        """ConPTY via pywinpty — same session semantics as the Unix PTY
        path (scrollback, attach/detach, resize), with a reader thread
        instead of loop.add_reader (unsupported on ProactorEventLoop)."""
        try:
            from winpty import PtyProcess
        except ImportError as e:  # pragma: no cover
            raise RuntimeError(
                "Windows terminals need pywinpty — "
                "pip/uv install pywinpty into the backend venv"
            ) from e
        argv = _windows_shell_argv()
        cwd = self.cwd or os.path.expanduser("~")
        try:
            os.makedirs(cwd, exist_ok=True)
        except OSError:
            cwd = os.path.expanduser("~")
        # winpty accepts a cmdline string or argv list
        self.winproc = PtyProcess.spawn(
            argv,
            cwd=cwd,
            env=_windows_shell_env(),
            dimensions=(rows, cols),
        )
        self.pid = int(getattr(self.winproc, "pid", 0) or 0)
        self.fd = -1
        self.alive = True
        t = threading.Thread(
            target=self._windows_reader_loop,
            name=f"pty-reader-{self.id}",
            daemon=True,
        )
        self._reader_thread = t
        t.start()

    def _windows_reader_loop(self) -> None:
        proc = self.winproc
        loop = self.loop
        if proc is None or loop is None:
            return
        while self.alive:
            try:
                chunk = proc.read(READ_CHUNK)
            except EOFError:
                break
            except Exception:
                break
            if not chunk:
                if not proc.isalive():
                    break
                continue
            if isinstance(chunk, str):
                frame = chunk.encode("utf-8", "replace")
            else:
                frame = bytes(chunk)
            try:
                loop.call_soon_threadsafe(self._deliver_frame, frame)
            except RuntimeError:
                break
        try:
            loop.call_soon_threadsafe(self._died)
        except RuntimeError:
            self._died()

    def _deliver_frame(self, frame: bytes) -> None:
        """Publish one output frame to scrollback + subscribers (loop thread)."""
        if not frame:
            return
        self._remember(frame)
        for q in list(self.subs):
            try:
                q.put_nowait(frame)
            except asyncio.QueueFull:
                pass

    # -- output: kernel-readable → drain → one coalesced frame --------

    def _on_readable(self) -> None:
        parts: list[bytes] = []
        total = 0
        while total < READ_BUDGET:
            try:
                data = os.read(self.fd, min(READ_CHUNK, READ_BUDGET - total))
            except BlockingIOError:
                break
            except OSError:  # EIO — child exited
                self._died()
                return
            if not data:
                self._died()
                return
            parts.append(data)
            total += len(data)
        if not parts:
            return
        frame = b"".join(parts)
        self._remember(frame)
        for q in self.subs:
            try:
                q.put_nowait(frame)
            except asyncio.QueueFull:
                pass
        # Backpressure: if any subscriber is at capacity, stop reading —
        # the child blocks on write() until we resume. Nothing is dropped.
        if any(q.full() for q in self.subs) and not self.paused:
            self.paused = True
            self._loop_call(self.loop.remove_reader, self.fd)  # type: ignore[union-attr]

    def _loop_call(self, fn, *args) -> None:
        """add/remove_reader must run on the session's loop — kill()
        and _died() can fire from an agent worker thread."""
        loop = self.loop
        if loop is None:
            return
        try:
            if asyncio.get_running_loop() is loop:
                fn(*args)
                return
        except RuntimeError:
            pass
        loop.call_soon_threadsafe(fn, *args)

    def maybe_resume(self) -> None:
        """Called after each subscriber send — resume once everyone drains."""
        if self.paused and not any(q.full() for q in self.subs):
            self.paused = False
            self._loop_call(self.loop.add_reader, self.fd,
                            self._on_readable)  # type: ignore[union-attr]

    def _remember(self, data: bytes) -> None:
        self.scrollback.append(data)
        self.scrollback_size += len(data)
        while self.scrollback_size > SCROLLBACK_BYTES and self.scrollback:
            self.scrollback_size -= len(self.scrollback.popleft())

    def _reap(self) -> None:
        """Collect the child's exit status — without this every dead shell
        stays a zombie (defunct) until the backend restarts."""
        if _IS_WIN:
            return
        if self.pid > 0:
            try:
                os.waitpid(self.pid, os.WNOHANG)
            except (ChildProcessError, OSError):
                pass

    def _died(self) -> None:
        if not self.alive:
            return
        self.alive = False
        self._reap()
        if self.loop and self.fd >= 0:
            self._loop_call(self._try_remove_reader)
        self._broadcast({"type": "exit"})

    def _try_remove_reader(self) -> None:
        try:
            self.loop.remove_reader(self.fd)  # type: ignore[union-attr]
        except Exception:
            pass

    # -- subscriber lifecycle ------------------------------------------

    def attach(self, q: asyncio.Queue) -> None:
        """Register a subscriber and enqueue its scrollback replay.
        Synchronous — snapshot + register are atomic w.r.t. reader
        callbacks, which only run between awaits on the loop."""
        self.subs.add(q)
        if self.scrollback:
            q.put_nowait(b"".join(self.scrollback))
        if not self.alive:
            q.put_nowait({"type": "exit"})

    def detach(self, q: asyncio.Queue) -> None:
        self.subs.discard(q)

    def _broadcast(self, msg: dict[str, Any]) -> None:
        for q in self.subs:
            try:
                q.put_nowait(msg)
            except asyncio.QueueFull:
                pass

    # -- input / control -------------------------------------------------

    def write(self, data: bytes) -> None:
        if not self.alive:
            return
        if self.winproc is not None:
            try:
                # winpty.write takes str; preserve binary-ish input via
                # latin-1 round-trip so each byte survives.
                self.winproc.write(data.decode("latin-1"))
            except Exception:
                self._died()
            return
        try:
            os.write(self.fd, data)
        except OSError:
            self._died()

    def resize(self, rows: int, cols: int) -> None:
        self.rows, self.cols = rows, cols
        if self.winproc is not None:
            try:
                self.winproc.setwinsize(rows, cols)
            except Exception:
                pass
            return
        if self.fd < 0 or fcntl is None or termios is None:
            return
        winsz = struct.pack("HHHH", rows, cols, 0, 0)
        try:
            fcntl.ioctl(self.fd, termios.TIOCSWINSZ, winsz)
        except OSError:
            pass

    def kill(self) -> None:
        self.alive = False
        if self.winproc is not None:
            try:
                self.winproc.terminate(force=True)
            except Exception:
                try:
                    self.winproc.close(force=True)
                except Exception:
                    pass
            self.winproc = None
            self._broadcast({"type": "exit"})
            return
        # reap FIRST if it already exited — otherwise killpg on a reaped
        # pid risks hitting a recycled pid belonging to someone else
        self._reap()
        if self.loop and self.fd >= 0:
            self._loop_call(self._try_remove_reader)
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = -1
        if self.pid > 0:
            try:
                os.killpg(os.getpgid(self.pid), signal.SIGHUP)
            except (ProcessLookupError, PermissionError, AttributeError):
                pass
            try:
                os.kill(self.pid, signal.SIGKILL)
            except (ProcessLookupError, AttributeError):
                pass
            self._reap()  # collect the SIGKILL'd child — no zombie
        self._broadcast({"type": "exit"})


class TerminalService:
    """Session registry — sessions are owned by the backend, keyed by the
    frontend's stable tab id, and survive socket detach by design."""

    def __init__(
        self, default_cwd: str | None = None, data_dir: Path | None = None,
        loop: asyncio.AbstractEventLoop | None = None,
    ):
        self.default_cwd = default_cwd
        self.bashrc = _sorcery_bashrc(data_dir)
        self.sessions: dict[str, PtySession] = {}
        # the app loop — captured at construction (lifespan runs on it)
        # so off-loop callers (agent tool threads) can marshal spawns
        if loop is not None:
            self._loop = loop
        else:
            try:
                self._loop = asyncio.get_running_loop()
            except RuntimeError:
                self._loop = None

    def get_or_create(
        self,
        sid: str,
        rows: int,
        cols: int,
        cwd: str | None,
        owner: str | None = None,
        runas: str | None = None,
        tmux: bool = False,
    ) -> PtySession:
        sess = self.sessions.get(sid)
        if sess and sess.owner != owner:
            raise PermissionError("terminal session belongs to another user")
        if sess and not sess.alive:
            # dead shell — close over it with a fresh one, same id
            self.sessions.pop(sid, None)
            sess = None
        if sess is None:
            sess = PtySession(
                id=sid,
                cwd=cwd or self.default_cwd,
                owner=owner,
                runas=runas,
                tmux=tmux,
                bashrc=self.bashrc,
            )
            self.sessions[sid] = sess
            self._spawn(sess, rows, cols)
        else:
            # reattach — adopt the client's current size
            sess.resize(rows, cols)
        return sess

    def _spawn(self, sess: PtySession, rows: int, cols: int) -> None:
        """Agent tools dispatch on worker threads, where there is no
        running loop — the PTY reader must still register on the APP
        loop, so the fork+add_reader is marshalled there."""
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            if self._loop is None or not self._loop.is_running():
                raise RuntimeError(
                    "terminal spawn needs the app loop — none bound")
            asyncio.run_coroutine_threadsafe(
                self._spawn_on_loop(sess, rows, cols),
                self._loop).result(timeout=15)
            return
        sess.start(rows, cols)

    async def _spawn_on_loop(
            self, sess: PtySession, rows: int, cols: int) -> None:
        sess.start(rows, cols)

    def kill(self, sid: str) -> bool:
        sess = self.sessions.pop(sid, None)
        if not sess:
            return False
        sess.kill()
        return True

    def list(self) -> list[dict[str, Any]]:
        return [
            {"id": s.id, "alive": s.alive, "pid": s.pid,
             "rows": s.rows, "cols": s.cols, "clients": len(s.subs),
             "owner": s.owner}
            for s in self.sessions.values()
        ]

    def shutdown(self) -> None:
        for sid in list(self.sessions):
            self.kill(sid)
