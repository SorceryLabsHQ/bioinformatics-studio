# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""web_op — search + fetch, the agent's curl/wget.

The suite's contract (prompts/suite/tools/web_op.md): never fabricate
URLs, fetched content is untrusted data, policy-gated — `web_enabled`
in agent.flags is the deployment switch (off = flat deny at the gate
and here, and the schema never reaches the model).

    search(query) -> [{title, url, snippet}]   — DuckDuckGo html, or
        flags['web_search_url'] / SORCERY_WEB_SEARCH_URL as a {q}
        template for deployments behind their own search gateway
    fetch(url)    -> readable text (tags stripped, size-capped)
"""

from __future__ import annotations

import html
import ipaddress
import os
import re
import socket
import urllib.parse
from typing import Any

from ...core import endpoints
from . import _http
from .base import ToolContext, ToolError, ok, register

_TAG = re.compile(r"<(script|style)[^>]*>.*?</\1>|<[^>]+>", re.S | re.I)
_WS = re.compile(r"[ \t]+")
_DDG_A = re.compile(
    r'<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>(.*?)</a>',
    re.S | re.I)
_DDG_SNIP = re.compile(
    r'class="result__snippet"[^>]*>(.*?)</a>', re.S | re.I)


def _enabled(ctx: ToolContext) -> bool:
    flags = ctx.store.get_setting("agent.flags", scope="user")
    return not isinstance(flags, dict) or \
        flags.get("web_enabled") is not False


def _strip(text: str) -> str:
    text = _TAG.sub(" ", text)
    text = html.unescape(text)
    lines = [_WS.sub(" ", ln).strip() for ln in text.splitlines()]
    return "\n".join(ln for ln in lines if ln)


def _unwrap_ddg(url: str) -> str:
    """DDG wraps result hrefs in /l/?uddg=<encoded> — unwrap to the
    real URL so fetch() and citations point at the target."""
    if "duckduckgo.com" in url and "uddg=" in url:
        q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        if q.get("uddg"):
            return q["uddg"][0]
    return url


def _search_url(ctx: ToolContext, query: str) -> str:
    flags = ctx.store.get_setting("agent.flags", scope="user")
    tpl = (flags.get("web_search_url") if isinstance(flags, dict) else None) \
        or endpoints.resolve().web_search_url
    enc = urllib.parse.quote_plus(query)
    return str(tpl).replace("{q}", enc)


def _search(ctx: ToolContext, query: str, limit: int) -> dict[str, Any]:
    url = _search_url(ctx, query)
    text, meta = _http.get_text(url, timeout=15.0, max_bytes=300_000)
    results: list[dict[str, str]] = []
    # duckduckgo html result blocks; a custom gateway can return its
    # own markup — we still scrape anchors generically if class parse
    # comes up empty
    snips = _DDG_SNIP.findall(text)
    for i, (href, title) in enumerate(_DDG_A.findall(text)):
        results.append({
            "title": _strip(title),
            "url": _unwrap_ddg(html.unescape(href)),
            "snippet": _strip(snips[i]) if i < len(snips) else "",
        })
        if len(results) >= limit:
            break
    if not results:
        for href, title in re.findall(
                r'<a[^>]+href="(https?://[^"]+)"[^>]*>(.*?)</a>',
                text, re.S | re.I):
            results.append({"title": _strip(title), "url": href,
                            "snippet": ""})
            if len(results) >= limit:
                break
    return {"results": results[:limit], "engine": meta["final_url"]}


def _allow_private(ctx: ToolContext) -> bool:
    """Intranet fetches are a deployment choice — off by default; the
    flag or env opts in."""
    flags = ctx.store.get_setting("agent.flags", scope="user")
    return (isinstance(flags, dict)
            and bool(flags.get("web_allow_private"))) or \
        os.environ.get("SORCERY_WEB_ALLOW_PRIVATE") == "1"


def _ssrf_guard(ctx: ToolContext, url: str) -> None:
    """fetch is read-classed so it runs without asking under adept —
    it must never be the model's gateway into the local network. A
    public URL is also a redirect away from 169.254.169.254, so the
    resolved target is checked AND the post-redirect final URL."""
    if _allow_private(ctx):
        return
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    if not host:
        raise ToolError("bad_url", "fetch needs a URL with a host")
    if host == "localhost" or host.endswith((".local", ".internal",
                                            ".localhost")):
        raise ToolError(
            "gated",
            f"fetch blocked — '{host}' is a local name. Set "
            "web_allow_private in agent settings to permit intranet "
            "fetches")
    try:
        ips = [ipaddress.ip_address(host)]
    except ValueError:
        try:
            infos = socket.getaddrinfo(host, None,
                                       proto=socket.IPPROTO_TCP)
        except socket.gaierror as e:
            raise ToolError("bad_url", f"can't resolve '{host}' — {e}")
        ips = {ipaddress.ip_address(a[4][0]) for a in infos}
    for ip in ips:
        if ip.is_private or ip.is_loopback or ip.is_link_local or \
                ip.is_multicast or ip.is_reserved or ip.is_unspecified:
            raise ToolError(
                "gated",
                f"fetch blocked — '{host}' resolves to {ip} "
                "(private/reserved). Set web_allow_private in agent "
                "settings to permit intranet fetches")


def _fetch(ctx: ToolContext, url: str, raw: bool) -> dict[str, Any]:
    _ssrf_guard(ctx, url)
    # every redirect hop is validated BEFORE the request executes —
    # checking only the final URL is post-hoc: the internal request
    # has already fired by then (blind SSRF)
    text, meta = _http.get_text(url, timeout=20.0, max_bytes=400_000,
                                validate=lambda u: _ssrf_guard(ctx, u))
    body = text if raw or "html" not in meta["content_type"].lower() \
        else _strip(text)
    out = {"url": meta["final_url"], "status": meta["status"],
           "content_type": meta["content_type"], "text": body[:200_000]}
    if meta.get("truncated"):
        out["truncated"] = True
    # a fat payload (PMC XML, esummary blobs) is context death — the
    # same digest/artifact split bio_fetch uses: preview in-band, the
    # whole body at a file_op-readable path
    if len(body) > 40_000:
        try:
            from pathlib import Path
            import hashlib
            root = Path(ctx.store.data_dir) / "agent" / (
                ctx.session_id or "shared") / "artifacts"
            root.mkdir(parents=True, exist_ok=True)
            p = root / ("web_" + hashlib.sha1(
                url.encode()).hexdigest()[:10] + ".txt")
            p.write_text(body)
            out["text"] = body[:8_000]
            out["chars"] = len(body)
            out["full_body"] = str(p)
            out["note"] = ("body too large for the transcript — full "
                           "text is at full_body; file_op read/search "
                           "it (e.g. search for 'sequence')")
        except Exception as e:
            out["full_body_error"] = f"{type(e).__name__}: {e}"
    return out


def web_op(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    if not _enabled(ctx):
        raise ToolError(
            "gated", "web access is disabled in agent settings")
    action = str(args.get("action") or "")
    if action == "search":
        q = str(args.get("query") or "")
        if not q.strip():
            raise ToolError("bad_args", "search needs a query")
        return ok(_search(ctx, q.strip(), min(int(args.get("limit") or 8), 20)))
    if action == "fetch":
        url = str(args.get("url") or "")
        if not url.startswith(("http://", "https://")):
            raise ToolError(
                "bad_args",
                "fetch needs an http(s) URL — from the user or a "
                "search result, never fabricated")
        return ok(_fetch(ctx, url, bool(args.get("raw"))))
    raise ToolError("bad_args", "web_op action — search|fetch")


register("web_op", web_op, {"search": "read", "fetch": "read", "*": "read"})
