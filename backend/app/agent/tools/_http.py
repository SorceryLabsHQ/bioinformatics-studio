# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Shared HTTP plumbing for the open-world tools (web_op, bio_fetch).

Sync httpx.Client — dispatch already runs in a worker thread, so a
blocking GET here is bounded by the timeout, not the event loop.
`new_client` is module-level so tests inject a MockTransport instead
of touching the network; production code never stubs.

Every GET is capped (bytes + seconds) — an untrusted endpoint can't
stall a turn or blow the context on a 500MB download.
"""

from __future__ import annotations

from typing import Any

import httpx

UA = "SorceryStudio/0.1 (+sorcery-agent)"


def new_client(timeout: float = 20.0,
               accept: str = "application/json, text/*, */*"
               ) -> httpx.Client:
    return httpx.Client(
        timeout=httpx.Timeout(timeout, connect=8.0),
        follow_redirects=False,
        headers={"User-Agent": UA, "Accept": accept},
    )



import contextlib


@contextlib.contextmanager
def _request_with_redirects(c: httpx.Client, method: str, url: str,
                            validate=None, max_hops: int = 10,
                            **req_kwargs):
    """Stream a request, following redirects manually so each hop can be
    validated BEFORE it executes. `validate(url)` raises to block a hop.
    Without this, follow_redirects=True lets a public URL bounce through
    169.254.169.254 or an intranet admin panel before any post-hoc check
    on the final URL runs — blind SSRF with the request already made."""
    hops = 0
    while True:
        cm = c.stream(method, url, **req_kwargs)
        r = cm.__enter__()
        if r.status_code in (301, 302, 303, 307, 308):
            loc = r.headers.get("location")
            status = r.status_code
            cm.__exit__(None, None, None)
            if not loc:
                raise ValueError(f"HTTP {status} redirect with no location")
            hops += 1
            if hops > max_hops:
                raise ValueError(f"too many redirects (>{max_hops})")
            url = str(httpx.URL(url).join(loc))
            if validate is not None:
                validate(url)
            if status == 303 or (status in (301, 302)
                                 and method not in ("GET", "HEAD")):
                method = "GET"
                req_kwargs.pop("json", None)
            continue
        try:
            yield r
        finally:
            cm.__exit__(None, None, None)
        return


def get_text(url: str, *, timeout: float = 20.0,
             max_bytes: int = 400_000,
             accept: str | None = None,
             validate=None) -> tuple[str, dict[str, Any]]:
    """GET → (text, meta). Bounded; errors surface as ToolError-class
    ValueError so dispatch wraps them as typed envelopes."""
    meta: dict[str, Any] = {"url": url}
    kwargs = {} if accept is None else {"accept": accept}
    with new_client(timeout, **kwargs) as c:
        with _request_with_redirects(c, "GET", url, validate=validate) as r:
            meta["status"] = r.status_code
            meta["content_type"] = r.headers.get("content-type", "")
            meta["final_url"] = str(r.url)
            if r.status_code >= 400:
                raise ValueError(
                    f"HTTP {r.status_code} from {url}")
            buf = bytearray()
            for chunk in r.iter_bytes(16_384):
                buf += chunk
                if len(buf) > max_bytes:
                    meta["truncated"] = True
                    break
    return buf[:max_bytes].decode("utf-8", errors="replace"), meta


def post_json(url: str, payload: dict[str, Any], *,
              timeout: float = 20.0,
              max_bytes: int = 800_000,
              validate=None) -> tuple[Any, dict[str, Any]]:
    """POST a JSON body → (parsed-json|text, meta). The query APIs that
    only speak POST (GraphQL endpoints — gnomAD, Open Targets) need
    this; same byte/second bounds as get_json."""
    import json as _json
    meta: dict[str, Any] = {"url": url}
    with new_client(timeout, accept="application/json") as c:
        with _request_with_redirects(c, "POST", url, validate=validate,
                                     json=payload) as r:
            meta["status"] = r.status_code
            meta["content_type"] = r.headers.get("content-type", "")
            meta["final_url"] = str(r.url)
            if r.status_code >= 400:
                raise ValueError(f"HTTP {r.status_code} from {url}")
            buf = bytearray()
            for chunk in r.iter_bytes(16_384):
                buf += chunk
                if len(buf) > max_bytes:
                    meta["truncated"] = True
                    break
    text = buf[:max_bytes].decode("utf-8", errors="replace")
    try:
        return _json.loads(text), meta
    except _json.JSONDecodeError:
        meta["parse"] = "non_json"
        return text, meta


def get_json(url: str, *, timeout: float = 20.0,
             max_bytes: int = 800_000) -> tuple[Any, dict[str, Any]]:
    import json as _json
    # a multi-type Accept header 500s some REST APIs' content
    # negotiation (uniprot) — ask for exactly what we parse
    text, meta = get_text(url, timeout=timeout, max_bytes=max_bytes,
                          accept="application/json")
    try:
        return _json.loads(text), meta
    except _json.JSONDecodeError:
        meta["parse"] = "non_json"
        return text, meta
