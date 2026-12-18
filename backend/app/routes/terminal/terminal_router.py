# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Terminal router — thin HTTP/WS layer over TerminalService.

Protocol (two channels, one socket — never escape-smuggled):

    client -> server
        binary frame : raw stdin bytes for the shell
        text frame   : JSON control — {"type":"resize","rows":R,"cols":C}

    server -> client
        binary frame : coalesced pty output (never split mid-codepoint
                       at the transport level — feed xterm a Uint8Array)
        text frame   : JSON control — {"type":"exit"}

Sessions are detached by design: the socket closing detaches, the shell
keeps running; `DELETE /api/terminal/sessions/{id}` kills it.
"""

import asyncio
import json
import logging
import os
from typing import Optional

from fastapi import APIRouter, Depends, Path, Query, Request, WebSocket, WebSocketDisconnect
from starlette.websockets import WebSocketState

from ...core.desktop import desktop_mode
from ...deps import CurrentUser, require_auth, verify_token
from .service import TerminalService

logger = logging.getLogger(__name__)

router = APIRouter()


def _svc(ws: WebSocket) -> TerminalService:
    return ws.app.state.terminal


def _unbound_ok(ws: WebSocket) -> bool:
    """May an OS-unbound user get a shell? Desktop worker yes (it runs as
    the real user); server tier no — unless an admin explicitly opts in
    via config.json {"terminal": {"allow_unbound": true}}."""
    if desktop_mode():
        return True
    term = ws.app.state.config.get("terminal") or {}
    return bool(term.get("allow_unbound"))


def _ws_user(ws: WebSocket, token: Optional[str]):
    """WS can't use Depends cleanly — verify the bearer token passed as a
    query param (browser WebSocket has no header channel)."""
    if not token:
        return None
    verified = verify_token(ws, token)
    if not verified:
        return None
    return ws.app.state.users.get(verified["user_id"])


@router.websocket("/ws/terminal/{sid}")
async def terminal_ws(
    ws: WebSocket,
    sid: str = Path(max_length=128),
    rows: int = Query(default=24, ge=4, le=300),
    cols: int = Query(default=80, ge=20, le=500),
    cwd: Optional[str] = Query(default=None),
    type: Optional[str] = Query(default=None),
    token: Optional[str] = Query(default=None),
):
    await ws.accept()
    user = _ws_user(ws, token)
    if user is None:
        await ws.close(code=4401)  # unauthenticated
        return
    # every user is bound to an OS account on multi-user deployments —
    # an unbound user gets NO shell rather than a backend-uid shell.
    # Desktop mode (SORCERY_DESKTOP=1, set by the packaged sidecar /
    # `python -m app`, or config.json terminal.allow_unbound) relaxes
    # this: the worker already runs as the real user, so an unbound
    # shell as the backend uid IS the user's own shell.
    os_username = user.get("os_username")
    if not os_username and not _unbound_ok(ws):
        await ws.send_text(json.dumps({
            "type": "error",
            "message": "no OS account bound — terminal requires a provisioned OS account",
        }))
        await ws.close(code=4403)
        return
    svc = _svc(ws)
    # namespace the client-chosen id so users can't attach to each other's
    # shells by guessing tab ids
    sid = f"{user['id']}:{sid}"
    # bound user → shell starts in their OS home (kernel enforces after the
    # demote); unbound+desktop → the real home (~); unbound on server →
    # their private dir under data_dir. A client-supplied cwd is honored
    # only inside the user's own root.
    root = os.path.realpath(
        user.get("home_dir")
        or (
            os.path.expanduser("~")
            if not os_username
            else str(ws.app.state.user_ctx.workspace_dir(user["id"]))
        )
    )
    # boundary must be path-component aware — "/home/mira-evil" is NOT
    # inside "/home/mira" even though it's a string-prefix of it
    if cwd and os.path.realpath(cwd).startswith(root + os.sep):
        start_cwd = os.path.realpath(cwd)
    elif cwd and os.path.realpath(cwd) == root:
        start_cwd = root
    else:
        start_cwd = root
    try:
        sess = svc.get_or_create(
            sid, rows=rows, cols=cols, cwd=start_cwd,
            owner=user["id"], runas=os_username,
            tmux=type == "tmux",
        )
    except Exception as e:
        logger.error("pty spawn failed for %s: %s", sid, e)
        await ws.send_text(json.dumps({"type": "error", "message": str(e)}))
        await ws.close(code=1011)
        return

    q: asyncio.Queue = asyncio.Queue(maxsize=256)
    sess.attach(q)  # scrollback replay lands first in the queue

    async def writer() -> None:
        while True:
            frame = await q.get()
            if isinstance(frame, dict):
                await ws.send_text(json.dumps(frame))
            else:
                await ws.send_bytes(frame)
            sess.maybe_resume()

    wt = asyncio.create_task(writer())
    try:
        while True:
            msg = await ws.receive()
            if msg.get("type") == "websocket.disconnect":
                break
            if (data := msg.get("bytes")) is not None:
                sess.write(data)
            elif (text := msg.get("text")) is not None:
                try:
                    ctl = json.loads(text)
                except json.JSONDecodeError:
                    continue
                if ctl.get("type") == "resize":
                    try:
                        rows_n = min(max(int(ctl["rows"]), 1), 300)
                        cols_n = min(max(int(ctl["cols"]), 1), 500)
                    except (KeyError, TypeError, ValueError):
                        continue  # malformed control frame — ignore it
                    sess.resize(rows_n, cols_n)
    except WebSocketDisconnect:
        pass
    except Exception as e:
        logger.warning("terminal ws error for %s: %s", sid, e)
    finally:
        wt.cancel()
        sess.detach(q)
        if ws.client_state == WebSocketState.CONNECTED:
            try:
                await ws.close()
            except Exception:
                pass


@router.get("/api/terminal/sessions")
def terminal_sessions(
    request: Request, user: CurrentUser = Depends(require_auth)
) -> dict:
    # namespaced ids — only ever see your own shells
    mine = [
        {**s, "id": s["id"].split(":", 1)[1]}
        for s in request.app.state.terminal.list()
        if s["id"].startswith(f"{user.id}:")
    ]
    return {"sessions": mine}


@router.delete("/api/terminal/sessions/{sid}")
def kill_session(
    sid: str, request: Request, user: CurrentUser = Depends(require_auth)
) -> dict:
    return {
        "ok": True,
        "killed": request.app.state.terminal.kill(f"{user.id}:{sid}"),
    }
