# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Firebase sign-in route tests — the verifier is injected as a fake
(real token verify needs Google's certs + network); everything after
verify is exercised end to end: user provisioning, linking, sessions,
and the auth_mode gates."""

import pytest
from fastapi.testclient import TestClient

from app.hub.firebase import FirebaseTokenError


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SORCERY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.delenv("SORCERY_AUTH_MODE", raising=False)  # default "both"
    from app.main import app

    with TestClient(app) as c:
        yield c


class FakeVerifier:
    def __init__(self, claims=None, fail=False, doc="present",
                 doc_error=False, doc_fields=None):
        self.claims = claims or {
            "sub": "fb-uid-1",
            "email": "ada@example.com",
            "name": "Ada",
        }
        self.fail = fail
        self.doc = doc
        self.doc_error = doc_error
        self.doc_fields = doc_fields or {}

    def verify(self, _token):
        if self.fail:
            raise FirebaseTokenError("bad signature")
        return self.claims

    def enrich(self, claims, _token):
        return claims

    def labs_user_doc(self, _uid, _token):
        if self.doc_error:
            raise RuntimeError("functions unreachable")
        # a dict == users/{uid} exists on Labs; None == no account
        if self.doc is None:
            return None
        return {
            "name": self.claims.get("name"),
            "email": self.claims.get("email"),
            **self.doc_fields,
        }

    def labs_avatar(self, uid, _token):
        return None  # no labs avatar — sync falls through

    def labs_entitlement(self, uid, _token):
        return None  # tests don't exercise billing entitlements

    def labs_avatar_upload(self, uid, token, ctype, data):
        self.upload_call = {
            "uid": uid, "token": token, "ctype": ctype, "data": data,
        }
        return {
            "generation": "999",
            "photo_url": f"http://x/users%2F{uid}%2Favatar?alt=media&token=dt-1",
        }

    def labs_update_doc(self, uid, _token, fields):
        self.update_call = {"uid": uid, "fields": fields}
        return {"ok": True, "patched": sorted(fields)}


def install(client: TestClient, verifier: FakeVerifier):
    client.app.state.firebase_verifier = verifier


def fb_login(client: TestClient):
    return client.post("/api/auth/firebase", json={"id_token": "fake.jwt.token"})


# -- sign-in / provisioning -------------------------------------------------------


def test_firebase_login_provisions_and_returns_session(client):
    install(client, FakeVerifier())
    r = fb_login(client)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["token"]
    # derived username from the email local-part; first user is admin
    assert body["user"]["app_username"] == "ada"
    assert body["user"]["is_admin"] is True
    # the session is a normal one — /me accepts it
    me = client.get("/api/auth/me", headers={"Authorization": f"Bearer {body['token']}"})
    assert me.status_code == 200


def test_firebase_user_has_no_password_login(client):
    install(client, FakeVerifier())
    assert fb_login(client).status_code == 200
    # password login is gone product-wide — 404 for everyone, firebase
    # user or not
    r = client.post(
        "/api/auth/login", json={"username": "ada", "password": "anything-12345"}
    )
    assert r.status_code == 404


def test_firebase_login_links_same_user(client):
    install(client, FakeVerifier())
    r1 = fb_login(client)
    r2 = fb_login(client)
    assert r2.status_code == 200
    assert r1.json()["user"]["id"] == r2.json()["user"]["id"]
    assert client.app.state.users.count() == 1


def test_tunneled_login_must_be_owner(client):
    install(client, FakeVerifier())
    client.app.state.remote.owner_uid = "fb-uid-1"
    # same uid as the registered owner → allowed through the tunnel
    r = client.post("/api/auth/firebase", json={"id_token": "t"},
                    headers={"x-remote-tun": "1"})
    assert r.status_code == 200, r.text


def test_tunneled_login_foreign_uid_denied(client):
    install(client, FakeVerifier(claims={
        "sub": "fb-uid-stranger",
        "email": "mallory@example.com",
        "name": "Mallory",
    }))
    client.app.state.remote.owner_uid = "fb-uid-1"
    r = client.post("/api/auth/firebase", json={"id_token": "t"},
                    headers={"x-remote-tun": "1"})
    assert r.status_code == 403
    # the same identity on a direct (non-tunnel) request is untouched
    r = client.post("/api/auth/firebase", json={"id_token": "t"})
    assert r.status_code == 200, r.text


def test_tunneled_login_denied_when_owner_unknown(client):
    """s4#1 regression: unknown owner must fail CLOSED — before the fix
    any stranger could mint a foreign account through the tunnel while
    owner_uid was still empty."""
    install(client, FakeVerifier())
    assert client.app.state.remote.owner_uid == ""
    r = client.post("/api/auth/firebase", json={"id_token": "t"},
                    headers={"x-remote-tun": "1"})
    assert r.status_code == 403
    # direct (non-tunnel) login with the same token is unaffected
    r = client.post("/api/auth/firebase", json={"id_token": "t"})
    assert r.status_code == 200, r.text


def test_pot_login_must_be_owner(client, monkeypatch):
    """Hosted pot: SORCERY_INSTANCE_OWNER makes the instance
    single-tenant — a different Labs account is refused before it can
    provision (or steal the admin_if_first bootstrap)."""
    monkeypatch.setenv("SORCERY_INSTANCE_OWNER", "fb-uid-1")
    install(client, FakeVerifier(claims={
        "sub": "fb-uid-stranger",
        "email": "mallory@example.com",
        "name": "Mallory",
    }))
    r = fb_login(client)
    assert r.status_code == 403
    assert client.app.state.users.count() == 0


def test_pot_owner_signs_in_as_admin(client, monkeypatch):
    monkeypatch.setenv("SORCERY_INSTANCE_OWNER", "fb-uid-1")
    install(client, FakeVerifier())
    r = fb_login(client)
    assert r.status_code == 200, r.text
    assert r.json()["user"]["is_admin"] is True


def test_pot_owner_empty_means_not_a_pot(client, monkeypatch):
    monkeypatch.setenv("SORCERY_INSTANCE_OWNER", "")
    install(client, FakeVerifier())
    assert fb_login(client).status_code == 200


class _FakePw:
    pw_name = "ada"; pw_uid = 1501; pw_gid = 1501
    pw_dir = "/home/ada"; pw_shell = "/bin/bash"


_FAKE_NSS: set[str] = set()


class _FakePwd:
    @staticmethod
    def getpwnam(name):
        if name in _FAKE_NSS:
            return _FakePw()
        raise KeyError(name)

    @staticmethod
    def getpwuid(_uid):
        return _FakePw()


class _FakeProv:
    """provision() 'creates' the account in the fake NSS — getpwnam only
    resolves it afterwards, so exists() is honest before and after."""
    def __init__(self, auto=False):
        self.auto = auto
        self.enabled = True
        self.calls = []

    def provision(self, name):
        self.calls.append(name)
        _FAKE_NSS.add(name)


def _install_fake_provisioner(client, monkeypatch, auto=False):
    _FAKE_NSS.clear()
    prov = _FakeProv(auto=auto)
    monkeypatch.setattr("app.hub.provision.pwd", _FakePwd)
    monkeypatch.setattr("app.hub.users.pwd", _FakePwd)
    client.app.state.provisioner = prov
    return prov


def test_pot_owner_auto_os_provisioned(client, monkeypatch):
    """Hosted pot: the owner's sign-in creates + binds a Linux account —
    terminal demotion needs a kernel identity and a single-tenant pot
    has no admin to click 'os-provision' for them."""
    monkeypatch.setenv("SORCERY_INSTANCE_OWNER", "fb-uid-1")
    prov = _install_fake_provisioner(client, monkeypatch)
    install(client, FakeVerifier())
    r = fb_login(client)
    assert r.status_code == 200, r.text
    assert r.json()["user"]["os_username"] == "ada"
    assert prov.calls == ["ada"]


def test_auto_os_provision_config_alone_binds(client, monkeypatch):
    """os_provision.auto is honored outside pots too — dedicated Linux
    servers opt every new sign-in into account creation."""
    prov = _install_fake_provisioner(client, monkeypatch, auto=True)
    install(client, FakeVerifier())
    r = fb_login(client)
    assert r.status_code == 200, r.text
    assert r.json()["user"]["os_username"] == "ada"
    assert prov.calls == ["ada"]


def test_normal_login_stays_unbound(client, monkeypatch):
    prov = _install_fake_provisioner(client, monkeypatch)
    install(client, FakeVerifier())
    r = fb_login(client)
    assert r.status_code == 200, r.text
    assert r.json()["user"].get("os_username") is None
    assert prov.calls == []


def test_firebase_bad_token_denied(client):
    install(client, FakeVerifier(fail=True))
    assert fb_login(client).status_code == 401
    assert client.app.state.users.count() == 0


# -- Labs account gate (Firestore users/{uid} is the authority) ---------------------


def test_firebase_login_without_labs_doc_denied(client):
    """A Firebase identity that never onboarded on Labs gets a 403 that
    carries where to go — not an orphan local account."""
    install(client, FakeVerifier(doc=None))
    r = fb_login(client)
    assert r.status_code == 403
    detail = r.json()["detail"]
    assert detail["code"] == "labs_account_required"
    assert detail["signup_url"]
    assert client.app.state.users.count() == 0


def test_firebase_login_denied_again_after_doc_deleted(client):
    """A previously-provisioned user whose Labs doc vanished is denied
    too — Firestore stays the authority, not the local row."""
    install(client, FakeVerifier())
    assert fb_login(client).status_code == 200
    install(client, FakeVerifier(doc=None))
    assert fb_login(client).status_code == 403


def test_firebase_doc_lookup_failure_blocks_new_user(client):
    """When the check itself fails we can't confirm the Labs account —
    refuse to mint an orphan."""
    install(client, FakeVerifier(doc_error=True))
    assert fb_login(client).status_code == 503
    assert client.app.state.users.count() == 0


def test_firebase_doc_lookup_failure_allows_existing_user(client):
    """The same failure must not strand an already-linked user — their
    Labs account was verified at provisioning time."""
    install(client, FakeVerifier())
    assert fb_login(client).status_code == 200
    install(client, FakeVerifier(doc_error=True))
    assert fb_login(client).status_code == 200


# -- auth_mode gates ----------------------------------------------------------------


def test_mode_reports_auth_mode(client):
    r = client.get("/api/auth/mode")
    assert r.status_code == 200
    assert r.json()["auth_mode"] == "firebase"
    assert r.json()["firebase"] is True
    assert r.json()["labs_url"]


def test_local_login_endpoint_is_gone(client):
    r = client.post(
        "/api/auth/login", json={"username": "root", "password": "root-password-1"}
    )
    assert r.status_code == 404


def test_local_signup_endpoint_is_gone(client):
    r = client.post(
        "/api/auth/signup", json={"username": "x", "password": "long-enough-1"}
    )
    assert r.status_code == 404
    assert client.get("/api/auth/mode").json()["signup"] is False


def test_admin_user_creation_endpoint_is_gone(client):
    """Every user arrives through their Sorcery account — operator-side
    password user creation was removed with manual auth (405: the path
    still exists for GET, the POST method is gone)."""
    admin = client.app.state.users.create("root", "root-password-1", is_admin=True)
    sess = client.app.state.sessions.issue(admin["id"])
    r = client.post(
        "/api/admin/users",
        json={"username": "local-acct", "password": "long-enough-1"},
        headers={"Authorization": f"Bearer {sess['token']}"},
    )
    assert r.status_code == 405


def _push(client, sess, fb_token="fb.jwt.token"):
    return client.post(
        "/api/profile/avatar/labs",
        files={"file": ("a.svg", b"<svg/>", "image/svg+xml")},
        headers={
            "Authorization": f"Bearer {sess}",
            "x-firebase-token": fb_token,
        },
    )


def test_push_avatar_to_labs(client, monkeypatch):
    """A linked user's avatar change mirrors to Labs through the
    uploadLabsAvatar callable: the backend re-verifies the Firebase
    token, hands the bytes to the function (which writes the object AND
    the doc atomically), and stamps the returned generation as the sync
    marker so next login doesn't re-download."""
    verifier = FakeVerifier()
    install(client, verifier)
    login = fb_login(client).json()
    r = _push(client, login["token"])
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] and body["doc_patched"] is True
    assert body["photo_url"].endswith("alt=media&token=dt-1")
    assert verifier.upload_call == {
        "uid": "fb-uid-1",
        "token": "fb.jwt.token",
        "ctype": "image/svg+xml",
        "data": b"<svg/>",
    }
    # the pushed generation is the new sync marker
    user_dir = client.app.state.user_ctx.user_dir(login["user"]["id"])
    assert (user_dir / "avatar.src").read_text() == "labs:999"


def test_push_avatar_unlinked_account_denied(client):
    """A local (non-Firebase) account has no users/{uid} path — 409."""
    admin = client.app.state.users.create("root", "root-password-1", is_admin=True)
    sess = client.app.state.sessions.issue(admin["id"])
    assert _push(client, sess["token"]).status_code == 409


def test_push_avatar_bad_firebase_token_denied(client):
    install(client, FakeVerifier())
    sess = fb_login(client).json()["token"]
    install(client, FakeVerifier(fail=True))
    assert _push(client, sess).status_code == 403


def test_push_avatar_mismatched_uid_denied(client):
    """The Firebase token must belong to the linked uid — a token for
    someone else can't write into this account's storage path."""
    install(client, FakeVerifier())
    sess = fb_login(client).json()["token"]
    install(
        client,
        FakeVerifier(claims={"sub": "fb-uid-2", "email": "x@x", "name": "x"}),
    )
    assert _push(client, sess).status_code == 403


# -- Labs profile read/write (Firestore users/{uid} is canonical) -------------------


def _labs_headers(sess, fb_token="fb.jwt.token"):
    return {
        "Authorization": f"Bearer {sess}",
        "x-firebase-token": fb_token,
    }


def test_labs_profile_read_returns_doc(client):
    install(client, FakeVerifier())
    sess = fb_login(client).json()["token"]
    r = client.get("/api/profile/labs", headers=_labs_headers(sess))
    assert r.status_code == 200
    assert r.json()["doc"]["name"] == "Ada"


def test_labs_profile_unlinked_denied(client):
    admin = client.app.state.users.create("root", "root-password-1", is_admin=True)
    sess = client.app.state.sessions.issue(admin["id"])
    r = client.get("/api/profile/labs", headers=_labs_headers(sess["token"]))
    assert r.status_code == 409


def test_labs_profile_missing_doc_404s(client):
    install(client, FakeVerifier())
    sess = fb_login(client).json()["token"]
    install(client, FakeVerifier(doc=None))
    r = client.get("/api/profile/labs", headers=_labs_headers(sess))
    assert r.status_code == 404


def test_labs_profile_update_patches_only_editable(client, monkeypatch):
    """Profile edits go through the updateLabsUserDoc callable over the
    editable set only — plan/createdAt never reach the function even
    if the caller smuggles them in the body."""
    verifier = FakeVerifier()
    install(client, verifier)
    sess = fb_login(client).json()["token"]
    r = client.put(
        "/api/profile/labs",
        json={"fields": {"bio": "genomics", "plan": "enterprise", "createdAt": "x"}},
        headers=_labs_headers(sess),
    )
    assert r.status_code == 200, r.text
    assert r.json()["patched"] == ["bio"]
    assert verifier.update_call == {
        "uid": "fb-uid-1",
        "fields": {"bio": "genomics"},
    }


def test_labs_profile_update_requires_fields(client):
    install(client, FakeVerifier())
    sess = fb_login(client).json()["token"]
    r = client.put(
        "/api/profile/labs",
        json={"fields": {"not_a_field": "x"}},
        headers=_labs_headers(sess),
    )
    assert r.status_code == 400


# -- avatar source allowlist (SSRF guard) -------------------------------------

import httpx

PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 32


def _resp(status, data=b"", ctype="image/png"):
    return httpx.Response(
        status,
        content=data,
        headers={"content-type": ctype},
        request=httpx.Request("GET", "https://x"),
    )


def _claims(uid, picture):
    return {
        "sub": uid,
        "email": f"{uid}@x.io",
        "name": uid,
        "picture": picture,
    }


def test_avatar_sync_blocks_off_allowlist_url(client, monkeypatch):
    """picture = link-local metadata — the sync must not fetch it and
    avatar.img must not be written (SSRF regression)."""
    calls = []
    monkeypatch.setattr(
        "app.routes.auth.auth_router.httpx.get",
        lambda url, **kw: calls.append(url)
        or _resp(200, b"creds", "text/plain"),
    )
    install(
        client,
        FakeVerifier(
            claims=_claims(
                "fb-uid-9", "http://169.254.169.254/latest/meta-data"
            )
        ),
    )
    r = fb_login(client)
    assert r.status_code == 200
    assert calls == []
    user_dir = client.app.state.user_ctx.user_dir(r.json()["user"]["id"])
    assert not (user_dir / "avatar.img").exists()


def test_avatar_sync_rejects_non_image_body(client, monkeypatch):
    """An allowlisted host answering text/plain is still not an avatar."""
    url = "https://lh3.googleusercontent.com/a/photo"
    monkeypatch.setattr(
        "app.routes.auth.auth_router.httpx.get",
        lambda u, **kw: _resp(200, b"not-an-image", "text/plain"),
    )
    install(client, FakeVerifier(claims=_claims("fb-uid-10", url)))
    r = fb_login(client)
    assert r.status_code == 200
    user_dir = client.app.state.user_ctx.user_dir(r.json()["user"]["id"])
    assert not (user_dir / "avatar.img").exists()


def test_avatar_sync_downloads_allowlisted_image(client, monkeypatch):
    """The happy path still works — allowed host, image body, marker set."""
    url = "https://lh3.googleusercontent.com/a/photo"
    monkeypatch.setattr(
        "app.routes.auth.auth_router.httpx.get",
        lambda u, **kw: _resp(200, PNG),
    )
    install(client, FakeVerifier(claims=_claims("fb-uid-11", url)))
    r = fb_login(client)
    assert r.status_code == 200
    user_dir = client.app.state.user_ctx.user_dir(r.json()["user"]["id"])
    assert (user_dir / "avatar.img").read_bytes() == PNG
    assert (user_dir / "avatar.src").read_text() == f"pic:{url}"


# -- auth hardening: provider gate, username derivation, admin bootstrap ---------


def test_anonymous_provider_rejected_on_firebase_route(client):
    """Anonymous sessions are guest credentials — /firebase must refuse
    them even when the Labs-doc lookup can't run (the gate this bypassed)."""
    install(client, FakeVerifier(claims={
        "sub": "anon-uid-1",
        "firebase": {"sign_in_provider": "anonymous"},
    }, doc_error=True))  # labs unreachable — the old bypass path
    r = fb_login(client)
    assert r.status_code == 403


def test_labs_canonical_username_wins(client):
    """Firestore is the account authority — users/{uid}.username beats
    every token-derived candidate."""
    install(client, FakeVerifier(
        claims={"sub": "uid-labs", "email": "someone@else.com",
                "name": "Someone"},
        doc_fields={"username": "canonical.name"},
    ))
    r = fb_login(client)
    assert r.status_code == 200
    assert r.json()["user"]["app_username"] == "canonical.name"


def test_unverified_email_not_used_for_username(client):
    """email_verified:false means the address is a claim, not a fact —
    fall through to the display name instead."""
    install(client, FakeVerifier(claims={
        "sub": "uid-unverified",
        "email": "mallory@evil.com",
        "email_verified": False,
        "name": "Mallory",
    }))
    r = fb_login(client)
    assert r.status_code == 200
    assert r.json()["user"]["app_username"] == "Mallory"


def test_email_plus_alias_stripped(client):
    """jane+lab@x provisions as 'jane' — the +tag never reaches the
    username (matches Labs' usernameFrom)."""
    install(client, FakeVerifier(claims={
        "sub": "uid-plus",
        "email": "jane+lab@example.com",
        "name": "Jane",
    }))
    r = fb_login(client)
    assert r.status_code == 200
    assert r.json()["user"]["app_username"] == "jane"


def test_github_handle_preferred_over_display_name(client):
    """A provider login handle is a far better username than the display
    name when the token carries one."""
    install(client, FakeVerifier(claims={
        "sub": "uid-gh",
        "name": "Ada Lovelace",
        "firebase": {"identities": {"github.com": ["ada-l"]}},
    }))
    r = fb_login(client)
    assert r.status_code == 200
    assert r.json()["user"]["app_username"] == "ada-l"


def test_numeric_provider_identity_is_not_used_as_handle(client):
    """Stock Firebase GitHub tokens put the numeric provider uid in
    identities — that is not a username and must fall through to the
    display name."""
    install(client, FakeVerifier(claims={
        "sub": "uid-gh-num",
        "name": "Ada Lovelace",
        "firebase": {"identities": {"github.com": ["12345678"]}},
    }))
    r = fb_login(client)
    assert r.status_code == 200
    assert r.json()["user"]["app_username"] == "AdaLovelace"


def test_username_collision_retries_next_suffix(client):
    """A taken derived name must not fail the login — the next suffix
    is tried instead of surfacing a 409."""
    client.app.state.users.create("ada", "ada-password-123")
    install(client, FakeVerifier())  # email ada@example.com → 'ada'
    r = fb_login(client)
    assert r.status_code == 200
    assert r.json()["user"]["app_username"] == "ada-2"


def test_only_first_user_is_bootstrap_admin(client):
    """admin_if_first is atomic — the second provisioned account is a
    regular user, not a second bootstrap admin."""
    install(client, FakeVerifier())
    r1 = fb_login(client)
    assert r1.json()["user"]["is_admin"] is True
    install(client, FakeVerifier(claims={
        "sub": "fb-uid-2", "email": "bob@example.com", "name": "Bob",
    }))
    r2 = fb_login(client)
    assert r2.status_code == 200
    assert r2.json()["user"]["is_admin"] is False


def test_firebase_login_rate_limited(client, monkeypatch):
    """The per-IP throttle caps session minting — env-tunable, defaults
    generous enough for real use."""
    from app.routes.auth import auth_router as auth_mod
    monkeypatch.setattr(
        auth_mod, "_firebase_throttle", auth_mod._LoginThrottle(1))
    install(client, FakeVerifier())
    assert fb_login(client).status_code == 200
    assert fb_login(client).status_code == 429


# -- team invites (problems/multi_user/TEAM_INVITES.md) ------------------------


def _admin_token(client):
    install(client, FakeVerifier())
    r = fb_login(client)
    assert r.status_code == 200
    return r.json()["token"]


def _invite(client, tok, email, **kw):
    return client.post(
        "/api/admin/invites",
        json={"email": email, **kw},
        headers={"Authorization": f"Bearer {tok}"},
    )


def _login_as(client, uid, email, verified=True, provider="google.com"):
    install(client, FakeVerifier(claims={
        "sub": uid, "email": email, "email_verified": verified,
        "name": email.split("@")[0],
        "firebase": {"sign_in_provider": provider},
    }))
    return fb_login(client)


def test_invite_claim_grants_admin_and_org(client):
    tok = _admin_token(client)
    org = client.post("/api/orgs", json={"name": "core"},
                      headers={"Authorization": f"Bearer {tok}"})
    org_id = org.json()["org"]["id"]
    r = _invite(client, tok, "newbie@example.com", is_admin=True,
                org_id=org_id, role="admin")
    assert r.status_code == 200, r.text
    r = _login_as(client, "uid-newbie", "newbie@example.com")
    assert r.status_code == 200, r.text
    assert r.json()["user"]["is_admin"] is True
    # invite consumed exactly once
    inv = client.get("/api/admin/invites",
                     headers={"Authorization": f"Bearer {tok}"}).json()["invites"]
    assert inv[0]["state"] == "consumed"
    # org membership with preset role landed without any admin action
    mem = client.get(
        f"/api/orgs/{org_id}/members",
        headers={"Authorization": f"Bearer {tok}"}).json()["members"]
    roles = {m["user_id"]: m["role"] for m in mem}
    assert roles[r.json()["user"]["id"]] == "admin"


def test_invite_unverified_email_never_claims(client):
    tok = _admin_token(client)
    assert _invite(client, tok, "vic@example.com").status_code == 200
    r = _login_as(client, "uid-vic", "vic@example.com", verified=False,
                  provider="github.com")
    assert r.status_code == 200
    assert r.json()["user"]["is_admin"] is False
    inv = client.get("/api/admin/invites",
                     headers={"Authorization": f"Bearer {tok}"}).json()["invites"]
    assert inv[0]["state"] == "pending"  # untouched — still claimable


def test_invite_mismatched_email_never_claims(client):
    tok = _admin_token(client)
    _invite(client, tok, "alice@example.com", is_admin=True)
    r = _login_as(client, "uid-mallory", "mallory@example.com")
    assert r.status_code == 200
    assert r.json()["user"]["is_admin"] is False


def test_revoked_invite_never_claims(client):
    tok = _admin_token(client)
    inv = _invite(client, tok, "bob@example.com", is_admin=True).json()["invite"]
    d = client.delete(f"/api/admin/invites/{inv['id']}",
                      headers={"Authorization": f"Bearer {tok}"})
    assert d.status_code == 200
    r = _login_as(client, "uid-bob", "bob@example.com")
    assert r.status_code == 200
    assert r.json()["user"]["is_admin"] is False


def test_duplicate_pending_invite_409(client):
    tok = _admin_token(client)
    assert _invite(client, tok, "dup@example.com").status_code == 200
    assert _invite(client, tok, "dup@example.com").status_code == 409


def test_invite_endpoints_require_admin(client):
    tok = _admin_token(client)
    r = _login_as(client, "uid-plain", "plain@example.com")
    plain = r.json()["token"]
    assert _invite(client, plain, "x@example.com").status_code == 403
    assert client.get(
        "/api/admin/invites",
        headers={"Authorization": f"Bearer {plain}"}).status_code == 403
