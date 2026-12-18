# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Redirect-hop SSRF: the guard must fire BEFORE the internal request
executes, not after the bytes are already in memory."""
import socket as _socket

import httpx

from app.agent.tools import _http, dispatch


class _MockTransport:
    def __init__(self, handler):
        self.handler = handler

    def __call__(self, timeout=20.0, **_kw):
        return httpx.Client(transport=httpx.MockTransport(self.handler),
                            timeout=timeout)


def _patch(monkeypatch, handler, resolver_ip="93.184.216.34"):
    monkeypatch.setattr(_http, "new_client", _MockTransport(handler))
    monkeypatch.setattr(
        "app.agent.tools.web_ops.socket.getaddrinfo",
        lambda host, *a, **k: [
            (_socket.AF_INET, _socket.SOCK_STREAM, 6, "",
             (resolver_ip, 443))])


def test_redirect_to_internal_never_executes(ctx, monkeypatch):
    """evil.test 302s to a link-local target. Pre-fix, httpx followed the
    redirect inside the transport — the internal request fired and only
    the final-URL check stood between the bytes and the model (blind
    SSRF for state-changing internal endpoints regardless)."""
    hits = {"internal": 0}

    def handler(request):
        if str(request.url).startswith("https://evil.test/"):
            return httpx.Response(
                302, headers={"location": "http://169.254.169.254/latest"})
        hits["internal"] += 1
        return httpx.Response(200, text="metadata-secret")

    _patch(monkeypatch, handler)
    out = dispatch(ctx, "web_op",
                   {"action": "fetch", "url": "https://evil.test/x"})
    assert not out["ok"], out
    assert hits["internal"] == 0, \
        "the redirect target request must NEVER execute — validation is pre-hop"


def test_redirect_chain_public_still_works(ctx, monkeypatch):
    def handler(request):
        if str(request.url) == "https://a.test/start":
            return httpx.Response(
                302, headers={"location": "https://b.test/end"})
        return httpx.Response(200, text="final-body")

    _patch(monkeypatch, handler)
    out = dispatch(ctx, "web_op",
                   {"action": "fetch", "url": "https://a.test/start"})
    assert out["ok"], out
    assert "final-body" in out["result"]["text"]
