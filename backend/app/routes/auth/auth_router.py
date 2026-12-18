# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Auth routes — firebase / logout / me.

Sign-in is Sorcery-account (Firebase) ONLY — there is no local
username+password surface anywhere in the product. Accounts are created
on Sorcery Labs (Firestore users/{uid} is canonical); the first firebase
sign-in on a deployment auto-provisions the linked local user.
"""

import logging
import os
import re
import secrets
import threading
import time
from collections import deque

log = logging.getLogger(__name__)

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from ...core.desktop import desktop_mode, edition, pot_owner_uid
from ...deps import CurrentUser, audit_actor, require_auth
from ...hub.firebase import (
    FirebaseTokenError,
    FirebaseVerifier,
    labs_base_url,
)
from ...hub.secrets import SecretError
from ...hub.users import UserError

router = APIRouter(prefix="/api/auth", tags=["auth"])


class FirebaseBody(BaseModel):
    id_token: str = Field(min_length=1, max_length=8192)


class GuestBody(BaseModel):
    """Optional Firebase anonymous-auth token — when present the guest
    session binds to that anonymous uid (its own account, own data)
    instead of the shared local guest row."""
    id_token: str | None = Field(default=None, max_length=8192)


def _audit(request: Request, **kw) -> None:
    request.app.state.audit.emit(**{**audit_actor(request), **kw})


@router.get("/mode")
def mode(request: Request) -> dict:
    """Public capability probe — lets the login page render the right
    sign-in surface without a round-trip 403. Sign-in is Firebase-only;
    `auth_mode` is reported as "firebase" for older clients."""
    ed = edition()
    # feature flags per edition — the frontend keys settings surfaces off
    # this map instead of reimplementing tier logic. standalone/desktop
    # is single-user self-serve; server is multi-user without the console
    # chrome; teams/enterprise get the full admin surface.
    features = {
        "admin_console": False,
        "guest_login": desktop_mode(),
        "org_teams": False,
        "os_provision": False,
        "remote_access": True,
        "multi_user": False,
    }
    return {
        "desktop": desktop_mode(),
        # product tier — teams/enterprise surface the admin console;
        # server keeps the API but hides the panel (older clients
        # ignore this field)
        "edition": ed,
        "features": features,
        # standalone installs may offer a credential-free "skip login"
        # guest session — server/teams/enterprise always require a
        # Sorcery account, so the UI only renders the button here
        "guest": desktop_mode(),
        "signup": False,
        "auth_mode": "firebase",
        "firebase": True,
        # where firebase sign-ins without a Labs account get sent —
        # account creation lives on sorcery-labs (Firestore is canonical)
        "labs_url": labs_base_url(request.app.state.config),
    }


def _firebase_verifier(request: Request) -> FirebaseVerifier:
    v = getattr(request.app.state, "firebase_verifier", None)
    if v is None:
        v = FirebaseVerifier.from_config(request.app.state.config)
        if v is None:
            raise HTTPException(
                503, "firebase auth not configured on this deployment"
            )
        request.app.state.firebase_verifier = v
    return v


def _slug_base(raw: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_.@-]+", "", raw).strip(".-_")[:60]


def _email_local(claims: dict) -> str:
    """Email local-part for username derivation — only when the provider
    verified it (email_verified is not explicitly False; absent means
    'unknown', which we still accept since Google/GitHub verify
    implicitly). The +tag is stripped first, matching Labs'
    usernameFrom — 'jane+lab@x' and 'jane.lab@x' must not collide."""
    email = claims.get("email") or ""
    if "@" not in email or claims.get("email_verified") is False:
        return ""
    return email.split("@", 1)[0].split("+", 1)[0]


def _handle_claims(claims: dict) -> str:
    """Best non-email identity handle in the token — OIDC
    preferred_username/user_name first, then a provider login from
    sign_in_attributes when present. firebase.identities is only a
    last-resort hint and is skipped when it is a numeric provider uid —
    stock GitHub tokens put the provider's numeric id there, not the
    login handle."""
    for key in ("preferred_username", "user_name", "nickname"):
        v = claims.get(key)
        if isinstance(v, str) and v.strip():
            return v.strip()
    firebase = claims.get("firebase") or {}
    attrs = firebase.get("sign_in_attributes") or {}
    for key in ("login", "username", "preferred_username"):
        v = attrs.get(key)
        if isinstance(v, str) and v.strip():
            return v.strip()
    ids = firebase.get("identities") or {}
    for provider, values in ids.items():
        if provider in ("google.com", "email", "phone", "anonymous"):
            continue
        if isinstance(values, list) and values and isinstance(values[0], str):
            handle = values[0].strip()
            if handle and not handle.isdigit():
                return handle
    return ""


def _username_candidates(claims: dict, labs_doc: dict | None) -> list[str]:
    """Ordered username candidates, each base expanded to base, base-2 …
    base-10. Labs' canonical username wins (Firestore is the account
    authority — Studio must not invent a different handle), then the
    verified-email local-part, the provider handle (GitHub login), the
    display name, and finally the uid fallback that made 'user-XXX'."""
    bases: list[str] = []

    def add(raw) -> None:
        s = _slug_base(raw if isinstance(raw, str) else "")
        if s and s not in bases:
            bases.append(s)

    add((labs_doc or {}).get("username"))
    add(_email_local(claims))
    add(_handle_claims(claims))
    add(claims.get("name"))
    add(f"user-{(claims.get('sub') or '')[:8]}")
    out: list[str] = []
    for b in bases:
        out.append(b)
        out.extend(f"{b}-{i}" for i in range(2, 11))
    return out


class _LoginThrottle:
    """Per-IP sliding-window limiter for the session-minting endpoints —
    in-memory and per-process, which is the right granularity for dampening
    credential/guest spam on a single replica."""

    def __init__(self, limit: int, window_s: float = 60.0) -> None:
        self.limit = limit
        self.window = window_s
        self._hits: dict[str, deque] = {}
        self._lock = threading.Lock()

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            dq = self._hits.setdefault(key, deque())
            while dq and now - dq[0] > self.window:
                dq.popleft()
            if len(dq) >= self.limit:
                return False
            dq.append(now)
            if len(self._hits) > 4096:  # bound memory under IP churn
                for k in [
                    k for k, v in self._hits.items()
                    if not v or now - v[-1] > self.window
                ]:
                    self._hits.pop(k, None)
            return True


_FIREBASE_RPM = int(os.environ.get("SORCERY_AUTH_FIREBASE_RPM", "120"))
_GUEST_RPM = int(os.environ.get("SORCERY_AUTH_GUEST_RPM", "30"))
_firebase_throttle = _LoginThrottle(_FIREBASE_RPM)
_guest_throttle = _LoginThrottle(_GUEST_RPM)


def _throttle_key(request: Request) -> str:
    meta = audit_actor(request)
    return meta.get("source_ip") or (request.client.host if request.client else "?")


def _throttled(throttle: _LoginThrottle, request: Request) -> None:
    if not throttle.allow(_throttle_key(request)):
        raise HTTPException(429, "too many sign-in attempts — slow down")


# avatar sources we will actually fetch — the Labs storage token URL
# and the Google/GitHub provider-photo hosts. The `picture` claim is
# user-controlled (Firebase lets an account set photoURL to any
# string), so without an allowlist the sync fetch is SSRF: aim it at
# link-local/internal addresses and the response comes back as the
# user's avatar.
_AVATAR_HOSTS = {
    "firebasestorage.googleapis.com",  # Labs users/{uid}/avatar token URL
    "avatars.githubusercontent.com",    # GitHub provider photo
}


def _avatar_url_ok(url: str, emulator_host: str | None) -> bool:
    try:
        u = httpx.URL(url)
    except httpx.InvalidURL:
        return False
    host = (u.host or "").lower()
    if u.scheme == "https":
        return host in _AVATAR_HOSTS or host.endswith(
            ".googleusercontent.com"
        )
    # dev: the storage emulator serves the Labs avatar over plain http
    # on loopback — no other http URL may ever be fetched
    return bool(emulator_host) and u.scheme == "http" and host in {
        "localhost",
        "127.0.0.1",
        "::1",
        "[::1]",
    }


def _looks_like_image(ctype: str, data: bytes) -> bool:
    """A metadata/internal response (text/plain, json, ...) must never
    become avatar.img — verify it actually is an image."""
    if ctype.split(";")[0].strip().lower().startswith("image/"):
        return True
    return data.startswith(
        (
            b"\x89PNG", b"\xff\xd8\xff", b"GIF8", b"RIFF",  # png jpg gif webp
            b"<svg", b"<?xml",  # the Labs beam avatar is SVG
        )
    )


def _sync_firebase_profile(
    request: Request,
    user: dict,
    claims: dict,
    verifier: FirebaseVerifier,
    labs_doc: dict | None,
    id_token: str = "",
) -> None:
    """Pull the Sorcery account's profile facts into the local profile:
    display_name/email (Labs doc first — Firestore is canonical — then
    token claims), and the avatar the user actually has on sorcery-labs —
    the generated beam avatar stored at users/{uid}/avatar — else the
    provider photo, downloaded into the user's dir (served by
    GET /api/profile/avatar, so it keeps working offline).

    Marker semantics (user_dir/avatar.src): the identity of the source
    that produced avatar.img — "labs:<generation>" for the storage
    avatar (the URL never changes on overwrite, so the generation does
    the change detection) or "pic:<url>" for the provider photo. Absent
    marker = the local avatar is user-uploaded and never clobbered.
    avatar_url "" means the user cleared it — a source only comes back
    when it CHANGES, never by resurrection. avatar_removed on the Labs
    doc prunes a synced avatar outright."""
    store = request.app.state.user_ctx.store_for(user["id"])
    prof = store.get_profile(username=user["app_username"])
    user_dir = request.app.state.user_ctx.user_dir(user["id"])
    marker = user_dir / "avatar.src"

    try:
        src = marker.read_text() if marker.is_file() else None
    except OSError:
        src = None

    labs_doc = labs_doc or {}
    removed_on_labs = labs_doc.get("avatar_removed") is True

    candidates: list[tuple[str, str]] = []
    if not removed_on_labs:
        labs = verifier.labs_avatar(claims["sub"], id_token)
        if labs:
            candidates.append((f"labs:{labs['generation']}", labs["url"]))
        if claims.get("picture"):
            candidates.append((f"pic:{claims['picture']}", claims["picture"]))

    avatar_url: str | None = None
    if prof.get("avatar_url") is None or src:
        transport_error = False
        saw_missing = False
        for key, url in candidates:
            if src == key:
                break  # already synced from this source
            if not url:
                continue  # object exists but no fetchable URL — next candidate
            try:
                # the `picture` claim is user-controlled (Firebase lets a
                # user set photoURL to any string) — fetch only allowlist
                # hosts, no redirects, or this becomes SSRF-as-a-feature
                # (169.254.169.254's metadata doc saved as avatar.img and
                # handed back by GET /api/profile/avatar)
                if not _avatar_url_ok(
                    url, getattr(verifier, "emulator_host", None)
                ):
                    continue
                r = httpx.get(url, timeout=5.0, follow_redirects=False)
                if r.status_code == 404:
                    saw_missing = True
                    continue  # no Labs avatar / removed — next candidate
                r.raise_for_status()
                data = r.content
                if (
                    data
                    and len(data) <= 2 * 1024 * 1024
                    and _looks_like_image(
                        r.headers.get("content-type", ""), data
                    )
                ):
                    (user_dir / "avatar.img").write_bytes(data)
                    marker.write_text(key)
                    avatar_url = f"/api/profile/avatar?v={int(time.time())}"
                    break
            except (httpx.HTTPError, OSError):
                transport_error = True
                continue  # photo sync is best-effort — next candidate
        else:
            # every source definitively gone (404 / removed) — prune a
            # synced avatar; on transport failure keep the stale copy
            if src and not transport_error and (saw_missing or not candidates):
                try:
                    (user_dir / "avatar.img").unlink(missing_ok=True)
                    # "removed" stays a source-marker so a re-added labs
                    # avatar still syncs back in on a later login
                    marker.write_text("removed")
                except OSError:
                    pass
                avatar_url = ""

    # name_auto records the last auto-derived value — while display_name
    # still holds it (or is empty) the Labs-canonical name may refresh
    # it; once the user types their own name it never gets clobbered
    auto_name = (
        labs_doc.get("name")
        or claims.get("name")
        or ((labs_doc.get("email") or claims.get("email") or "")
            .split("@")[0] or None)
    )
    if isinstance(auto_name, str):
        auto_name = auto_name.strip() or None
    display = prof.get("display_name")
    still_auto = not display or display == prof.get("name_auto")
    name = auto_name if still_auto else None
    store.update_profile(
        name,
        None,
        username=user["app_username"],
        avatar_url=avatar_url,
        email=labs_doc.get("email") or claims.get("email"),
        name_auto=auto_name if still_auto else None,
    )


def _provision_gateway_key(
    request: Request, verifier: FirebaseVerifier, uid: str,
    id_token: str, user_id: str
) -> None:
    """Mint a per-account sk-gw-* for the signed-in Labs uid via the
    getMyGatewayKey callable and store it per local user
    ('gateway:api_key:u:<user_id>') — the agent loop stamps every turn
    with the session's user_id and the provider resolves that key, so
    each signed-in account bills itself even with several accounts on
    one deployment. The deployment-scope 'gateway:api_key' is also
    refreshed (fallback for local-only accounts + model listing).
    'gateway:api_key_uid(:u:<user_id>)' markers record which uid each
    key belongs to — a linked account whose mint fails keeps NO key
    and fails closed rather than billing whoever logged in last.
    Every login mints a fresh key (rotation by reissue — prior keys
    keep working until revoked server-side). Best-effort only:
    billing-key provisioning must never break sign-in."""
    secrets_svc = getattr(request.app.state, "secrets", None)
    fn = getattr(verifier, "functions", None)
    if secrets_svc is None or fn is None:
        return
    try:
        owner_unclaimed = False
        try:
            owner = secrets_svc.resolve("gateway:api_key_uid")
        except SecretError as e:
            if e.status_code != 404:
                log.warning(
                    "gateway key ownership lookup failed for %s: %s",
                    uid, e.detail)
                return
            owner = None
            owner_unclaimed = True  # genuinely unset
        except Exception as e:
            log.warning(
                "gateway key ownership lookup failed for %s: %s", uid, e)
            return
        # mark the account as billing-linked BEFORE the mint attempt —
        # a linked account with no key resolves fail-closed instead of
        # silently billing another account's deployment key
        secrets_svc.put(
            f"gateway:api_key_uid:u:{user_id}", uid,
            scope="user", scope_id=user_id,
            created_by=f"firebase:{uid}",
        )
        r = fn.call("getMyGatewayKey", {}, token=id_token)
        api_key = (r or {}).get("api_key")
        if not api_key:
            log.warning("gateway key mint for %s: callable returned no key", uid)
            _drop_stale_key(secrets_svc, uid, owner)
            return
        # verify the key's billing identity before persisting it anywhere:
        # /v1/credits echoes the uid the key is bound to, and a mismatch
        # means usage would bill a different account than the signed-in
        # user. No gateway configured means there is no verification
        # endpoint to ask — the key is also unusable for inference then,
        # so persisting it is harmless.
        gw = (os.environ.get("SORCERY_GATEWAY_URL")
              or request.app.state.config.get("gateway_url") or "")
        if gw:
            try:
                r2 = httpx.get(
                    f"{gw.rstrip('/')}/v1/credits",
                    headers={"authorization": f"Bearer {api_key}"},
                    timeout=10.0,
                )
                r2.raise_for_status()
                bound = (r2.json() or {}).get("user_id")
            except Exception as e:
                log.warning(
                    "gateway key verification failed for %s: %s", uid, e)
                return
            if bound != uid:
                log.error(
                    "gateway key uid mismatch: minted key bills %s, "
                    "signed-in user is %s", bound, uid)
                return
        secrets_svc.put(
            f"gateway:api_key:u:{user_id}", api_key,
            scope="user", scope_id=user_id,
            created_by=f"firebase:{uid}",
        )
        # deployment-scope fallback (local-only accounts + model
        # listing): single-user desktop always owns it; on multi-user
        # tiers only claim it when unowned or already ours — otherwise
        # every login would re-point deployment billing at the most
        # recent sign-in
        if desktop_mode() or owner == uid or owner_unclaimed:
            secrets_svc.put(
                "gateway:api_key", api_key,
                scope="deployment", scope_id=None,
                created_by=f"firebase:{uid}",
            )
            secrets_svc.put(
                "gateway:api_key_uid", uid,
                scope="deployment", scope_id=None,
                created_by=f"firebase:{uid}",
            )
        log.info("gateway api key provisioned for uid %s (was %s)", uid, owner)
    except Exception as e:
        log.warning("gateway key provision failed for %s: %s", uid, e)
        _drop_stale_key(secrets_svc, uid, None)


def _drop_stale_key(secrets_svc, uid: str, owner: str | None) -> None:
    """Fail closed: when a mint fails for a uid that doesn't own the
    stored key, drop it — better no billing than billing the previous
    account. If the stored key already belongs to this uid, keep it."""
    if owner is None:
        try:
            owner = secrets_svc.resolve("gateway:api_key_uid")
        except Exception:
            owner = None
    if owner is None or owner == uid:
        return
    for ref in ("gateway:api_key", "gateway:api_key_uid"):
        try:
            secrets_svc.delete(ref)
        except Exception:
            pass
    log.warning("dropped stale gateway key owned by %s (login as %s)",
                owner, uid)


@router.post("/firebase")
def firebase_login(body: FirebaseBody, request: Request):
    """Sorcery account sign-in: verify the Firebase ID token (public-key
    verify only — no secret ships in the app), find-or-provision the
    linked local user, issue the normal session token. From here the
    workspaces, WS all work unchanged."""
    _throttled(_firebase_throttle, request)
    users = request.app.state.users
    os_id = users.current_os_identity()
    try:
        verifier = _firebase_verifier(request)
        claims = verifier.enrich(verifier.verify(body.id_token), body.id_token)
    except FirebaseTokenError:
        _audit(
            request,
            actor_user_id="firebase",
            category="auth",
            action="firebase_login",
            result="denied",
            **os_id,
        )
        raise HTTPException(401, "invalid firebase token")

    uid = claims["sub"]
    provider = (claims.get("firebase") or {}).get("sign_in_provider")

    # anonymous Firebase sessions are guest credentials — they belong to
    # /api/auth/guest. Letting one through here would bypass the
    # Labs-account gate whenever the doc lookup can't run.
    if provider == "anonymous":
        _audit(
            request,
            actor_user_id="firebase",
            category="auth",
            action="firebase_login",
            result="denied",
            **os_id,
        )
        raise HTTPException(
            403, "anonymous sessions must use the guest sign-in")

    # Sign-ins arriving over the remote-access tunnel belong to the
    # instance owner: the relay lets strangers attach with pair codes,
    # but those are meant to redeem (POST /api/remote/pair → owner
    # session), not mint foreign accounts. When the owner's uid is
    # known (pushed reg token), a tunneled firebase login for anyone
    # else is refused — direct/local logins are untouched.
    remote = getattr(request.app.state, "remote", None)
    owner_uid = getattr(remote, "owner_uid", "") if remote else ""
    # FAIL CLOSED: an empty owner_uid means the owner's identity was
    # never verified — a tunneled stranger must not slip through the
    # gap simply because the token push hasn't landed yet.
    if (request.headers.get("x-remote-tun")
            and (not owner_uid or uid != owner_uid)):
        _audit(
            request,
            actor_user_id="firebase",
            category="auth",
            action="firebase_login",
            result="denied",
            **os_id,
        )
        raise HTTPException(
            403, "remote sessions must sign in as the studio owner")

    # Hosted pot: potctl stamps SORCERY_INSTANCE_OWNER with the brewing
    # user's uid — the instance is single-tenant, so any other Labs
    # account is refused outright. Without this, the FIRST stranger to
    # sign in would even win the admin_if_first bootstrap below.
    pot_owner = pot_owner_uid()
    if pot_owner and uid != pot_owner:
        _audit(
            request,
            actor_user_id="firebase",
            category="auth",
            action="firebase_login",
            result="denied",
            **os_id,
        )
        raise HTTPException(
            403, "this instance belongs to a different account")

    user = users.get_by_firebase_uid(uid)

    # Sorcery Labs is the account authority — a Firebase identity only
    # counts once a users/{uid} doc exists there (signup lives on Labs;
    # Firestore is canonical). The lookup uses the caller's own id_token
    # (rules grant owner reads) — no admin creds ship in the app. A
    # Firebase user with no doc gets pointed at Labs instead of an
    # orphan local account.
    labs_doc: dict | None = None
    doc_known = True
    try:
        labs_doc = verifier.labs_user_doc(uid, body.id_token)
    except Exception:
        doc_known = False  # unreachable/perm error — can't confirm
    if doc_known and labs_doc is None:
        _audit(
            request,
            actor_user_id="firebase",
            category="auth",
            action="firebase_login",
            result="denied",
            **os_id,
        )
        raise HTTPException(
            403,
            detail={
                "code": "labs_account_required",
                "message": "no Sorcery account yet — create one on Sorcery Labs",
                "signup_url": f"{labs_base_url(request.app.state.config)}/login",
            },
        )
    if not doc_known and user is None:
        # can't confirm the Labs account and there'd be no local user
        # either — fail rather than mint an orphan
        raise HTTPException(
            503, "couldn't reach Sorcery Labs — try again in a moment"
        )

    if user is not None and not user["is_active"]:
        _audit(
            request,
            actor_user_id=user["id"],
            category="auth",
            action="firebase_login",
            result="denied",
            **os_id,
        )
        raise HTTPException(401, "account deactivated")
    if user is None:
        # first touch auto-provisions — desktop self-serve makes every
        # sign-in admin (the machine's owner); on server tier the FIRST
        # user becomes admin, decided atomically inside create_firebase
        # so concurrent first-logins can't both win the bootstrap
        user = None
        last_err: UserError | None = None
        for name in _username_candidates(claims, labs_doc):
            try:
                user = users.create_firebase(
                    name,
                    uid,
                    is_admin=desktop_mode() or bool(pot_owner),
                    auth_provider=provider,
                    admin_if_first=True,
                )
                break
            except UserError as e:
                if getattr(e, "code", None) == "username_taken":
                    last_err = e
                    continue  # lost the race — try the next suffix
                raise HTTPException(e.status_code, e.detail)
        if user is None:
            detail = last_err.detail if last_err else "username unavailable"
            raise HTTPException(409, detail)
        request.app.state.user_ctx.store_for(user["id"]).update_profile(
            None, f"avatar-{secrets.token_hex(8)}", username=user["app_username"]
        )
    # OS-account provisioning is enterprise-only and omitted in the open-source edition.
    _sync_firebase_profile(request, user, claims, verifier, labs_doc, body.id_token)
    # team-invite claim (problems/multi_user/TEAM_INVITES.md): a pending
    # invite keyed by this sign-in's VERIFIED email applies its preset
    # org/team/admin grants atomically, exactly once. Never blocks
    # sign-in — a claim failure degrades to a plain user the admin can
    # fix manually. Re-read the user row after a successful claim so the
    # response (and admin flag) reflects the grants.
    try:
        claimed = users.claim_invites(
            user["id"],
            claims.get("email") or "",
            provider=provider,
            email_verified=claims.get("email_verified"),
        )
    except Exception as e:
        log.warning("invite claim failed for uid %s: %s", uid, e)
        claimed = None
    if claimed:
        user = users.get(user["id"]) or user
    meta = audit_actor(request)
    sess = request.app.state.sessions.issue(
        user["id"], ip=meta["source_ip"], user_agent=meta["user_agent"]
    )
    _provision_gateway_key(request, verifier, uid, body.id_token,
                           user["id"])
    _audit(
        request,
        actor_user_id=user["id"],
        session_id=sess["session_id"],
        category="auth",
        action="firebase_login",
        **os_id,
    )
    return {"token": sess["token"], "session_id": sess["session_id"], "user": user}


def _guest_user(users):
    """Find-or-create the shared local guest account. The password is a
    throwaway random — nobody can ever verify against it, so the account
    is reachable ONLY through this endpoint. Names are claimed
    guest, guest-2, … skipping any row already bound to a Firebase
    identity so a real account named "guest" can't be hijacked."""
    for i in range(1, 100):
        name = "guest" if i == 1 else f"guest-{i}"
        row = users.get_by_username(name)
        if row is None:
            try:
                return users.create(
                    name,
                    secrets.token_urlsafe(24),
                    is_admin=desktop_mode(),
                )
            except UserError as e:
                raise HTTPException(e.status_code, e.detail)
        if row.get("firebase_uid"):
            continue  # a real account owns this name — try the next
        if not row["is_active"]:
            raise HTTPException(401, "account deactivated")
        return row
    raise HTTPException(503, "no guest account slot available")


def _issue_session(request: Request, user: dict, action: str) -> dict:
    meta = audit_actor(request)
    sess = request.app.state.sessions.issue(
        user["id"], ip=meta["source_ip"], user_agent=meta["user_agent"]
    )
    _audit(
        request,
        actor_user_id=user["id"],
        session_id=sess["session_id"],
        category="auth",
        action=action,
    )
    return {"token": sess["token"], "session_id": sess["session_id"], "user": user}


def _guest_firebase_login(request: Request, id_token: str) -> dict:
    """Guest via Firebase ANONYMOUS auth — the client called
    signInAnonymously() and sends the resulting id_token. The uid keys
    a real per-guest local account (own workspaces, own custom nodes)
    rather than the shared guest row. Only the anonymous provider is
    accepted — a regular Sorcery token must go through /firebase so the
    Labs-account gate can't be bypassed here."""
    users = request.app.state.users
    try:
        verifier = _firebase_verifier(request)
        claims = verifier.verify(id_token)
    except FirebaseTokenError:
        raise HTTPException(401, "invalid firebase token")
    provider = (claims.get("firebase") or {}).get("sign_in_provider")
    if provider != "anonymous":
        raise HTTPException(
            403, "guest login requires an anonymous Firebase session")
    uid = claims["sub"]
    user = users.get_by_firebase_uid(uid)
    if user is not None and user.get("auth_provider") != "anonymous":
        # rows minted before provider tracking — an anonymous uid can
        # only ever come from this guest path (/firebase rejects it at
        # the Labs-doc gate), so stamping is always correct
        users.set_auth_provider(user["id"], "anonymous")
        user = users.get(user["id"])
    if user is not None and not user["is_active"]:
        # the only way an anonymous guest lands here deactivated is the
        # labs-liveness false positive (no Labs doc exists to find) —
        # revive rather than strand the guest
        users.reactivate(user["id"])
        user = users.get(user["id"])
    if user is None:
        # admin_if_first stays off — a guest must never win the
        # first-user bootstrap; desktop_mode() still marks them admin
        # on the single-user tier where the admin surface doesn't exist
        user = None
        last_err: UserError | None = None
        for name in _username_candidates(claims, None):
            try:
                user = users.create_firebase(
                    name,
                    uid,
                    is_admin=desktop_mode(),
                    auth_provider="anonymous",
                )
                break
            except UserError as e:
                if getattr(e, "code", None) == "username_taken":
                    last_err = e
                    continue
                raise HTTPException(e.status_code, e.detail)
        if user is None:
            detail = last_err.detail if last_err else "username unavailable"
            raise HTTPException(409, detail)
    # seed the per-user profile — without this the row materializes later
    # with the backend OS username instead of the guest's app username
    request.app.state.user_ctx.store_for(user["id"]).update_profile(
        None, f"avatar-{secrets.token_hex(8)}", username=user["app_username"]
    )
    # anonymous guests have no Labs profile to sync and no gateway
    # entitlement to provision — straight to the session
    return _issue_session(request, user, "guest_login")


@router.post("/guest")
def guest_login(request: Request, body: GuestBody | None = None):
    """Skip-login for standalone (desktop) installs — mints a session
    with no Sorcery-account credential. With an anonymous Firebase
    id_token it binds to that guest uid; without one (Firebase not
    configured / anonymous provider off) it falls back to the shared
    local guest account. Deliberately 404 on server/teams/enterprise:
    multi-user tiers must keep Sorcery-account sign-in."""
    if not desktop_mode():
        raise HTTPException(404)
    _throttled(_guest_throttle, request)
    token = (body.id_token or "").strip() if body else ""
    if token:
        return _guest_firebase_login(request, token)
    return _issue_session(
        request, _guest_user(request.app.state.users), "guest_login")


@router.post("/logout")
def logout(request: Request, user: CurrentUser = Depends(require_auth)):
    token = request.headers["authorization"][7:].strip()
    request.app.state.sessions.revoke_token(token)
    _audit(
        request,
        actor_user_id=user.id,
        session_id=user.session_id,
        category="auth",
        action="logout",
    )
    return {"ok": True}


@router.get("/me")
def me(request: Request, user: CurrentUser = Depends(require_auth)):
    # firebase_uid rides along so the client can tell linked (Sorcery
    # Labs) accounts from local ones — profile sync features gate on it
    row = request.app.state.users.get(user.id) or {}
    return {
        "id": user.id,
        "username": user.username,
        "is_admin": user.is_admin,
        "session_id": user.session_id,
        "os_username": user.os_username,
        "home_dir": user.home_dir,
        "firebase_uid": row.get("firebase_uid"),
        "auth_provider": row.get("auth_provider"),
    }
