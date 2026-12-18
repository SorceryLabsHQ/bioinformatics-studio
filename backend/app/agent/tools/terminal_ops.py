# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""terminal_op — PTY sessions through TerminalService.

The agent's shells are tagged owner=agent:<session> so they coexist
with user shells in the same service without collision, and kill is
scope-checked. `write` is the stage/exec split: payload.submit=true
sends the newline; without it the text sits at the prompt for a human
Enter — same contract as studio_control's stage op.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
import uuid
from typing import Any

from ...hub.spawn import demote_exec
from .base import ToolContext, ToolError, err, ok, register, require

READBACK_LINES = 50
READBACK_MAX = 200          # hard ceiling — a 500-line read ate a turn
READBACK_CHARS = 8000       # …and so does one enormous line
_RUN_MAX_TIMEOUT = 300.0    # a probe, not a batch runner
_RUN_TAIL = 8000            # chars kept from each stream
_IS_WIN = sys.platform == "win32"


# Env whitelist for one-shot commands — the backend process env carries
# deployment secrets (SORCERY_GW_API_KEY, ZAI_API_KEY, SORCERY_INGEST_KEY,
# OAuth tokens). Output lands in the persisted transcript where later
# model/web actions can exfiltrate it, so the child NEVER inherits
# os.environ wholesale: only non-secret session shaping passes through.
_ENV_PASSTHROUGH = (
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL",
    "LC_CTYPE", "TZ", "TMPDIR", "TERM", "COLORTERM",
    # Windows process lookup needs these; still non-secret
    "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT",
    "USERNAME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA",
    "LOCALAPPDATA", "TEMP", "TMP", "NUMBER_OF_PROCESSORS",
)


def _run_argv(cmd: str) -> list[str]:
    """Host shell wrapper for `terminal_op run`. Unix keeps /bin/sh -c;
    Windows uses COMSPEC (cmd.exe) so PowerShell/cmd/builtin probes work
    without requiring a POSIX sh on PATH."""
    if _IS_WIN:
        comspec = (
            os.environ.get("COMSPEC")
            or shutil.which("cmd.exe")
            or r"C:\Windows\System32\cmd.exe"
        )
        return [comspec, "/d", "/c", cmd]
    return ["/bin/sh", "-c", cmd]


def _run_env(ctx: ToolContext) -> dict[str, str]:
    """Minimal env for `terminal_op run` — whitelist only, never the
    backend's secret-bearing variables. A bound OS user's passwd entry
    shapes HOME/USER/SHELL even when the backend account differs."""
    env = {k: v for k, v in os.environ.items()
           if k in _ENV_PASSTHROUGH and v is not None}
    if "PATH" not in env:
        env["PATH"] = (
            os.environ.get("PATH")
            or (
                r"C:\Windows\System32;C:\Windows;C:\Windows\System32\WindowsPowerShell\v1.0"
                if _IS_WIN
                else "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
            )
        )
    env.setdefault("TERM", "xterm-256color")
    env.setdefault("LANG", "C.UTF-8")
    if ctx.os_username and not _IS_WIN:
        try:
            import pwd
            pw = pwd.getpwnam(ctx.os_username)
            env["HOME"] = pw.pw_dir
            env["USER"] = pw.pw_name
            env["LOGNAME"] = pw.pw_name
            env["SHELL"] = pw.pw_shell or "/bin/sh"
        except KeyError:
            pass
    elif ctx.home_dir:
        env["HOME"] = str(ctx.home_dir)
        if _IS_WIN:
            env.setdefault("USERPROFILE", str(ctx.home_dir))
    return env


def _tail(data: Any) -> str:
    if isinstance(data, bytes):
        text = data.decode("utf-8", "replace")
    else:
        text = str(data or "")
    return text if len(text) <= _RUN_TAIL else "…" + text[-_RUN_TAIL:]


def _default_cwd(ctx: ToolContext) -> str | None:
    """Where an agent shell starts when it names no folder: the first
    workspace root (what 'here' means to the user) — NOT the studio's
    own backend directory, where globs find the app's fixtures."""
    try:
        for f in ctx.workspaces.list():
            if not getattr(f, "missing", False):
                return str(f.path)
    except Exception:
        pass
    return None


def _term(ctx: ToolContext):
    return require(ctx, "terminal", "terminal service")


def _owner(ctx: ToolContext) -> str:
    return f"agent:{ctx.session_id or ctx.user_id}"


def _get(ctx: ToolContext, sid: str, autospawn: bool = False):
    sess = _term(ctx).sessions.get(sid)
    if sess is None:
        if autospawn:
            sid = sid or f"agent-{uuid.uuid4().hex[:8]}"
            return _term(ctx).get_or_create(
                sid, rows=24, cols=80, cwd=_default_cwd(ctx),
                owner=_owner(ctx), runas=ctx.os_username,
                tmux=False)
        raise ToolError("not_found",
                        f"no terminal session '{sid}' — spawn it first")
    if sess.owner not in (None, _owner(ctx)):
        raise PermissionError(
            f"terminal '{sid}' belongs to {sess.owner}")
    return sess


def _scrollback(sess: Any, lines: int) -> str:
    data = b"".join(sess.scrollback)
    all_lines = data.splitlines()
    tail = all_lines[-lines:]
    text = b"\n".join(tail).decode("utf-8", "replace")
    if len(text) > READBACK_CHARS:
        text = "…" + text[-READBACK_CHARS:]
    omitted = len(all_lines) - len(tail)
    if omitted > 0:
        text = (f"[{omitted} earlier line(s) omitted — read with a "
                f"larger payload.lines (max {READBACK_MAX}) or redirect "
                f"output to a file]\n") + text
    return text


def terminal_op(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    action = str(args.get("action") or "")
    term = _term(ctx)
    payload = args.get("payload") or {}
    sid = str(args.get("session") or "")

    if action == "spawn":
        sid = sid or f"agent-{uuid.uuid4().hex[:8]}"
        sess = term.get_or_create(
            sid,
            rows=int(payload.get("rows", 24)),
            cols=int(payload.get("cols", 80)),
            cwd=payload.get("cwd") or _default_cwd(ctx),
            owner=_owner(ctx),
            # same OS boundary as interactive user shells — a bound
            # server user never gives the agent backend-uid authority
            runas=ctx.os_username,
            tmux=bool(payload.get("tmux")),
        )
        return ok({"session": sid, "alive": sess.alive, "pid": sess.pid,
                   "cwd": str(getattr(sess, "cwd", "") or "")})

    if action == "list":
        # the agent only sees its own shells (and unowned ones, same
        # rule _get enforces) — user shells are not its business
        mine = [
            {"id": s["id"], "alive": s["alive"], "pid": s["pid"]}
            for s in term.list()
            if s.get("owner") in (None, _owner(ctx))
        ]
        return ok(mine)

    if action == "read":
        sess = _get(ctx, sid, autospawn=True)
        lines = max(1, min(int(payload.get("lines", READBACK_LINES)),
                           READBACK_MAX))
        return ok({"session": sid or sess.id, "alive": sess.alive,
                   "scrollback": _scrollback(sess, lines)})

    if action == "write":
        sess = _get(ctx, sid, autospawn=True)
        text = payload.get("text")
        if text is None:
            raise ToolError("bad_args", "write needs payload.text")
        data = str(text).encode()
        if payload.get("submit"):
            data += b"\n"
        sess.write(data)
        return ok({"session": sess.id, "sent": len(data),
                   "submitted": bool(payload.get("submit"))})

    if action == "resize":
        sess = _get(ctx, sid)
        sess.resize(int(payload.get("rows", sess.rows)),
                    int(payload.get("cols", sess.cols)))
        return ok({"session": sid, "rows": sess.rows, "cols": sess.cols})

    if action == "kill":
        _get(ctx, sid)
        term.kill(sid)
        return ok({"killed": sid})

    if action == "run":
        # a bounded one-shot command — exit code + output tails come
        # back in the RESULT, so probes (head, file, gzip -t, ls, wc)
        # take one call instead of a spawn/write/read PTY dance. Not a
        # wait primitive: long work belongs in runbooks, and `sleep`
        # here just burns the timeout.
        cmd = str(payload.get("cmd") or payload.get("command") or "")
        if not cmd.strip():
            raise ToolError("bad_args", "run needs payload.cmd")
        try:
            timeout = float(payload.get("timeout_s") or 60)
        except (TypeError, ValueError):
            timeout = 60.0
        timeout = max(1.0, min(timeout, _RUN_MAX_TIMEOUT))
        cwd = str(payload.get("cwd") or "") or _default_cwd(ctx)
        t0 = time.time()
        run_cwd = cwd or None
        run_env = _run_env(ctx)
        # Windows: shell=True so COMSPEC handles quoting (powershell
        # -Command "...", nested quotes, builtins). Unix: /bin/sh -c
        # with optional demote_exec for bound OS accounts.
        if _IS_WIN:
            popen_args: Any = cmd
            shell = True
        else:
            argv = _run_argv(cmd)
            if ctx.os_username:
                try:
                    argv = demote_exec(argv, ctx.os_username, cwd=run_cwd)
                    run_cwd = None       # env -C inside the demoted wrapper
                except PermissionError as e:
                    raise ToolError("demotion_failed", str(e)) from e
            popen_args = argv
            shell = False
        try:
            proc = subprocess.run(
                popen_args, cwd=run_cwd, capture_output=True,
                timeout=timeout, env=run_env, shell=shell)
        except subprocess.TimeoutExpired as e:
            return ok({"cmd": cmd, "timed_out": True,
                       "timeout_s": timeout,
                       "elapsed_s": round(time.time() - t0, 1),
                       "stdout_tail": _tail(e.stdout or b""),
                       "stderr_tail": _tail(e.stderr or b"")})
        except OSError as e:
            raise ToolError("op_failed", f"run failed to start: {e}")
        return ok({"cmd": cmd, "exit": proc.returncode,
                   "timed_out": False,
                   "elapsed_s": round(time.time() - t0, 1),
                   "stdout_tail": _tail(proc.stdout),
                   "stderr_tail": _tail(proc.stderr)})

    return err("unknown_action", f"terminal_op has no action '{action}'")


register("terminal_op", terminal_op, {
    "list": "read", "read": "read",
    "spawn": "mutate", "write": "mutate", "resize": "mutate",
    "run": "mutate",
    "kill": "destructive",
    "*": "mutate",
})
