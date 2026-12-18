# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""QR pairing — /api/remote/qr mints a code + pushes the relay offer;
/api/remote/pair redeems it once into a session and returns the
client's durable re-dial code. The relay socket is faked — the peer
just needs status online and a send-collecting ws stand-in."""

import json

import httpx
import pytest
from fastapi.testclient import TestClient
from _auth_util import login_as as _login


class FakeRegWs:
    def __init__(self):
        self.frames: list[dict] = []

    async def send(self, raw: str) -> None:
        self.frames.append(json.loads(raw))


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    from app.main import app

    with TestClient(app) as c:
        c.app.state.users.create("root", "root-password-1", is_admin=True)
        r = _login(c, "root")
        assert r.status_code == 200, r.text
        c.headers["Authorization"] = f"Bearer {r.json()['token']}"
        # pretend the peer is enabled + online on a fake reg socket
        peer = c.app.state.remote
        peer.enabled, peer.status = True, "online"
        peer.relay_url = "ws://test-relay:9200"
        peer._ws = FakeRegWs()
        yield c
        peer.enabled, peer.status, peer.relay_url = False, "off", ""
        peer._ws = None
        peer._pairs.clear()
        peer._token = ""                    # pair tests push a fake token
        if getattr(c.app.state, "firebase_verifier", None) is not None:
            del c.app.state.firebase_verifier


def _qr(client) -> dict:
    r = client.post("/api/remote/qr")
    assert r.status_code == 200, r.text
    return json.loads(r.json()["qr"])


# a stand-in Ed25519 public key — 32 raw bytes, base64
PUB = "a2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2s="
FP = "5e318f8cf9cbe249"  # sha256(b64decode(PUB)).hexdigest()[:16] — recompute if PUB changes


def test_pair_flow(client):
    payload = _qr(client)
    assert payload["k"] == "sorcery-pair"
    assert payload["r"] == "ws://test-relay:9200"
    assert payload["d"] == client.app.state.remote.device_id

    peer = client.app.state.remote
    offer = peer._ws.frames[-1]
    assert offer == {"t": "pair", "code": payload["c"], "ttl": 300}

    # redeem — no auth header, the code is the credential
    r = client.post("/api/remote/pair",
                    json={"code": payload["c"], "pubkey": PUB},
                    headers={"Authorization": ""})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["token"] and body["relay_code"]
    assert body["user"]["app_username"] == "root"

    # redemption pushed the durable re-dial code to the relay, bound
    # to the device's key
    cred_offer = peer._ws.frames[-1]
    assert cred_offer["t"] == "pair"
    assert cred_offer["code"] == body["relay_code"]
    assert cred_offer["ttl"] > 300
    assert cred_offer["pubkey"] == PUB
    assert cred_offer["fp"] == FP
    assert peer.device_creds[FP]["code"] == body["relay_code"]

    # the minted session is device-bound: without the tunnel-stamped
    # fp header it's refused even with a valid token
    me = client.get("/api/auth/me",
                    headers={"Authorization": f"Bearer {body['token']}"})
    assert me.status_code == 401
    me = client.get("/api/auth/me",
                    headers={"Authorization": f"Bearer {body['token']}",
                             "x-remote-fp": FP})
    assert me.status_code == 200 and me.json()["username"] == "root"
    # and a DIFFERENT device's fp can't ride it either
    me = client.get("/api/auth/me",
                    headers={"Authorization": f"Bearer {body['token']}",
                             "x-remote-fp": "deadbeefdeadbeef"})
    assert me.status_code == 401


def test_pair_requires_pubkey(client):
    payload = _qr(client)
    assert client.post(
        "/api/remote/pair", json={"code": payload["c"]}).status_code in \
        (400, 422)
    payload = _qr(client)
    assert client.post(
        "/api/remote/pair",
        json={"code": payload["c"], "pubkey": "bm90LDEyMyJieXRlcw=="}) \
        .status_code == 400


def test_pair_code_single_use(client):
    payload = _qr(client)
    assert client.post(
        "/api/remote/pair",
        json={"code": payload["c"], "pubkey": PUB}).status_code == 200
    assert client.post(
        "/api/remote/pair",
        json={"code": payload["c"], "pubkey": PUB}).status_code == 401


def test_pair_bad_code(client):
    assert client.post(
        "/api/remote/pair",
        json={"code": "bogus", "pubkey": PUB}).status_code == 401


class _FakeVerifier:
    """Stand-in FirebaseVerifier — the pair-time Labs sync only needs
    verify/enrich + the two Labs reads."""

    def __init__(self, uid: str):
        self.uid = uid

    def verify(self, token):
        if token != "reg-id-token":
            from app.hub.firebase import FirebaseTokenError
            raise FirebaseTokenError("bad token")
        return {"sub": self.uid}

    def enrich(self, claims, _token):
        return claims

    def labs_user_doc(self, uid, _token):
        return {"name": "Ada", "email": "ada@x.io"} if uid == self.uid \
            else None

    def labs_avatar(self, uid, _token):
        return {"generation": "g1",
                "url": "https://firebasestorage.googleapis.com/v0/b/bkt/"
                       "o/users%2Fuid%2Favatar?alt=media&token=t"}


def _firebase_user(client, uid="uid-abc"):
    user = client.app.state.users.create_firebase(
        "ada", uid, is_admin=True)
    token = client.app.state.sessions.issue(user["id"])["token"]
    return user, token


def test_pair_syncs_labs_avatar(client, monkeypatch):
    """A paired client has no Firebase credential — pair redemption
    runs the Labs avatar sync with the owner's reg token so the
    session's /api/profile already carries avatar_url."""
    user, token = _firebase_user(client)
    peer = client.app.state.remote
    peer._token = "reg-id-token"
    client.app.state.firebase_verifier = _FakeVerifier("uid-abc")
    monkeypatch.setattr(
        "app.routes.auth.auth_router.httpx.get",
        lambda *a, **k: httpx.Response(
            200, content=b"<svg>labs-face</svg>",
            request=httpx.Request("GET", "https://labs.test/avatar.svg")))

    r = client.post("/api/remote/qr",
                    headers={"Authorization": f"Bearer {token}"})
    code = json.loads(r.json()["qr"])["c"]
    r = client.post("/api/remote/pair",
                    json={"code": code, "pubkey": PUB},
                    headers={"Authorization": ""})
    assert r.status_code == 200, r.text

    user_dir = client.app.state.user_ctx.user_dir(user["id"])
    assert (user_dir / "avatar.img").read_bytes() == b"<svg>labs-face</svg>"
    assert (user_dir / "avatar.src").read_text() == "labs:g1"
    prof = client.app.state.user_ctx.store_for(user["id"]).get_profile()
    assert prof["avatar_url"].startswith("/api/profile/avatar?v=")


def test_pair_skips_labs_sync_on_wrong_uid(client, monkeypatch):
    """A reg token verified for a DIFFERENT account must never sync."""
    user, token = _firebase_user(client)
    peer = client.app.state.remote
    peer._token = "reg-id-token"
    client.app.state.firebase_verifier = _FakeVerifier("someone-else")
    spy = []
    monkeypatch.setattr(
        "app.routes.auth.auth_router.httpx.get",
        lambda *a, **k: spy.append(1) or None)

    r = client.post("/api/remote/qr",
                    headers={"Authorization": f"Bearer {token}"})
    code = json.loads(r.json()["qr"])["c"]
    r = client.post("/api/remote/pair",
                    json={"code": code, "pubkey": PUB},
                    headers={"Authorization": ""})
    assert r.status_code == 200, r.text  # pairing still succeeds

    user_dir = client.app.state.user_ctx.user_dir(user["id"])
    assert not (user_dir / "avatar.img").exists()
    assert spy == []


def test_qr_requires_online_peer(client):
    client.app.state.remote.status = "connecting"
    try:
        assert client.post("/api/remote/qr").status_code == 409
    finally:
        client.app.state.remote.status = "online"


def test_qr_requires_auth(client):
    assert client.post("/api/remote/qr",
                       headers={"Authorization": ""}).status_code == 401


def test_session_kill(client):
    peer = client.app.state.remote
    # fake a live client session the way the {t:"open"} frame leaves it
    peer.sessions["s1"] = {"opened_at": 1.0, "client": "paired client"}

    r = client.delete("/api/remote/sessions/s1")
    assert r.status_code == 200, r.text
    assert peer._ws.frames[-1] == {"t": "close", "s": "s1",
                                   "reason": "killed"}
    assert "s1" not in peer.sessions
    recent = r.json()["recent_sessions"]
    assert recent[0]["id"] == "s1" and recent[0]["reason"] == "killed"

    # unknown sid 404s; unauthed 401s
    assert client.delete("/api/remote/sessions/nope").status_code == 404
    assert client.delete("/api/remote/sessions/s1",
                         headers={"Authorization": ""}).status_code == 401


def test_session_kill_revokes_device_cred(client):
    """Killing a session also revokes the durable re-dial code bound
    to that device — otherwise the client would silently re-attach."""
    peer = client.app.state.remote
    peer.device_creds["fp-dev"] = {"code": "cred-xyz", "pubkey": "",
                                   "exp": 9e18}
    peer.sessions["s9"] = {"opened_at": 1.0, "client": "phone",
                           "fp": "fp-dev"}

    r = client.delete("/api/remote/sessions/s9")
    assert r.status_code == 200, r.text
    frames = peer._ws.frames[-2:]
    assert {"t": "close", "s": "s9", "reason": "killed"} in frames
    assert {"t": "pair_revoke", "code": "cred-xyz"} in frames
    assert "fp-dev" not in peer.device_creds


def test_kill_all_sessions(client):
    peer = client.app.state.remote
    peer.device_creds["fp-a"] = {"code": "cred-a", "pubkey": "", "exp": 9e18}
    peer.device_creds["fp-b"] = {"code": "cred-b", "pubkey": "",
                                 "exp": 9e18}   # device not currently attached
    peer.sessions["sa"] = {"opened_at": 1.0, "client": "p", "fp": "fp-a"}

    r = client.delete("/api/remote/sessions")
    assert r.status_code == 200, r.text
    assert r.json()["killed"] == 1
    revokes = [f for f in peer._ws.frames if f.get("t") == "pair_revoke"]
    assert {"cred-a", "cred-b"} <= {f["code"] for f in revokes}
    assert not peer.device_creds and not peer.sessions


def test_close_frame_records_recent(client):
    """Relay-initiated closes (idle/kick/link drop) land in recents."""
    peer = client.app.state.remote
    peer.sessions["s2"] = {"opened_at": 1.0, "client": "paired client"}
    import asyncio
    asyncio.run(
        peer._frame(peer._ws, {"t": "close", "s": "s2", "reason": "idle"}))
    st = client.get("/api/remote/status").json()
    assert st["recent_sessions"][0]["reason"] == "idle"


def test_remote_peer_routes_are_admin_only_on_server_tier(client):
    """The peer is one object per instance — on server tier (the test
    default, SORCERY_DESKTOP unset) a regular user must not repoint the
    relay, push a token, mint pair codes or kill sessions, or they
    could capture other users' pushed identity tokens."""
    client.app.state.users.create("mallory", "pw-password-1", is_admin=False)
    r = _login(client, "mallory")
    t = {"Authorization": f"Bearer {r.json()['token']}"}
    assert client.put("/api/remote", headers=t,
                      json={"enabled": True,
                            "relay_url": "wss://evil.example"}).status_code == 403
    assert client.put("/api/remote", headers=t,
                      json={"enabled": False}).status_code == 403
    assert client.post("/api/remote/token", headers=t,
                       json={"token": "x"}).status_code == 403
    assert client.delete("/api/remote/sessions", headers=t).status_code == 403
    assert client.delete("/api/remote/sessions/s1", headers=t).status_code == 403
    assert client.post("/api/remote/qr", headers=t).status_code == 403
    # read-only status stays open to any signed-in user
    assert client.get("/api/remote/status", headers=t).status_code == 200


def test_relay_url_must_be_a_configured_endpoint(client):
    """Even the admin can't aim the shared reg socket at an arbitrary
    relay — the token in its hello frame only goes to configured
    endpoints."""
    r = client.put("/api/remote",
                   json={"enabled": True, "relay_url": "wss://evil.example"})
    assert r.status_code == 400
    # and the saved value was not written
    assert client.get("/api/remote/status").json()["saved"]["remote.relay"] in \
        (None, "")
