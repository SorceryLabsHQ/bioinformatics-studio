# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Desktop sidecar entrypoint — `python -m app` or the compiled binary.

Dispatch:
  sorcery-worker                          → run the server (desktop mode)
  sorcery-worker create-admin|…           → delegate to app.cli

Desktop server mode differs from `uvicorn app.main:app` in three ways:

  - port: SORCERY_PORT env, default 0 — the OS picks a free port; the
    chosen port is written to SORCERY_PORT_FILE (default
    <data_dir>/port) so the Electron shell can find it without scanning.
  - host: SORCERY_HOST env, default 127.0.0.1 — a desktop sidecar
    should never bind a routable interface.
  - SPA: the built frontend is served same-origin (relative /api + /ws
    paths resolve against the worker itself). Resolution:
    SORCERY_FRONTEND_DIR > <exe dir>/frontend > <repo>/frontend/dist.
"""

from __future__ import annotations

import os
import socket
import sys
from pathlib import Path

CLI_COMMANDS = {"create-admin", "reset-password", "reactivate", "has-users"}
ENV_PORT = "SORCERY_PORT"
ENV_HOST = "SORCERY_HOST"
ENV_PORT_FILE = "SORCERY_PORT_FILE"
ENV_SERVE_SPA = "SORCERY_SERVE_SPA"


def _ephemeral_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    chosen = sock.getsockname()[1]
    sock.close()
    return chosen


def _free(port: int) -> bool:
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", port))
        sock.close()
        return True
    except OSError:
        return False


DEFAULT_PORT = 8899


def _pick_port() -> int:
    # An explicit SORCERY_PORT is honored verbatim (0 = OS picks). Unset:
    # prefer the stable default — the auth token lives in localStorage,
    # which is keyed by origin; a new port every launch = re-login every
    # launch. Fall back to ephemeral only if the default is taken.
    if env := os.environ.get(ENV_PORT):
        port = int(env)
        return port if port else _ephemeral_port()
    return DEFAULT_PORT if _free(DEFAULT_PORT) else _ephemeral_port()


def _port_file() -> Path:
    if env := os.environ.get(ENV_PORT_FILE):
        return Path(env).expanduser()
    from .core.config import Config

    return Config().data_dir / "port"


def serve() -> int:
    import uvicorn

    # This entrypoint IS the desktop sidecar — mark it so server-tier
    # assumptions that don't apply to a single-user local worker (OS
    # account binding for the terminal, etc.) can relax. uvicorn
    # app.main:app under a supervisor never sets this.
    os.environ.setdefault("SORCERY_DESKTOP", "1")
    # ask app.main to mount the SPA catch-all — must be set BEFORE the
    # import below so the --reload import-string path (which bypasses
    # this instance entirely) mounts it too
    os.environ.setdefault(ENV_SERVE_SPA, "1")

    from .main import app  # noqa: F401 — importing mounts the SPA
    from .spa import frontend_dir

    if not frontend_dir():
        print("warning: no frontend build found — API only", file=sys.stderr)

    port = _pick_port()
    host = os.environ.get(ENV_HOST, "127.0.0.1")

    port_file = _port_file()
    port_file.parent.mkdir(parents=True, exist_ok=True)
    port_file.write_text(str(port), encoding="utf-8")

    if os.environ.get("SORCERY_RELOAD", "").lower() in ("1", "true", "yes"):
        # import-string target so uvicorn's reloader re-imports on
        # change — SORCERY_SERVE_SPA (set above) makes the re-imported
        # app.main:app mount the SPA itself
        uvicorn.run("app.main:app", host=host, port=port, log_level="info",
                    reload=True,
                    reload_dirs=[str(Path(__file__).resolve().parent)])
    else:
        uvicorn.run(app, host=host, port=port, log_level="info")
    return 0


def main() -> int:
    if len(sys.argv) > 1 and sys.argv[1] in CLI_COMMANDS:
        from .cli import main as cli_main

        return cli_main()
    return serve()


if __name__ == "__main__":
    raise SystemExit(main())
