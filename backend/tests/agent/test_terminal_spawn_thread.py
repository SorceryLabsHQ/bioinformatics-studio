# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""terminal_op from an agent worker thread — the bug: tools dispatch on
`asyncio.to_thread`, where `asyncio.get_running_loop()` raises, so
spawn used to die with RuntimeError. Now the service marshals
fork+add_reader onto the app loop captured at construction.

The test must READ real output — a session that spawned but registered
its reader on the wrong (or no) loop would hang forever waiting.
"""

import asyncio
import threading
import time

import pytest

from app.agent.tools import dispatch
from app.routes.terminal.service import TerminalService


@pytest.fixture()
def term_loop():
    """A real running loop on its own thread — stands in for the app
    loop the service captures in lifespan."""
    loop = asyncio.new_event_loop()
    t = threading.Thread(target=loop.run_forever, daemon=True,
                         name="test-app-loop")
    t.start()
    yield loop
    loop.call_soon_threadsafe(loop.stop)
    t.join(timeout=2)


def _call_in_thread(fn, timeout=15):
    out = {}

    def work():
        try:
            out["r"] = fn()
        except Exception as e:
            out["e"] = e
    th = threading.Thread(target=work, daemon=True)
    th.start()
    th.join(timeout)
    assert not th.is_alive(), "worker thread hung"
    if "e" in out:
        raise out["e"]
    return out["r"]


def test_spawn_write_read_from_worker_thread(ctx, term_loop):
    term = TerminalService(loop=term_loop)
    ctx.terminal = term
    try:
        r = _call_in_thread(lambda: dispatch(
            ctx, "terminal_op", {"action": "spawn",
                                 "payload": {"rows": 24, "cols": 80}}))
        assert r["ok"], r
        sid = r["result"]["session"]
        assert r["result"]["alive"]
        # the reader must be on the APP loop, not the worker's
        sess = term.sessions[sid]
        assert sess.loop is term_loop

        _call_in_thread(lambda: dispatch(ctx, "terminal_op", {
            "action": "write", "session": sid,
            "payload": {"text": "echo sorcery_eval_marker",
                        "submit": True}}))

        deadline = time.monotonic() + 10
        seen = ""
        while time.monotonic() < deadline and "sorcery_eval_marker" \
                not in seen:
            r = _call_in_thread(lambda: dispatch(ctx, "terminal_op", {
                "action": "read", "session": sid,
                "payload": {"lines": 50}}))
            seen = r["result"]["scrollback"]
            time.sleep(0.2)
        assert "sorcery_eval_marker" in seen, \
            "PTY reader never produced output — wrong loop?"

        r = _call_in_thread(lambda: dispatch(ctx, "terminal_op", {
            "action": "kill", "session": sid}))
        assert r["ok"]
        time.sleep(0.3)
        assert sid not in term.sessions
    finally:
        term.shutdown()
