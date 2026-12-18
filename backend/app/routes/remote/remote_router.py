# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Remote access routes — the Settings → Remote access surface.

GET    /api/remote/status   live peer state for the settings UI
PUT    /api/remote          enable/disable + relay/name/token
POST   /api/remote/token    push a fresh identity token (tokens expire
                            hourly — the client re-pushes on a timer)
POST   /api/remote/qr       mint a QR pairing code (authed) → payload
                            for Settings → Remote access to render
POST   /api/remote/pair     redeem a pairing code (UNAUTHED — the code
                            is the credential) → session + a long-lived
                            relay re-dial code for the client

QR pairing flow: the QR code the UI renders carries
{relay, device_id, code} — no account credentials. The phone attaches
to /tun/{device_id} with hello {pair: code} (the relay resolves the
offer this peer pushed over its own authenticated reg socket), then
POSTs the same code here to swap it for a normal session token.

Desired config persists as user-scope settings (remote.enabled,
remote.relay, remote.name) via the normal StateService path. The
token never persists — it's a live credential, memory-only.
"""

import asyncio
import base64
import hashlib
import json
import secrets

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from ...core import endpoints
from ...core.desktop import desktop_mode
from ...core.remote_peer import PAIR_CRED_TTL_S, PAIR_QR_TTL_S
from ...deps import audit_actor, require_auth
from ...hub.firebase import FirebaseTokenError
from ..auth.auth_router import _firebase_verifier, _sync_firebase_profile

router = APIRouter(prefix="/api/remote", tags=["remote"])


def _peer_guard(request: Request):
    """The remote peer is one object per INSTANCE — on server tier its
    relay target, the pushed identity token and every session are
    shared across all users, so only admins may touch it. (On desktop
    the single local user owns it anyway.)"""
    user = require_auth(request)
    if not desktop_mode() and not user.is_admin:
        raise HTTPException(
            403, "remote access is admin-managed on this server")
    return user

_KEYS = ("remote.enabled", "remote.relay", "remote.name")


def _saved(request: Request) -> dict:
    user = require_auth(request)
    store = request.app.state.user_ctx.store_for(user.id)
    return {k: store.get_setting(k, "user") for k in _KEYS}


def _status(request: Request) -> dict:
    """Peer state + the CONFIGURED relay — the UI seeds its relay input
    from this instead of a hardcoded loopback default. configured_relay
    is the internal dial target; configured_public_relay is what a
    device scans/dials (only when explicitly set)."""
    peer = request.app.state.remote
    ep = endpoints.resolve(request.app.state.config)
    return {**peer.status_dict(), "saved": _saved(request),
            "configured_relay": ep.relay_url or "",
            "configured_public_relay": ep.relay_public_url
            if "relay_public_url" in ep.explicit else ""}


@router.get("/status")
def remote_status(request: Request) -> dict:
    require_auth(request)
    return _status(request)


class RemoteBody(BaseModel):
    enabled: bool
    relay_url: str | None = None
    name: str | None = None
    token: str | None = None


@router.put("")
async def put_remote(request: Request, body: RemoteBody) -> dict:
    user = _peer_guard(request)
    store = request.app.state.user_ctx.store_for(user.id)
    peer = request.app.state.remote
    ep = endpoints.resolve(request.app.state.config)
    configured = {(ep.relay_url or "").rstrip("/"),
                  (ep.relay_public_url or "").rstrip("/")} - {""}
    if body.name:
        peer.set_name(body.name)
        store.set_setting("remote.name", body.name, "user")
    if body.relay_url:
        if not body.relay_url.startswith(("ws://", "wss://")):
            raise HTTPException(400, "relay_url must be a ws(s) URL")
        # the relay sees every pushed identity token — on a shared
        # instance only operator-configured endpoints may be dialed
        if not desktop_mode() and body.relay_url.rstrip("/") not in configured:
            raise HTTPException(
                400, "relay_url must be a configured endpoint on this server")
        store.set_setting("remote.relay", body.relay_url, "user")
    # device-facing relay address for QR/link payloads — only honored
    # when explicitly configured, so a per-user relay override still
    # shows the URL actually being dialed
    peer.public_url = ep.relay_public_url \
        if "relay_public_url" in ep.explicit else ""
    relay = ""
    if body.enabled:
        relay = body.relay_url or store.get_setting("remote.relay", "user") \
            or ep.relay_url or ""
        if not relay:
            raise HTTPException(
                400, "no relay configured — set remote.relay or "
                     "SORCERY_RELAY_URL")
        # covers a relay value saved before the configured-endpoint
        # rule — the dial target itself is validated, not just the input
        if not desktop_mode() and relay.rstrip("/") not in configured:
            raise HTTPException(
                400, "only a configured relay endpoint may be dialed "
                     "on this server")
    store.set_setting("remote.enabled", body.enabled, "user")
    request.app.state.bus.publish(
        "settings.changed",
        {"key": "remote.enabled", "scope": "user", "value": body.enabled},
        owner=user.id)
    if body.enabled:
        # the enable-time token is the owner's identity too — resolve
        # it NOW, not only on the hourly /token refresh. Without this
        # the tunnel owner check stays empty (fail-open) for every
        # session that starts before the first refresh.
        if body.token:
            try:
                verifier = _firebase_verifier(request)
                claims = verifier.enrich(
                    verifier.verify(body.token), body.token)
                peer.owner_uid = claims["sub"]
            except FirebaseTokenError:
                pass
        await peer.start(relay, body.token or "")
    else:
        await peer.stop()
    return _status(request)


class TokenBody(BaseModel):
    token: str


@router.post("/token")
async def push_token(request: Request, body: TokenBody) -> dict:
    """Hourly-token refresh path — the client re-pushes its Firebase
    id_token; a peer stuck in `reauth` retries immediately."""
    _peer_guard(request)
    peer = request.app.state.remote
    # the pushed id_token is the desktop owner's Sorcery identity —
    # resolve its uid so firebase sign-ins arriving over a tunnel can
    # be checked against it (owner-only remote sign-in). Best-effort:
    # non-firebase deployments have nothing to verify.
    try:
        verifier = _firebase_verifier(request)
        claims = verifier.enrich(verifier.verify(body.token), body.token)
        peer.owner_uid = claims["sub"]
    except FirebaseTokenError:
        pass
    if peer.enabled:
        await peer.start("", body.token)
    return {"ok": True}


def _audit(request: Request, **kw) -> None:
    request.app.state.audit.emit(**{**audit_actor(request), **kw})


@router.delete("/sessions/{sid}")
async def kill_session(request: Request, sid: str) -> dict:
    """Kick a tunneled client — {t:"close"} rides the reg socket to the
    relay, which drops the client's socket and reaps the splice."""
    user = _peer_guard(request)
    peer = request.app.state.remote
    if not await peer.kill_session(sid):
        raise HTTPException(404, "no such session")
    _audit(request, actor_user_id=user.id, category="remote",
           action="session_kill", result="ok")
    return {"ok": True, **peer.status_dict()}


@router.delete("/sessions")
async def kill_all(request: Request) -> dict:
    """Sign out every remote device — kicks live sessions AND revokes
    the durable re-dial codes behind them."""
    user = _peer_guard(request)
    peer = request.app.state.remote
    n = await peer.kill_all_sessions()
    _audit(request, actor_user_id=user.id, category="remote",
           action="session_kill_all", result="ok")
    return {"ok": True, "killed": n, **peer.status_dict()}


@router.post("/qr")
async def pair_qr(request: Request) -> dict:
    """Mint a pairing code and register it with the relay. The returned
    `qr` string is what the UI encodes — it names the relay + device
    and carries ONLY the code, so a photo of the QR is useless once it
    expires or redeems."""
    user = _peer_guard(request)
    peer = request.app.state.remote
    if not peer.enabled or peer.status != "online":
        raise HTTPException(409, "remote access must be enabled and online")
    code, exp = peer.mint_qr(user.id)
    if not await peer.offer_pair(code, PAIR_QR_TTL_S):
        peer.drop_pair(code)
        raise HTTPException(503, "relay connection dropped — try again")
    # compact keys on purpose — every char saved is a lower-density QR,
    # and dense codes are what make phone cameras hunt for focus
    payload = {"v": 1, "k": "sorcery-pair", "r": peer.public_url or peer.relay_url,
               "d": peer.device_id, "n": peer.name, "c": code}
    return {"qr": json.dumps(payload, separators=(",", ":")), "exp": exp}


def _sync_labs_profile(request: Request, user: dict, token: str) -> None:
    """Best-effort Labs profile/avatar sync for a paired session — the
    client has no Firebase credential of its own, so the reg socket's
    pushed identity token (the owner's Firebase id_token) stands in.
    Pulls the canonical avatar into avatar.img so the session's first
    /api/profile already carries avatar_url; anything unusable —
    missing/expired/non-Firebase token, unlinked account — skips."""
    uid = (user or {}).get("firebase_uid")
    if not token or not uid:
        return
    try:
        verifier = _firebase_verifier(request)
    except HTTPException:
        return
    try:
        claims = verifier.enrich(verifier.verify(token), token)
    except FirebaseTokenError:
        return
    if claims.get("sub") != uid:
        return  # a token minted for another account must never sync
    try:
        labs_doc = verifier.labs_user_doc(uid, token)
    except Exception:
        labs_doc = None
    _sync_firebase_profile(request, user, claims, verifier, labs_doc, token)


class PairBody(BaseModel):
    code: str
    # client's Ed25519 public key (b64) — REQUIRED. The re-dial code
    # is bound to this key: a bare code replayed from anywhere else
    # attaches nothing, which is the whole point of the pairing.
    pubkey: str


@router.post("/pair")
async def pair_redeem(request: Request, body: PairBody) -> dict:
    """Exchange a QR pairing code for a session — same response shape
    as /api/auth/login plus `relay_code`, the client's durable re-dial
    credential at the relay (re-scans aren't needed on reconnect).
    Reached through the tunnel (the code already had to attach) or LAN."""
    peer = request.app.state.remote
    # validate the key BEFORE redeeming — a malformed pubkey shouldn't
    # burn the single-use QR code
    try:
        raw = base64.b64decode(body.pubkey, validate=True)
    except Exception:
        raw = b""
    if len(raw) != 32:
        _audit(request, actor_user_id="pair", category="auth",
               action="pair", result="denied")
        raise HTTPException(400, "device public key required")
    pubkey = body.pubkey
    fp = hashlib.sha256(raw).hexdigest()[:16]
    user_id = peer.redeem_qr(body.code)
    if not user_id:
        import logging
        logging.getLogger(__name__).warning(
            "pair redeem denied: code suffix=%s not in peer._pairs "
            "(n=%d)", body.code[-4:] if body.code else "?",
            len(peer._pairs))
        _audit(request, actor_user_id="pair", category="auth",
               action="pair", result="denied")
        raise HTTPException(401, "invalid or expired pairing code")
    user = request.app.state.users.get(user_id)
    if not user or not user["is_active"]:
        _audit(request, actor_user_id=user_id, category="auth",
               action="pair", result="denied")
        raise HTTPException(401, "invalid or expired pairing code")
    relay_code = secrets.token_urlsafe(24)
    import logging
    logging.getLogger(__name__).warning(
        "pair redeem ok: code suffix=%s -> pushing bound offer",
        body.code[-4:] if body.code else "?")
    if not await peer.offer_pair(relay_code, PAIR_CRED_TTL_S,
                                 fp=fp, pubkey=pubkey):
        logging.getLogger(__name__).warning(
            "pair redeem: offer_pair FAILED (reg ws down?) — "
            "client will fall back to dead QR code")
        relay_code = ""          # session still valid; re-dial needs a re-scan
    else:
        # remember fp -> cred so a later session-kill / disable can
        # revoke the durable credential, not just drop the socket
        peer.remember_cred(fp, relay_code, pubkey)
    meta = audit_actor(request)
    # the session token is BOUND to the device fingerprint — it only
    # works on requests arriving over a tunnel attached with the same
    # key (the peer stamps x-remote-fp; require_auth enforces the
    # match). A leaked token is useless off that device.
    sess = request.app.state.sessions.issue(
        user["id"], ip=meta["source_ip"], user_agent=meta["user_agent"],
        device_fp=fp)
    _audit(request, actor_user_id=user["id"],
           session_id=sess["session_id"], category="auth", action="pair")
    # sync BEFORE returning so the client's first /api/profile already
    # sees the canonical Labs avatar — awaited but capped by the
    # verifier's own timeouts, and pairing never fails on it
    try:
        await asyncio.to_thread(
            _sync_labs_profile, request, user, peer.reg_token)
    except Exception:
        pass
    return {"token": sess["token"], "session_id": sess["session_id"],
            "user": user, "relay_code": relay_code}
