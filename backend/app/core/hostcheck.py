# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Host-header validation — the structural DNS-rebinding kill.

The desktop worker binds loopback on a stable port and holds powerful
credentials (terminal shells run as the machine's OS user). A browser
pointed at attacker-controlled DNS can be rebound to 127.0.0.1, making
the victim's own loopback worker same-origin with the attacker's page:
every response readable, every endpoint reachable — drive-by RCE
without a single exploit primitive beyond DNS.

The one thing the attacker can never control is the Host header the
browser sends: it stays the attacker's own domain no matter what the
DNS answer says. Accepting only the hostnames this deployment is
legitimately reached by makes the rebound connection useless — the
browser can connect, but every request is refused before routing.

Allowed by default:

  - loopback names/IPs — localhost, any 127.0.0.0/8 literal, ::1
  - this machine's own hostname/FQDN/.local name + interface IPs
    (server tier is reached by them; they can't help a rebinder —
    the browser still sends the ATTACKER's name)

Extras (a reverse-proxy DNS name, a LAN alias) come from
SORCERY_HOST_ALLOWLIST (comma-separated) or config.json
{"security": {"allowed_hosts": [...]}}.
"""

from __future__ import annotations

import ipaddress
import logging
import os
import socket
from typing import Any

log = logging.getLogger(__name__)

ENV_ALLOWLIST = "SORCERY_HOST_ALLOWLIST"


def _split_host(host_header: str) -> str:
    """Host header → bare host, no port. Bracketed IPv6 loses the
    brackets; a bare IPv6 literal (technically invalid in Host) is
    taken whole."""
    h = host_header.strip()
    if h.startswith("["):
        end = h.find("]")
        return h[1:end] if end != -1 else h.strip("[]")
    if h.count(":") == 1:
        return h.rsplit(":", 1)[0]
    return h


def _normalize(host: str) -> str:
    return host.strip().rstrip(".").lower()


def _machine_names() -> frozenset[str]:
    """This host's own names + interface IPs — computed once per
    process. Every lookup is best-effort: a odd resolver must never
    shrink the loopback core of the allowlist."""
    names: set[str] = set()
    try:
        hostname = socket.gethostname()
        if hostname:
            names.add(_normalize(hostname))
            names.add(_normalize(hostname) + ".local")
    except OSError:
        pass
    try:
        fqdn = socket.getfqdn()
        if fqdn:
            names.add(_normalize(fqdn))
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None):
            names.add(info[4][0])
    except (OSError, socket.gaierror):
        pass
    try:
        # primary outbound IP — the UDP connect sends no packets, it
        # just asks the routing table which source address we'd use
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 80))  # TEST-NET-1, never routable
            names.add(s.getsockname()[0])
    except OSError:
        pass
    try:
        import psutil

        for addrs in psutil.net_if_addrs().values():
            for a in addrs:
                if a.family in (socket.AF_INET, socket.AF_INET6):
                    # strip the %zone suffix macOS/BSD put on v6 literals
                    names.add(a.address.split("%")[0])
    except Exception:
        pass
    return frozenset(n for n in names if n)


_MACHINE = frozenset()  # lazily replaced by _machine_names()
_machine_resolved = False


def machine_names() -> frozenset[str]:
    global _MACHINE, _machine_resolved
    if not _machine_resolved:
        _MACHINE = _machine_names()
        _machine_resolved = True
    return _MACHINE


def configured_extras(config: Any = None) -> set[str]:
    """Deployment-declared additional hostnames — env first, then
    config.json {"security": {"allowed_hosts": [...]}}."""
    out: set[str] = set()
    env = os.environ.get(ENV_ALLOWLIST, "")
    for part in env.split(","):
        if part.strip():
            out.add(_normalize(_split_host(part.strip())))
    sec = (config.get("security") if config else None) or {}
    for part in sec.get("allowed_hosts") or []:
        if isinstance(part, str) and part.strip():
            out.add(_normalize(_split_host(part.strip())))
    out.discard("")
    return out


def host_allowed(host_header: str | None, config: Any = None) -> bool:
    """Is this Host header one the deployment is legitimately reached
    by? Missing/empty fails closed — every real client (browser, httpx
    tunnel peer, curl healthcheck) sends one."""
    if not host_header:
        return False
    host = _normalize(_split_host(host_header))
    if not host:
        return False
    if host == "localhost":
        return True
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_loopback:
            return True
    except ValueError:
        pass
    if host in machine_names():
        return True
    if host in configured_extras(config):
        return True
    # an interface IP literal is fine even when psutil missed it —
    # compare normalized IP form against the machine set's IP members
    try:
        ip = ipaddress.ip_address(host)
        for known in machine_names():
            try:
                if ipaddress.ip_address(known) == ip:
                    return True
            except ValueError:
                continue
    except ValueError:
        pass
    return False


class HostCheckMiddleware:
    """Pure-ASGI middleware enforcing the Host allowlist on every HTTP
    request and websocket upgrade, before any routing or auth runs.

    HTTP denial is 421 Misdirected Request (the semantic fit — the
    request was directed at a server that won't serve it for that
    authority). Websocket denial closes the upgrade before accept."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        config = getattr(getattr(scope.get("app"), "state", None),
                         "config", None)
        headers = dict(scope.get("headers") or [])
        host = headers.get(b"host", b"").decode("latin-1").strip()
        if host_allowed(host, config):
            await self.app(scope, receive, send)
            return
        if scope["type"] == "websocket":
            # close before accept — the client sees a failed upgrade
            await send({"type": "websocket.close", "code": 4403})
            return
        log.warning("refused request with disallowed Host header %r "
                    "(dns rebinding?)", host)
        body = ('{"detail":"host not allowed — this server only answers '
                'loopback/own hostnames (dns-rebinding protection)"}'
                ).encode()
        await send({
            "type": "http.response.start",
            "status": 421,
            "headers": [(b"content-type", b"application/json"),
                        (b"content-length", str(len(body)).encode())],
        })
        await send({"type": "http.response.body", "body": body})
