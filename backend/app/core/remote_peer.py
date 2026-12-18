# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Remote access peer — the desktop half of the relay tunnel.

Enabled from Settings → Remote access. While on, this holds ONE
outbound WebSocket to the relay's /reg endpoint for the lifetime of
the process — no inbound ports, works behind NATs and campus
firewalls. Remote clients (bio-bot, hosted web) attach through the
relay, which splices their sessions onto this socket by session id.

Frame contract (app-level payload inside relay {t:"f", s, d} frames;
the relay itself stays a dumb pipe):

  client->peer : {"rid", "method", "path", "headers", "body"=b64}
  peer->client : {"rid", "status", "headers", "body"=b64, "fin"}

Requests execute against the LOCAL FastAPI app over plain httpx to
127.0.0.1 — auth is passthrough (the client's Bearer rides inside the
tunneled request; require_auth needs no special casing). Bodies are
chunked under the relay's ~1MB frame cap.

Live channels (/ws fanout, /ws/terminal/{sid}) don't fit
request/response, so a second message shape multiplexes whole
WebSockets over the same frames, keyed (session, rid):

  client->peer : {"ws":"open", "rid", "path", "headers"}
                 {"ws":"msg", "rid", "data"|"bin"=b64}
                 {"ws":"close", "rid"}
  peer->client : {"ws":"open"|"err", "rid", "detail"}
                 {"ws":"msg", "rid", "data"|"bin"=b64}
                 {"ws":"close", "rid", "code"}

The peer dials the matching ws:// path on the local backend and pumps
both directions; text rides "data", binary rides "bin". Sockets die
with their tunnel session.

Relay protocol (outer frames): hello -> reg_ok|err; open{s}; f{s,d};
close{s}; ping->pong; kick. Same-device reconnect supersedes stale
registrations on the relay side.

Device identity: device_id is a random uuid minted once and persisted
in <data_dir>/remote_device.json — it IS the remote address (clients
find this machine by (uid, device_id), never by IP). `name` is just
the display label.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import platform
import secrets
import time
import uuid
from pathlib import Path
from typing import Any

import httpx
import websockets

from . import endpoints

from app.core.boot import BOOT_NONCE
log = logging.getLogger(__name__)

_CHUNK = 700 * 1024          # response body chunk, < relay frame cap
_BACKOFF_MAX = 30            # reconnect backoff ceiling (s)


class _PlanCheckFailed(Exception):
    """Relay couldn't reach the plan store — surfaces as status 'error'
    through the generic retry path instead of a permanent state."""

    def __str__(self) -> str:
        return "plan check failed — retrying"

# QR pairing: the on-screen code lives minutes and redeems ONCE into a
# backend session (/api/remote/pair); redemption also pushes a long-
# lived second code to the relay, which becomes the phone's durable
# re-dial credential (its hello is {pair: code} — survives socket drops
# and app restarts until the TTL or a relay restart).
PAIR_QR_TTL_S = 5 * 60
PAIR_CRED_TTL_S = 30 * 24 * 3600
_PAIR_QR_MAX = 5               # outstanding on-screen codes per peer

# transport policy: paths refused at the tunnel door. File data belongs
# in object storage / presigned URLs, not relayed frames — extend this
# list as file routes are mapped (REMOTE_ACCESS.md §file policy).
_BLOCKED_PREFIXES: tuple[str, ...] = ()


def _base_candidates(data_dir: Path, config: Any = None) -> list[str]:
    """Where THIS app might be listening — env, the port file __main__
    writes (only trustworthy when fresh — stale files survive
    crashes/dev.sh switches, so callers must probe), then the
    conventional dev port."""
    out = []
    if env := os.environ.get("SORCERY_PORT"):
        out.append(f"http://127.0.0.1:{env}")
    port_file = Path(os.environ.get("SORCERY_PORT_FILE",
                                    data_dir / "port"))
    try:
        if port_file.exists():
            out.append(
                f"http://127.0.0.1:{port_file.read_text().strip()}")
    except OSError:
        pass
    out.append(
        f"http://127.0.0.1:{endpoints.resolve(config).studio_port}")
    return list(dict.fromkeys(out))


class RemotePeer:
    """Lifecycle-owned reg client: start/stop + status for the route."""

    def __init__(self, data_dir: Path, fallback_token: str = "",
                 config: Any = None):
        self._data_dir = data_dir
        self._fallback_token = fallback_token
        self._config = config
        self._device_id, self._name = self._load_identity()
        # verified uid of the pushed reg token (the desktop owner's
        # Sorcery identity) — firebase sign-ins arriving over a tunnel
        # must match it; set by /api/remote/token, memory-only
        self.owner_uid = ""
        self.relay_url = ""
        # browser/device-facing relay address (QR payload, share link) —
        # may differ from relay_url when the dial target is an internal
        # mesh name; set by the router from endpoints.relay_public_url
        self.public_url = ""
        self.enabled = False
        self.status = "off"          # off|connecting|online|error|reauth
        self.error = ""
        self.sessions: dict[str, dict] = {}    # sid -> {opened_at, client}
        self._recent: list[dict] = []          # closed sessions, newest last
        self._token = ""
        self._task: asyncio.Task | None = None
        self._ws = None
        self._base: str | None = None
        # code -> {user_id, exp, kind} — memory-only pairing state.
        # "qr" codes are minted by /api/remote/qr (single use); the
        # relay holds the matching attach offers.
        self._pairs: dict[str, dict[str, Any]] = {}
        # fp -> durable relay re-dial cred issued at /api/remote/pair
        # ({code, pubkey, exp} — the relay offer is key-bound, so the
        # pubkey must be kept to re-offer it after a reconnect).
        # Killing a session or disabling remote access revokes the
        # code — otherwise the device would just silently re-dial and
        # "disconnect" would mean nothing.
        self.device_creds: dict[str, dict[str, Any]] = {}
        self._load_pairs()
        # (session sid, client rid) -> proxied backend socket + its
        # downstream pump task. Cleaned on ws close, session close,
        # and link loss.
        self._ws_conns: dict[tuple[str, str],
                             tuple[Any, asyncio.Task]] = {}

    # -- identity ------------------------------------------------------

    def _load_identity(self) -> tuple[str, str]:
        p = self._data_dir / "remote_device.json"
        try:
            d = json.loads(p.read_text())
            if d.get("device_id"):
                return d["device_id"], d.get("name") or ""
        except (OSError, json.JSONDecodeError):
            pass
        device_id = uuid.uuid4().hex[:12]
        name = platform.node() or "desktop"
        try:
            p.write_text(json.dumps({"device_id": device_id,
                                     "name": name}),
                         encoding="utf-8")
        except OSError:
            pass
        return device_id, name

    # -- pairing persistence --------------------------------------------
    # _pairs + device_creds are attach credentials stored alongside
    # remote_device.json so a --reload/restart doesn't burn live QR codes
    # or strand clients holding a durable re-dial code the relay still
    # honors (relay offers outlive backend restarts — these tables must
    # too, or the attach resolves but redeem re-dials a code nobody
    # owns). Expired entries are dropped on load.

    def _pairs_file(self) -> Path:
        return self._data_dir / "remote_pairs.json"

    def _load_pairs(self) -> None:
        try:
            d = json.loads(self._pairs_file().read_text())
        except (OSError, json.JSONDecodeError):
            return
        now = time.time()
        for code, p in (d.get("pairs") or {}).items():
            if isinstance(p, dict) and p.get("exp", 0) > now:
                self._pairs[code] = p
        for fp, c in (d.get("creds") or {}).items():
            if isinstance(c, dict) and c.get("exp", 0) > now:
                self.device_creds[fp] = c

    def _save_pairs(self) -> None:
        try:
            tmp = self._pairs_file().with_suffix(".tmp")
            tmp.write_text(json.dumps(
                {"pairs": self._pairs, "creds": self.device_creds}),
                encoding="utf-8")
            tmp.replace(self._pairs_file())
        except OSError:
            pass

    @property
    def device_id(self) -> str:
        return self._device_id

    @property
    def name(self) -> str:
        return self._name

    @property
    def reg_token(self) -> str:
        """The latest pushed identity token (/api/remote/token) — on
        firebase-auth deployments it's the owner's Firebase id_token,
        refreshed hourly by the frontend. "" under auth=none."""
        return self._token

    def set_name(self, name: str) -> None:
        self._name = name
        try:
            (self._data_dir / "remote_device.json").write_text(
                json.dumps({"device_id": self._device_id, "name": name}),
                encoding="utf-8")
        except OSError:
            pass

    def link(self) -> str:
        """Human-shareable doorway URL (dev). Real clients speak WS."""
        base = self.public_url or self.relay_url
        http = base.replace("ws://", "http://") \
                  .replace("wss://", "https://")
        return f"{http}/tun/{self._device_id}"

    def status_dict(self) -> dict[str, Any]:
        return {"enabled": self.enabled, "status": self.status,
                "device_id": self._device_id, "name": self._name,
                "sessions": len(self.sessions),
                "session_list": [
                    {"id": sid, **s} for sid, s in self.sessions.items()],
                "recent_sessions": list(reversed(self._recent)),
                "relay_url": self.relay_url,
                "link": self.link() if self.enabled else "",
                "error": self.error}

    # -- lifecycle -----------------------------------------------------

    async def start(self, relay_url: str, token: str = "") -> None:
        if token:
            self._token = token
        if relay_url:
            self.relay_url = relay_url.rstrip("/")
        self.enabled = True
        if self._task and not self._task.done():
            if self.status == "reauth":      # fresh token -> retry now
                await self._ws_close()
            return
        self._task = asyncio.create_task(self._run(), name="remote_peer")

    async def stop(self, revoke: bool = True) -> None:
        self.enabled = False
        self.status = "off"
        # revoke every outstanding attach credential BEFORE the reg
        # socket dies — frames ride in order, so the relay drops the
        # offers while we're still authoritative. After this, a held
        # re-dial code fails 'auth' and the client is told the session
        # is over instead of silently re-attaching.
        # ...but ONLY when the USER disabled remote access. Process
        # shutdown (lifespan, uvicorn --reload, crash-and-restart) is
        # not the user signing off: the reloader's successor re-offers
        # the persisted codes, and a shutdown-revoke racing those
        # re-offers wipes them at the relay while the new process
        # believes they're live — exactly the phantom 'auth' failure
        # this comment used to promise preventing. Shutdown leaves the
        # offers to their TTL; a stale one just fails 'offline'.
        if revoke:
            codes = set(self._pairs) | {c["code"] for c in self.device_creds.values()}
            self._pairs.clear()
            self.device_creds.clear()
            self._save_pairs()
            for code in codes:
                await self._pair_revoke(code)
        await self._ws_close()
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    async def _ws_close(self) -> None:
        if self._ws:
            try:
                await self._ws.close()
            except Exception:
                pass

    # -- QR pairing -----------------------------------------------------

    async def offer_pair(self, code: str, ttl_s: int,
                         fp: str = "", pubkey: str = "") -> bool:
        """Push a pairing offer to the relay on the reg socket — the
        relay treats the code as an attach credential for this device.
        False when the socket is gone; the caller decides whether the
        code is still worth handing out.

        fp/pubkey bind the offer to one client device: the relay then
        demands an Ed25519-signed hello from that key, so a bare code
        leak — or reuse from another device — attaches nothing. QR
        offers are minted unbound (any scanner may redeem) and the
        keys stay off the wire."""
        if not self._ws:
            return False
        fr: dict = {"t": "pair", "code": code, "ttl": ttl_s}
        if pubkey:
            fr["fp"] = fp
            fr["pubkey"] = pubkey
        try:
            await self._ws.send(json.dumps(fr))
            return True
        except Exception:
            return False

    def mint_qr(self, user_id: str) -> tuple[str, float]:
        """A fresh on-screen pairing code bound to the calling user —
        single use, PAIR_QR_TTL_S to live. Outstanding codes are capped
        so hammering the endpoint can't grow the table."""
        now = time.time()
        for c, p in list(self._pairs.items()):
            if p["exp"] < now:
                del self._pairs[c]
        qrs = [c for c, p in self._pairs.items() if p["kind"] == "qr"]
        while len(qrs) >= _PAIR_QR_MAX:
            oldest = min(qrs, key=lambda c: self._pairs[c]["exp"])
            del self._pairs[oldest]
            qrs.remove(oldest)
        code = secrets.token_urlsafe(24)
        exp = now + PAIR_QR_TTL_S
        self._pairs[code] = {"user_id": user_id, "exp": exp, "kind": "qr"}
        self._save_pairs()
        return code, exp

    def drop_pair(self, code: str) -> None:
        self._pairs.pop(code, None)
        self._save_pairs()

    def remember_cred(self, fp: str, code: str, pubkey: str) -> None:
        self.device_creds[fp] = {"code": code, "pubkey": pubkey,
                                 "exp": time.time() + PAIR_CRED_TTL_S}
        self._save_pairs()

    async def _reoffer_pairs(self) -> None:
        """Re-push outstanding pair offers after a (re)connect. Relay
        offers are memory-only, so a relay restart or a dropped reg
        socket silently kills every code we still consider live —
        clients then get 'auth' on hellos we expected to splice."""
        now = time.time()
        for code, p in list(self._pairs.items()):
            ttl = int(p["exp"] - now)
            if ttl > 0:
                await self.offer_pair(code, ttl)
        for fp, cred in list(self.device_creds.items()):
            ttl = int(cred["exp"] - now)
            if ttl <= 0:
                del self.device_creds[fp]
                self._save_pairs()
                continue
            await self.offer_pair(cred["code"], ttl,
                                  fp=fp, pubkey=cred["pubkey"])

    def redeem_qr(self, code: str) -> str | None:
        """Single use — a redeemed code is gone even if the caller's
        session minting then fails (re-scan is the recovery)."""
        p = self._pairs.pop(code, None)
        if not p or p["kind"] != "qr" or p["exp"] < time.time():
            if p:
                self._save_pairs()
            return None
        self._save_pairs()
        return p["user_id"]

    # -- the reg loop ----------------------------------------------------

    async def _run(self) -> None:
        backoff = 1
        while self.enabled:
            self.status = "connecting"
            try:
                async with websockets.connect(
                        f"{self.relay_url}/reg") as ws:
                    self._ws = ws
                    await ws.send(json.dumps({
                        "t": "hello",
                        "token": self._token or self._fallback_token,
                        "device_id": self._device_id,
                        "name": self._name}))
                    fr = json.loads(await ws.recv())
                    if fr.get("t") == "err":
                        code = fr.get("code", "auth")
                        if code == "plan_required":
                            # billing gate — a token refresh can't fix
                            # this, and "enabled" would lie to the UI
                            self.enabled = False
                            self.status, self.error = "off", code
                            return
                        if code == "plan_check":
                            # the relay's plan lookup failed — transient,
                            # retry on the normal backoff instead of
                            # parking in reauth forever
                            raise _PlanCheckFailed()
                        self.status, self.error = "reauth", code
                        return            # don't loop — wait for token
                    self.status, self.error = "online", ""
                    await self._reoffer_pairs()
                    for sid in list(self.sessions):
                        self._record_close(sid, "link_lost")
                    backoff = 1
                    async for raw in ws:
                        await self._frame(ws, json.loads(raw))
            except asyncio.CancelledError:
                raise
            except Exception as e:
                self.status, self.error = "error", str(e)[:200]
            finally:
                self._ws = None
                for sid in list(self.sessions):
                    self._record_close(sid, "link_lost")
            if self.enabled:
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, _BACKOFF_MAX)

    def _record_close(self, sid: str, reason: str = "") -> None:
        # proxied sockets keyed under this session die with it —
        # callers are always inside the loop, so schedule the closes
        for key in [k for k in self._ws_conns if k[0] == sid]:
            asyncio.create_task(self._ws_drop(key))
        s = self.sessions.pop(sid, None)
        if not s:
            return
        self._recent.append(
            {"id": sid, **s, "closed_at": time.time(), "reason": reason})
        del self._recent[:-8]

    async def _pair_revoke(self, code: str) -> None:
        if not self._ws:
            return
        try:
            await self._ws.send(json.dumps(
                {"t": "pair_revoke", "code": code}))
        except Exception:
            pass

    async def kill_session(self, sid: str) -> bool:
        """Desktop-initiated disconnect — {t:"close"} rides to the
        client, and the device's durable re-dial code is revoked so it
        can't just attach right back. It echoes nothing back, so the
        session is recorded closed here, now."""
        s = self.sessions.get(sid)
        if not s or not self._ws:
            return False
        try:
            await self._ws.send(json.dumps(
                {"t": "close", "s": sid, "reason": "killed"}))
        except Exception:
            return False
        cred = self.device_creds.pop(s.get("fp", ""), None)
        if cred:
            self._save_pairs()
            await self._pair_revoke(cred["code"])
        self._record_close(sid, "killed")
        return True

    async def kill_all_sessions(self) -> int:
        """Kick every attached client + revoke every durable cred —
        'sign out all devices' for the remote-access surface."""
        n = 0
        for sid in list(self.sessions):
            if await self.kill_session(sid):
                n += 1
        # creds for devices with no live session still die too
        for cred in list(self.device_creds.values()):
            await self._pair_revoke(cred["code"])
        self.device_creds.clear()
        self._save_pairs()
        return n

    async def _frame(self, ws, fr: dict) -> None:
        t = fr.get("t")
        if t == "open":
            self.sessions[fr["s"]] = {"opened_at": time.time(),
                                      "client": fr.get("client", ""),
                                      "addr": fr.get("addr", ""),
                                      "fp": fr.get("fp", ""),
                                      "client_ip": fr.get("client_ip", ""),
                                      "geo": fr.get("geo", ""),
                                      "tz": fr.get("tz", "")}
        elif t == "close":
            self._record_close(fr.get("s", ""), fr.get("reason", ""))
        elif t == "ping":
            await ws.send(json.dumps({"t": "pong"}))
        elif t == "f":
            await self._request(ws, fr)

    # -- tunneled request -> local backend -------------------------------

    async def _ensure_base(self) -> str:
        """Probe the candidates once; first /health 200 *from this very
        process* wins. The boot-nonce check is load-bearing: another
        backend sharing this data dir (an installed app next to a dev
        server) answers /health too, and the shared port file points at
        whichever booted last — but pair state is per-process memory,
        so forwarding there can never redeem a code minted here. A
        missing/mismatched nonce skips the candidate entirely. Cached
        until a request fails — covers restarts on a different port."""
        if self._base:
            return self._base
        async with httpx.AsyncClient(timeout=2) as http:
            for base in _base_candidates(self._data_dir, self._config):
                try:
                    r = await http.get(f"{base}/health")
                    if r.status_code != 200:
                        continue
                    boot = r.json().get("boot", "")
                    if boot != BOOT_NONCE:
                        log.warning(
                            "remote_peer: %s is a DIFFERENT backend "
                            "(boot %s != %s) — skipping; tunneled "
                            "requests must land on this process",
                            base, boot or "missing", BOOT_NONCE)
                        continue
                    self._base = base
                    log.info("remote_peer: backend at %s", base)
                    return base
                except Exception:
                    continue
        # no candidate verified as this process — fail the request
        # (502 + re-probe) rather than silently forwarding to a foreign
        # backend whose answers are guaranteed wrong
        raise RuntimeError(
            "remote_peer: no backend candidate is this process")

    async def _request(self, ws, fr: dict) -> None:
        try:
            req = json.loads(base64.b64decode(fr["d"]))
            s_id, rid = fr["s"], req["rid"]
            if req.get("ws"):
                await self._ws_frame(ws, s_id, req)
                return
            path = req["path"]
            if path.startswith(_BLOCKED_PREFIXES):
                res = {"rid": rid, "status": 403,
                       "headers": {"content-type": "application/json"},
                       "body": base64.b64encode(
                           b'{"detail":"blocked on remote transport"}'
                       ).decode(), "fin": True}
                await self._send_f(ws, s_id, res)
                return
            try:
                # stamp the tunnel session's observed fingerprint —
                # pair-issued session tokens are bound to it. Strip
                # any client-supplied copy first: only the fp the
                # relay told us about counts. x-remote-tun marks the
                # request as tunnel-arrived regardless of fp — auth
                # routes enforce owner-only sign-in on it.
                hdrs = {k: v for k, v in req.get("headers", {}).items()
                        if k.lower() not in ("x-remote-fp", "x-remote-tun")}
                hdrs["x-remote-tun"] = "1"
                sfp = self.sessions.get(s_id, {}).get("fp", "")
                if sfp:
                    hdrs["x-remote-fp"] = sfp
                async with httpx.AsyncClient(
                        base_url=await self._ensure_base(),
                        timeout=60) as http:
                    r = await http.request(
                        req["method"], path,
                        headers=hdrs,
                        content=base64.b64decode(
                            req.get("body", "")) or None)
            except Exception:
                self._base = None        # re-probe next request
                res = {"rid": rid, "status": 502,
                       "headers": {"content-type": "application/json"},
                       "body": base64.b64encode(
                           b'{"detail":"backend unreachable"}'
                       ).decode(), "fin": True}
                await self._send_f(ws, s_id, res)
                return
            body = base64.b64encode(r.content).decode()
            parts = ([body[i:i + _CHUNK]
                      for i in range(0, len(body), _CHUNK)] or [""])
            for i, part in enumerate(parts):
                res = {"rid": rid, "status": r.status_code,
                       "headers": dict(r.headers) if i == 0 else {},
                       "body": part, "fin": i == len(parts) - 1}
                await self._send_f(ws, s_id, res)
        except Exception:
            log.exception("remote_peer: request frame failed")

    # -- tunneled websocket -> local backend ------------------------------

    async def _ws_frame(self, ws, s_id: str, req: dict) -> None:
        op, rid = req["ws"], str(req["rid"])
        key = (s_id, rid)
        if op == "open":
            await self._ws_drop(key)       # rid reuse = fresh socket
            hdrs = {k: v for k, v in (req.get("headers") or {}).items()
                    if k.lower() not in ("x-remote-fp", "x-remote-tun")}
            hdrs["x-remote-tun"] = "1"
            sfp = self.sessions.get(s_id, {}).get("fp", "")
            if sfp:
                hdrs["x-remote-fp"] = sfp
            base = await self._ensure_base()
            url = (base.replace("http://", "ws://", 1)
                       .replace("https://", "wss://", 1)) + req["path"]
            try:
                conn = await websockets.connect(
                    url, additional_headers=hdrs)
            except Exception as e:
                await self._send_f(ws, s_id, {
                    "ws": "err", "rid": rid, "detail": str(e)[:200]})
                return
            task = asyncio.create_task(
                self._ws_pump(ws, s_id, rid, conn))
            self._ws_conns[key] = (conn, task)
            await self._send_f(ws, s_id, {"ws": "open", "rid": rid})
        elif op == "msg":
            ent = self._ws_conns.get(key)
            if not ent:
                return
            try:
                if "bin" in req:
                    await ent[0].send(base64.b64decode(req["bin"]))
                else:
                    await ent[0].send(str(req.get("data", "")))
            except Exception:
                await self._ws_drop(key)
        elif op == "close":
            await self._ws_drop(key)

    async def _ws_pump(self, ws, s_id: str, rid: str, conn) -> None:
        """backend -> client: every message a frame, then the close."""
        code = 1000
        try:
            async for m in conn:
                out: dict[str, Any] = {"ws": "msg", "rid": rid}
                if isinstance(m, bytes):
                    out["bin"] = base64.b64encode(m).decode()
                else:
                    out["data"] = m
                await self._send_f(ws, s_id, out)
            code = getattr(conn, "close_code", None) or 1000
        except asyncio.CancelledError:
            raise
        except Exception:
            code = 1011
        finally:
            self._ws_conns.pop((s_id, rid), None)
            try:
                await self._send_f(ws, s_id,
                                   {"ws": "close", "rid": rid,
                                    "code": code})
            except Exception:
                pass              # reg socket already gone

    async def _ws_drop(self, key: tuple[str, str]) -> None:
        ent = self._ws_conns.pop(key, None)
        if not ent:
            return
        conn, task = ent
        task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass
        try:
            await conn.close()
        except Exception:
            pass

    @staticmethod
    async def _send_f(ws, s_id: str, payload: dict) -> None:
        await ws.send(json.dumps({"t": "f", "s": s_id,
                                  "d": base64.b64encode(
                                      json.dumps(payload).encode()
                                  ).decode()}))
