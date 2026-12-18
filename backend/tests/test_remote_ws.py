# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Tunneled websocket channel — {t:"f"} frames carrying {"ws":...}
payloads get proxied to a real backend socket by the peer and the
backend's stream pumps back downstream. Exercises open/msg/close,
binary frames, the x-remote-fp stamp, and session-close cleanup
against a real websockets.serve echo endpoint."""

import asyncio
import base64
import json
import time

import websockets

from app.core.remote_peer import RemotePeer


def _fr(payload: dict) -> dict:
    return {"t": "f", "s": "s1",
            "d": base64.b64encode(json.dumps(payload).encode()).decode()}


def _pl(frame: dict) -> dict:
    return json.loads(base64.b64decode(frame["d"]))


class FakeRegWs:
    def __init__(self):
        self.frames: list[dict] = []

    async def send(self, raw: str) -> None:
        self.frames.append(json.loads(raw))

    def payloads(self, op: str | None = None) -> list[dict]:
        out = [_pl(f) for f in self.frames if f.get("t") == "f"]
        if op:
            out = [p for p in out if p.get("ws") == op]
        return out


async def _wait_for(fn, timeout: float = 3.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        r = fn()
        if r:
            return r
        await asyncio.sleep(0.02)
    raise AssertionError("timed out waiting for peer frame")


def test_tun_ws_roundtrip(tmp_path):
    async def run():
        seen_headers: dict = {}

        async def echo(ws):
            seen_headers.update(ws.request.headers)
            async for m in ws:
                await ws.send(m)

        async with websockets.serve(echo, "127.0.0.1", 0) as srv:
            port = srv.sockets[0].getsockname()[1]
            peer = RemotePeer(tmp_path)
            peer._base = f"http://127.0.0.1:{port}"
            peer.sessions["s1"] = {"opened_at": 1.0, "client": "c",
                                   "fp": "fp-xyz"}
            reg = FakeRegWs()

            # open — proxied, acked; a client-supplied fp header is
            # replaced with the tunnel session's real fingerprint
            await peer._request(reg, _fr({
                "ws": "open", "rid": "w1", "path": "/echo",
                "headers": {"x-remote-fp": "spoofed"}}))
            assert reg.payloads("open") == [{"ws": "open", "rid": "w1"}]
            assert seen_headers.get("x-remote-fp") == "fp-xyz"
            assert ("s1", "w1") in peer._ws_conns

            # text round-trip through the proxied socket
            await peer._request(reg, _fr(
                {"ws": "msg", "rid": "w1", "data": "hi"}))
            msgs = await _wait_for(lambda: reg.payloads("msg"))
            assert msgs[-1]["data"] == "hi"

            # binary rides "bin" (base64) both ways
            await peer._request(reg, _fr({
                "ws": "msg", "rid": "w1",
                "bin": base64.b64encode(b"\x01\x02").decode()}))
            bins = await _wait_for(
                lambda: [p for p in reg.payloads("msg") if "bin" in p])
            assert base64.b64decode(bins[-1]["bin"]) == b"\x01\x02"

            # client close → peer closes the backend socket and the
            # pump reports the close downstream
            await peer._request(reg, _fr({"ws": "close", "rid": "w1"}))
            closes = await _wait_for(lambda: reg.payloads("close"))
            assert closes[-1]["rid"] == "w1"
            assert ("s1", "w1") not in peer._ws_conns

    asyncio.run(run())


def test_tun_ws_dies_with_session(tmp_path):
    """Session close (kick/idle/link loss) drops proxied sockets and
    still tells the client each channel closed."""
    async def run():
        async def echo(ws):
            async for m in ws:
                await ws.send(m)

        async with websockets.serve(echo, "127.0.0.1", 0) as srv:
            port = srv.sockets[0].getsockname()[1]
            peer = RemotePeer(tmp_path)
            peer._base = f"http://127.0.0.1:{port}"
            peer.sessions["s1"] = {"opened_at": 1.0, "client": "c"}
            reg = FakeRegWs()

            await peer._request(reg, _fr(
                {"ws": "open", "rid": "w1", "path": "/e"}))
            assert ("s1", "w1") in peer._ws_conns

            peer._record_close("s1", "link_lost")
            await _wait_for(lambda: reg.payloads("close"))
            assert ("s1", "w1") not in peer._ws_conns

    asyncio.run(run())


def test_tun_ws_open_failure_reports_err(tmp_path):
    """Backend socket refusing → a clean {"ws":"err"} downstream, no
    half-registered channel."""
    async def run():
        async def echo(ws):  # pragma: no cover - never reached
            async for m in ws:
                await ws.send(m)

        async with websockets.serve(echo, "127.0.0.1", 0) as srv:
            # grab a port then shut the server down under it
            port = srv.sockets[0].getsockname()[1]
        peer = RemotePeer(tmp_path)
        peer._base = f"http://127.0.0.1:{port}"
        peer.sessions["s1"] = {"opened_at": 1.0, "client": "c"}
        reg = FakeRegWs()

        await peer._request(reg, _fr(
            {"ws": "open", "rid": "w1", "path": "/nope"}))
        errs = reg.payloads("err")
        assert errs and errs[0]["rid"] == "w1" and errs[0]["detail"]
        assert ("s1", "w1") not in peer._ws_conns

    asyncio.run(run())
