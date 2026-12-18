# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Firebase ID-token verification — public certs only, no secrets.

The desktop app can't carry a service-account key (it would be as
extractable as any other shipped secret), so we verify the JWT the same
way the Admin SDK does: RS256 signature over `header.payload` against
Google's published x509 certs, then aud/iss/exp/iat claim checks.

Key sources:
  - production: https://www.googleapis.com/robot/v1/metadata/x509/
    securetoken@system.gserviceaccount.com (kid → PEM cert)
  - emulator:   SORCERY_FIREBASE_AUTH_EMULATOR_HOST → signature check
    SKIPPED (same behavior as the Admin SDK against the auth emulator —
    local tokens aren't cryptographically verified); claims still checked

Project id comes from SORCERY_FIREBASE_PROJECT env or config.json
{"firebase": {"project_id": …}}. The verifier caches keys for an hour —
a kid miss forces one refetch (rotation) before failing.
"""

import base64
import json
import logging
import re
import time
from typing import Any

import httpx
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding

import os

from ..core import endpoints
from .functions_client import FunctionsClient

_CERTS_URL = (
    "https://www.googleapis.com/robot/v1/metadata/x509/"
    "securetoken@system.gserviceaccount.com"
)
_KEY_TTL = 3600.0  # refetch at most hourly (and once on kid miss)

log = logging.getLogger(__name__)


def _emulator_host(config: Any) -> str | None:
    """The auth-emulator host, or None. Emulator mode accepts UNSIGNED
    alg:"none" JWTs — a total auth bypass — so it takes an explicit dev
    opt-in (SORCERY_ALLOW_FIREBASE_EMULATOR=1), never just the presence
    of the host var. A stray SORCERY_FIREBASE_AUTH_EMULATOR_HOST in a
    prod env degrades to real RS256 verification instead."""
    host = os.environ.get("SORCERY_FIREBASE_AUTH_EMULATOR_HOST") or (
        (config.get("firebase") or {}) if config is not None else {}
    ).get("emulator_host")
    if not host:
        return None
    if os.environ.get("SORCERY_ALLOW_FIREBASE_EMULATOR") != "1":
        log.warning(
            "firebase emulator host %r ignored — set "
            "SORCERY_ALLOW_FIREBASE_EMULATOR=1 to accept unsigned "
            "emulator tokens (dev only)", host)
        return None
    return host


class FirebaseTokenError(Exception):
    """Any malformed / unverifiable / wrong-audience token → 401."""


def _slugify(v: str) -> str:
    """Same as slugify in sorcery-labs functions/src/corpus.ts — keeps
    our computed spell namespace identical to the callable's."""
    return re.sub(r"[^\w-]+", "", re.sub(r"\s+", "-", v.strip().lower()))


def _b64json(seg: str) -> dict[str, Any]:
    try:
        pad = "=" * (-len(seg) % 4)
        return json.loads(base64.urlsafe_b64decode(seg + pad))
    except (ValueError, UnicodeDecodeError):
        raise FirebaseTokenError("malformed token")


class FirebaseVerifier:
    """Verifies Firebase Auth ID tokens for one project. Inject a
    stand-in on app.state.firebase_verifier in tests."""

    def __init__(
        self,
        project_id: str,
        emulator_host: str | None = None,
        functions: FunctionsClient | None = None,
    ) -> None:
        self.project_id = project_id
        self.emulator_host = emulator_host
        self.functions = functions
        self._keys: dict[str, Any] = {}
        self._keys_at = 0.0
        self._ttl = _KEY_TTL

    @classmethod
    def from_config(cls, config: Any) -> "FirebaseVerifier | None":
        """Build from app config/env; None when Firebase isn't configured
        (firebase auth routes then 503 — misconfiguration, not a 404)."""
        fb = (config.get("firebase") or {}) if config is not None else {}
        project = os.environ.get("SORCERY_FIREBASE_PROJECT") or fb.get("project_id")
        if not project:
            return None
        emulator = _emulator_host(config)
        return cls(
            project,
            emulator,
            functions=FunctionsClient.from_config(config, project),
        )

    # -- labs data access: all through callable functions ---------------
    # No direct Firestore/Storage REST anywhere — the functions are the
    # only door. A missing FunctionsClient (no firebase config) raises,
    # same as a transport error: callers already treat "raised" as
    # 'couldn't look', distinct from a confirmed None.

    def _fn(self) -> FunctionsClient:
        if self.functions is None:
            raise RuntimeError("functions endpoint not configured")
        return self.functions

    def labs_user_doc(self, uid: str, id_token: str) -> dict[str, Any] | None:
        """The user's canonical Labs profile doc via getLabsUserDoc —
        None == doc provably absent; errors raise so the caller can tell
        'no account' from 'couldn't look'."""
        res = self._fn().call("getLabsUserDoc", {"uid": uid}, token=id_token)
        return (res or {}).get("doc") if (res or {}).get("exists") else None

    def labs_entitlement(self, uid: str, id_token: str) -> dict[str, Any] | None:
        """The credit entitlement doc via getEntitlement — balance in
        whole credits. Best-effort: None when the callable fails or no
        doc exists yet (a free user who never received credits), never
        raises — the plan UX falls back to plan-only gating then."""
        try:
            res = self._fn().call("getEntitlement", {"uid": uid}, token=id_token)
        except Exception:
            return None
        return (res or {}).get("doc") if (res or {}).get("exists") else None

    def labs_avatar(self, uid: str, id_token: str) -> dict[str, str] | None:
        """{generation, url} for users/{uid}/avatar via getLabsAvatar —
        generation is the change marker (path never changes on
        overwrite); url is a public token URL the caller can fetch
        directly. None == no avatar (or callable unreachable — callers
        treat both as 'no labs avatar')."""
        try:
            res = self._fn().call("getLabsAvatar", {"uid": uid}, token=id_token)
        except Exception:
            return None
        if not (res or {}).get("exists"):
            return None
        return {"generation": str(res["generation"]), "url": res["url"]}

    def labs_avatar_upload(
        self, uid: str, id_token: str, content_type: str, data: bytes
    ) -> dict[str, Any]:
        """Push an avatar to Labs via uploadLabsAvatar — writes the
        object AND patches users/{uid} photoURL/avatar_removed in one
        call. Returns {generation, photo_url}."""
        return self._fn().call(
            "uploadLabsAvatar",
            {
                "content_type": content_type,
                "data_b64": base64.b64encode(data).decode(),
            },
            token=id_token,
        )

    def labs_update_doc(
        self, uid: str, id_token: str, fields: dict[str, str]
    ) -> dict[str, Any]:
        """Owner-field patch on users/{uid} via updateLabsUserDoc —
        the function enforces the editable whitelist. Returns
        {ok, patched[]}; unknown/protected keys raise FunctionsError."""
        return self._fn().call(
            "updateLabsUserDoc", {"fields": fields}, token=id_token
        )

    def labs_instances(self, uid: str, id_token: str) -> list[dict[str, Any]]:
        """The caller's own pots via listInstances — owner-scoped
        callable; each row carries status/tier/slug plus `url` (the
        live endpoint, or the slug-derived link while still booting).
        Raises on callable failure so the route can 502."""
        res = self._fn().call("listInstances", {}, token=id_token)
        return list((res or {}).get("instances") or [])

    def labs_my_slug(self, uid: str, id_token: str) -> str | None:
        """The caller's spell namespace — mirrors slugOfUid in labs'
        corpus.ts: the profiles/{slug} mirror slug when one exists,
        else the slugified users/{uid}.username. None means the account
        has no username yet (publishSpell would refuse the same way)."""
        try:
            res = self._fn().call("listPublicProfiles", {}, token=id_token)
            for slug, p in ((res or {}).get("profiles") or {}).items():
                if isinstance(p, dict) and p.get("uid") == uid:
                    return slug
        except Exception:
            pass  # fall through to the username path — a catalogue
            # outage shouldn't block publishing
        doc = self.labs_user_doc(uid, id_token)
        username = (doc or {}).get("username")
        return _slugify(username) if isinstance(username, str) else None

    def labs_spell_upload(
        self,
        uid: str,
        id_token: str,
        spell_id: str,
        name: str,
        data: bytes,
        content_type: str = "application/json",
    ) -> dict[str, Any]:
        """Artifact upload to spells/{id}/{name} via uploadSpellFile —
        owner-namespaced; the 5MB cap and name rules are enforced
        function-side too."""
        return self._fn().call(
            "uploadSpellFile",
            {
                "spell_id": spell_id,
                "name": name,
                "content_type": content_type,
                "data_b64": base64.b64encode(data).decode(),
            },
            token=id_token,
        )

    def labs_spell_publish(
        self, uid: str, id_token: str, spell_id: str, fields: dict[str, Any]
    ) -> dict[str, Any]:
        """Create-or-merge spells/{id} via publishSpell — the callable
        stamps author/author_uid/created_at/published_at and enforces
        ownership; only whitelisted spell fields are accepted."""
        return self._fn().call(
            "publishSpell", {"id": spell_id, "fields": fields}, token=id_token
        )

    def labs_submit_feedback(
        self, uid: str, id_token: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        """Append to users/{uid}/feedback via submitFeedback — the help
        menu's question/feature/reach-out forms. The callable stamps
        identity, request metadata and created_at itself; `payload` is
        {kind, message, context, client_ip}."""
        return self._fn().call("submitFeedback", payload, token=id_token)

    def labs_review_prompt(self, uid: str, id_token: str) -> dict[str, Any] | None:
        """The active ReviewCard prompt via getActiveReviewPrompt —
        None = nothing to ask right now."""
        res = self._fn().call("getActiveReviewPrompt", {}, token=id_token)
        return (res or {}).get("prompt")

    def labs_submit_review(
        self,
        uid: str,
        id_token: str,
        prompt_id: str,
        answers: dict[str, Any],
        client_ip: str | None = None,
    ) -> dict[str, Any]:
        """A ReviewCard submission → review_responses via
        submitReviewResponse; the callable validates answers against
        the prompt's own question shapes."""
        return self._fn().call(
            "submitReviewResponse",
            {
                "prompt_id": prompt_id,
                "answers": answers,
                "client_ip": client_ip,
                "context": {"app": "sorcery-studio"},
            },
            token=id_token,
        )

    def labs_dismiss_review(
        self, uid: str, id_token: str, prompt_id: str, action: str
    ) -> dict[str, Any]:
        """Cancel / remind-me-later on a ReviewCard prompt — recorded
        on users/{uid}/review_state so the choice follows the user."""
        return self._fn().call(
            "dismissReviewPrompt",
            {"prompt_id": prompt_id, "action": action},
            token=id_token,
        )

    # -- signing keys ---------------------------------------------------

    def _refresh_keys(self) -> None:
        r = httpx.get(_CERTS_URL, timeout=5.0)
        r.raise_for_status()
        keys: dict[str, Any] = {}
        for kid, pem in r.json().items():
            cert = x509.load_pem_x509_certificate(pem.encode())
            keys[kid] = cert.public_key()
        self._keys = keys
        if cc := r.headers.get("cache-control"):
            for part in cc.split(","):
                if part.strip().startswith("max-age="):
                    self._ttl = float(part.split("=", 1)[1])
        self._keys_at = time.time()

    def _key_for(self, kid: str) -> Any:
        if not self._keys or time.time() - self._keys_at > self._ttl:
            self._refresh_keys()
        key = self._keys.get(kid)
        if key is None:
            self._refresh_keys()  # rotation: one forced refetch
            key = self._keys.get(kid)
        if key is None:
            raise FirebaseTokenError("unknown signing key")
        return key

    # -- verify -----------------------------------------------------------

    def verify(self, id_token: str) -> dict[str, Any]:
        try:
            hseg, pseg, sseg = id_token.split(".")
            signing_input = f"{hseg}.{pseg}".encode()
            signature = base64.urlsafe_b64decode(sseg + "=" * (-len(sseg) % 4))
        except ValueError:
            raise FirebaseTokenError("malformed token")
        header = _b64json(hseg)
        claims = _b64json(pseg)
        # emulator tokens are unsigned alg:"none" JWTs — same acceptance
        # rule as the Admin SDK against the local suite
        expected_alg = "none" if self.emulator_host else "RS256"
        if header.get("alg") != expected_alg:
            raise FirebaseTokenError("unexpected token header")
        if not self.emulator_host:
            # production path — verify RS256 against Google's certs.
            # emulator tokens skip this (Admin SDK does the same: the
            # local suite's tokens aren't cryptographically verified)
            if not header.get("kid"):
                raise FirebaseTokenError("unexpected token header")
            try:
                self._key_for(header["kid"]).verify(
                    signature, signing_input, padding.PKCS1v15(), hashes.SHA256()
                )
            except FirebaseTokenError:
                raise
            except Exception:
                raise FirebaseTokenError("bad signature")

        now = time.time()
        iss_ok = claims.get("iss") in (
            f"https://securetoken.google.com/{self.project_id}",
            f"securetoken.google.com/{self.project_id}",
        )
        if (
            claims.get("aud") != self.project_id
            or not iss_ok
            or not isinstance(claims.get("exp"), (int, float))
            or claims["exp"] < now
            or not isinstance(claims.get("iat"), (int, float))
            or claims["iat"] > now + 300
            or not claims.get("sub")
        ):
            raise FirebaseTokenError("claims rejected")
        return claims

    def enrich(self, claims: dict[str, Any], id_token: str) -> dict[str, Any]:
        """Fill missing profile claims (picture/name/email) — emulator
        only. Production Google sign-in tokens already carry `picture`
        top-level; the emulator never puts photoUrl in the token, so we
        look the account up against the emulator's REST API. No-op on
        production (and on any lookup failure — claims stand as-is)."""
        if not self.emulator_host or claims.get("picture"):
            return claims
        try:
            r = httpx.post(
                f"http://{self.emulator_host}/identitytoolkit.googleapis.com/"
                "v1/accounts:lookup?key=dev",
                json={"idToken": id_token},
                timeout=5.0,
            )
            u = (r.json().get("users") or [{}])[0]
            claims.setdefault("picture", u.get("photoUrl"))
            claims.setdefault("name", u.get("displayName"))
            claims.setdefault("email", u.get("email"))
        except Exception:
            pass
        return claims


def labs_base_url(config: Any) -> str:
    """Where to send users who have a Firebase identity but no Sorcery
    Labs account — profile creation lives on Labs (Firestore is the
    authority). SORCERY_LABS_URL > config.json {"labs_url"} > the profile
    default; an emulator in play under a production-profile shell still
    lands on the Labs dev server (testing profile's URL)."""
    ep = endpoints.resolve(config)
    # browser-facing links (signup_url) must use the PUBLIC url — the
    # internal service name isn't resolvable outside the mesh
    if "labs_url" not in ep.explicit and "labs_public_url" not in ep.explicit:
        if _emulator_host(config):
            return endpoints.profile_default("testing", "labs_url")
    return ep.labs_public_url or ep.labs_url \
        or endpoints.profile_default("production", "labs_url")
