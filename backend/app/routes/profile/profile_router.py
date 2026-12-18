# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Profile routes — local user details.

Seeds from the OS username on first read; display_name/avatar_seed are
writable. avatar_seed convention carries forward as a seeded beam avatar;
avatar_url points at a user-uploaded image served by GET below.
"""

import mimetypes
import re
import time
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

from ...core.store import Store
from ...deps import require_auth
from ...files.types import FileType
from ...hub.firebase import FirebaseTokenError, FirebaseVerifier, labs_base_url

router = APIRouter(prefix="/api/profile", tags=["profile"])

MAX_AVATAR_BYTES = 2 * 1024 * 1024
AVATAR_EXTS = {"image/png", "image/jpeg", "image/webp", "image/gif"}


class ProfileBody(BaseModel):
    display_name: str | None = None
    avatar_seed: str | None = None
    # "" clears the uploaded image back to the beam-avatar seed
    avatar_url: str | None = None


@router.get("")
def get_profile(request: Request) -> dict[str, Any]:
    user = require_auth(request)
    store: Store = request.app.state.user_ctx.store_for(user.id)
    return store.get_profile(username=user.username)


@router.put("")
def put_profile(request: Request, body: ProfileBody) -> dict[str, Any]:
    user = require_auth(request)
    store: Store = request.app.state.user_ctx.store_for(user.id)
    return store.update_profile(
        body.display_name,
        body.avatar_seed,
        username=user.username,
        avatar_url=body.avatar_url,
    )


@router.post("/avatar")
async def upload_avatar(request: Request, file: UploadFile) -> dict[str, Any]:
    user = require_auth(request)
    ctype = (file.content_type or "").split(";")[0].strip()
    if ctype not in AVATAR_EXTS:
        raise HTTPException(415, "avatar must be png, jpg, webp or gif")
    data = await file.read(MAX_AVATAR_BYTES + 1)
    if len(data) > MAX_AVATAR_BYTES:
        raise HTTPException(413, "avatar too large (max 2 MB)")
    if not data:
        raise HTTPException(400, "empty file")

    path = request.app.state.user_ctx.user_dir(user.id) / "avatar.img"
    path.write_bytes(data)
    store: Store = request.app.state.user_ctx.store_for(user.id)
    # versioned URL busts every cached <img>/blob
    return store.update_profile(
        None, None, username=user.username,
        avatar_url=f"/api/profile/avatar?v={int(time.time())}",
    )


PUSH_AVATAR_EXTS = AVATAR_EXTS | {"image/svg+xml"}

# Labs UserDoc fields the owner may edit (sorcery-labs lib/user.ts) —
# plan/createdAt are server-controlled by firestore rules and are never
# sent; everything else the dashboard edits is fair game here.
LABS_EDITABLE_FIELDS = {
    "name", "username", "bio", "university", "department", "country",
    "github", "website", "linkedin", "twitter", "orcid",
}


def _labs_caller(request: Request):
    """Verify the local session AND its linked Firebase identity.
    Returns (user, firebase_uid, id_token, verifier). The x-firebase-token
    header carries the owner's token — writes/reads stay inside the
    Firestore/Storage rules (owner-only), no admin creds ship."""
    user = require_auth(request)
    uid = (request.app.state.users.get(user.id) or {}).get("firebase_uid")
    if not uid:
        raise HTTPException(409, "account is not linked to a Sorcery account")

    verifier = getattr(request.app.state, "firebase_verifier", None)
    if verifier is None:
        verifier = FirebaseVerifier.from_config(request.app.state.config)
        if verifier is None:
            raise HTTPException(503, "firebase not configured on this deployment")
        request.app.state.firebase_verifier = verifier
    token = request.headers.get("x-firebase-token", "")
    try:
        claims = verifier.verify(token)
    except FirebaseTokenError:
        raise HTTPException(403, "invalid firebase token")
    if claims.get("sub") != uid:
        raise HTTPException(403, "firebase token doesn't match the linked account")
    return user, uid, token, verifier


@router.post("/avatar/labs")
def push_avatar_to_labs(request: Request, file: UploadFile) -> dict[str, Any]:
    """Mirror a locally-set avatar back to Sorcery Labs — the storage
    blob + Firestore doc are the canonical avatar every Sorcery surface
    reads. The caller's own Firebase ID token authorizes both writes
    (owner-write rules; no admin creds ship in the app). The returned
    generation is written as the avatar.src marker so this counts as a
    sync — a later Labs-side change still re-downloads on next login.
    Local-only accounts get 409; anything Firebase-side that fails
    surfaces as 502 so the caller can decide (it's best-effort anyway)."""
    user, uid, token, verifier = _labs_caller(request)

    ctype = (file.content_type or "").split(";")[0].strip()
    if ctype not in PUSH_AVATAR_EXTS:
        raise HTTPException(415, "avatar must be png, jpg, webp, gif or svg")
    data = file.file.read(MAX_AVATAR_BYTES + 1)
    if not data:
        raise HTTPException(400, "empty file")
    if len(data) > MAX_AVATAR_BYTES:
        raise HTTPException(413, "avatar too large (max 2 MB)")

    try:
        res = verifier.labs_avatar_upload(uid, token, ctype, data)
    except Exception as e:
        raise HTTPException(502, f"labs avatar upload failed: {e}")

    photo_url = res.get("photo_url")
    gen = res.get("generation")
    if gen is not None:
        user_dir = request.app.state.user_ctx.user_dir(user.id)
        try:
            (user_dir / "avatar.src").write_text(f"labs:{gen}")
        except OSError:
            pass
    # the function writes the object AND the doc atomically — the old
    # two-call path's doc_patched flag is always true now
    return {"ok": True, "photo_url": photo_url, "doc_patched": True}


@router.get("/labs")
def labs_profile(request: Request) -> dict[str, Any]:
    """Read the caller's canonical Labs profile — Firestore users/{uid}
    via the owner token. 404 when the doc is gone (account deleted on
    Labs); the client can then degrade to local-only profile display."""
    _user, uid, token, verifier = _labs_caller(request)
    try:
        doc = verifier.labs_user_doc(uid, token)
    except Exception as e:
        import logging
        logging.getLogger("sorcery.profile").warning(
            "labs profile lookup failed for %s: %r", uid, e)
        raise HTTPException(502, f"labs profile lookup failed: {e}")
    if doc is None:
        raise HTTPException(404, "no Sorcery account found for this user")
    ent = verifier.labs_entitlement(uid, token)
    return {"doc": doc, "entitlement": ent}


@router.get("/labs/pots")
def labs_pots(request: Request) -> dict[str, Any]:
    """The caller's own pots — users/{uid}/instances via the
    listInstances callable (owner token; nobody else's pots are
    reachable). Each row has name/slug/status/tier/pack plus `url` —
    the live endpoint, or the slug link while the pot is still
    provisioning."""
    _user, uid, token, verifier = _labs_caller(request)
    try:
        pots = verifier.labs_instances(uid, token)
    except Exception as e:
        raise HTTPException(502, f"pots lookup failed: {e}")
    return {"pots": pots}


class LabsProfileBody(BaseModel):
    fields: dict[str, str]


@router.put("/labs")
def update_labs_profile(request: Request, body: LabsProfileBody) -> dict[str, Any]:
    """Write editable Labs profile fields back to Firestore users/{uid}
    (owner token; updateMask keeps plan/createdAt untouched — rules
    would reject a full overwrite anyway). Unknown keys are dropped so
    callers can't smuggle server-controlled fields through."""
    _user, uid, token, verifier = _labs_caller(request)
    fields = {
        k: v.strip() for k, v in body.fields.items()
        if k in LABS_EDITABLE_FIELDS and isinstance(v, str)
    }
    if not fields:
        raise HTTPException(400, "no editable fields in request")
    try:
        res = verifier.labs_update_doc(uid, token, fields)
    except Exception as e:
        raise HTTPException(502, f"labs profile update failed: {e}")
    return {"ok": True, "patched": sorted(res.get("patched") or fields)}


# -- share a workspace file to Labs as a spell --------------------------------

SHAREABLE_EXTS = (".runbook", ".nbk", ".nbook")
SPELL_FILE_MAX = 5 * 1024 * 1024  # uploadSpellFile's per-artifact cap


def _spell_slug(v: str) -> str:
    """Same slugify as labs' corpus.ts — the callable enforces
    id == <profile-slug>__<this>, so they must agree byte-for-byte."""
    return re.sub(r"[^\w-]+", "", re.sub(r"\s+", "-", v.strip().lower()))


def _excerpt(body: str) -> str:
    """Plain-text lead for the card — strips markdown punctuation and
    caps at 160 chars, like the composer's getText().slice(0,160)."""
    text = re.sub(r"[#*>`\[\]()~|_-]", " ", body)
    return re.sub(r"\s+", " ", text).strip()[:160]


class SpellPublishBody(BaseModel):
    folder_id: str
    path: str
    # optional canvas for a notebook share — a .runbook in the same
    # workspace folder, attached next to the notebook's manuscript
    attach_path: str | None = None
    # additional .runbook canvases — a runbook share can pin extra
    # bodies (campaign driver + blueprint bodies) and a notebook can
    # pin more than one canvas; attach_path stays for old callers
    attach_paths: list[str] = []
    # which uploaded file is THE canvas (runbook_file) — defaults to
    # the primary for a runbook share, the first attach for a notebook
    pin_path: str | None = None
    title: str
    slug: str | None = None
    tags: list[str] = []
    visibility: Literal["public", "draft"] = "draft"
    body: str = ""


@router.post("/labs/spells/publish")
def publish_spell(request: Request, body: SpellPublishBody) -> dict[str, Any]:
    """Share a workspace .runbook/.nbk/.nbook as a Sorcery Labs spell —
    the same wire the labs composer produces: a .runbook goes to
    spells/{id}/{name} via uploadSpellFile (a notebook IS the spell —
    its content ships in `body`, optionally with a .runbook attached
    for the canvas), then publishSpell merges the doc with runbook
    metadata. Files are read here (workspace-confined like every files
    route) so content never round-trips the browser; the caller's
    Firebase token authorizes both callable invocations exactly as a
    composer session's would."""
    user, uid, token, verifier = _labs_caller(request)

    name = Path(body.path).name
    if not name.lower().endswith(SHAREABLE_EXTS):
        raise HTTPException(
            415, "only .runbook, .nbk and .nbook files can be shared"
        )
    title = body.title.strip()
    if not title:
        raise HTTPException(400, "title required")
    slug = _spell_slug(body.slug or title)
    if not slug:
        raise HTTPException(400, "a slug needs at least one letter or digit")
    if slug == "new":
        raise HTTPException(400, '"new" is reserved — pick another slug')

    files = request.app.state.user_ctx.files_for(user.id, user.home_dir)

    def read_shareable(rel: str, allow: tuple[str, ...]) -> tuple[str, bytes]:
        p = files.resolve(body.folder_id, rel)
        st = files.stat(p)
        if st.type is FileType.DIRECTORY:
            raise HTTPException(400, "can't share a directory")
        fname = Path(rel).name
        if not fname.lower().endswith(allow):
            raise HTTPException(415, f"expected a {'/'.join(allow)} file")
        if st.size > SPELL_FILE_MAX:
            raise HTTPException(413, "file too large for a spell (max 5 MB)")
        data = p.read_bytes()
        if not data:
            # an empty payload base64s to "" — the callable rejects it
            # as a missing arg, which reads as a broken request, not
            # what it is: an empty file
            raise HTTPException(400, f"{fname} is empty")
        return fname, data

    # uploads = the files that land on the spell as storage artifacts:
    # a .runbook primary is the pinned canvas; a notebook is content
    # only — nothing uploads unless a .runbook comes along for the
    # canvas slot.
    uploads: list[tuple[str, bytes]] = []
    upload_rels: list[str] = []  # parallel: which rel each upload came from
    if name.lower().endswith(".runbook"):
        uploads.append(read_shareable(body.path, SHAREABLE_EXTS))
        upload_rels.append(body.path)
    else:
        read_shareable(body.path, SHAREABLE_EXTS)  # exists + bounds check
    attach: list[str] = []
    for ap in [body.attach_path, *body.attach_paths]:
        # dedupe, and never re-attach the primary file to itself
        if ap and ap != body.path and ap not in attach:
            attach.append(ap)
    for ap in attach[:9]:  # primary + 9 canvases max
        uploads.append(read_shareable(ap, (".runbook",)))
        upload_rels.append(ap)
    # the pinned canvas rides first — runbook_file below reads
    # uploads[0]; anything not uploaded is silently ignored (the UI
    # can only pin files it offered)
    if body.pin_path in upload_rels and upload_rels[0] != body.pin_path:
        uploads.insert(0, uploads.pop(upload_rels.index(body.pin_path)))

    try:
        me = verifier.labs_my_slug(uid, token)
    except Exception as e:
        raise HTTPException(502, f"labs profile lookup failed: {e}")
    if not me:
        raise HTTPException(
            409, "set a username on your Sorcery profile before publishing"
        )
    spell_id = f"{me}__{slug}"

    try:
        for fname, data in uploads:
            # spells attach JSON; anything else rides as an opaque
            # artifact — both are in SPELL_FILE_TYPES function-side
            head = data.lstrip()[:1]
            ctype = "application/json" if head in (b"{", b"[") \
                else "application/octet-stream"
            verifier.labs_spell_upload(
                uid, token, spell_id, fname, data, ctype
            )
        res = verifier.labs_spell_publish(uid, token, spell_id, {
            "title": title,
            "tags": [t.strip() for t in body.tags if t.strip()][:20],
            "excerpt": _excerpt(body.body),
            "body": body.body,
            "visibility": body.visibility,
            "runbook": None,
            "runbook_raw": None,
            # the first .runbook artifact renders the canvas on the
            # spell page — notebooks never claim that slot
            "runbook_file": uploads[0][0] if uploads else None,
            "runbook_files": [n for n, _ in uploads],
            "runbooks": [{"name": n,
                          "storage_path": f"spells/{spell_id}/{n}"}
                         for n, _ in uploads],
        })
    except Exception as e:
        raise HTTPException(502, f"spell publish failed: {e}")

    return {
        "ok": True,
        "id": spell_id,
        "slug": slug,
        "username": me,
        "visibility": (res or {}).get("visibility", body.visibility)
        if isinstance(res, dict) else body.visibility,
        "url": f"{labs_base_url(request.app.state.config)}/hub/{me}/spells/{slug}",
    }


FEEDBACK_KINDS = {"question", "feature", "reach", "review", "other"}


class FeedbackBody(BaseModel):
    kind: str = "other"
    message: str
    context: dict[str, str] = {}


@router.post("/labs/feedback")
def submit_feedback(request: Request, body: FeedbackBody) -> dict[str, Any]:
    """Help-menu feedback → users/{uid}/feedback in Labs via the
    submitFeedback callable (owner token). The browser's address rides
    as client_ip — the callable's own transport ip would be this
    sidecar's, which on desktop is always loopback."""
    _user, uid, token, verifier = _labs_caller(request)
    message = body.message.strip()
    if not message:
        raise HTTPException(400, "message required")
    try:
        res = verifier.labs_submit_feedback(uid, token, {
            "kind": body.kind if body.kind in FEEDBACK_KINDS else "other",
            "message": message[:4000],
            "context": {k: str(v)[:200] for k, v in body.context.items()},
            "client_ip": request.client.host if request.client else None,
        })
    except Exception as e:
        raise HTTPException(502, f"feedback submit failed: {e}")
    return {"ok": True, "id": (res or {}).get("id") if isinstance(res, dict) else None}


# -- the ReviewCard survey ---------------------------------------------------


@router.get("/labs/review-prompt")
def review_prompt(request: Request) -> dict[str, Any]:
    """The active admin-designed review prompt for the floating
    ReviewCard — {prompt: {id, title, questions}|null}."""
    _user, uid, token, verifier = _labs_caller(request)
    try:
        prompt = verifier.labs_review_prompt(uid, token)
    except Exception as e:
        raise HTTPException(502, f"review prompt lookup failed: {e}")
    return {"prompt": prompt}


class ReviewSubmitBody(BaseModel):
    prompt_id: str
    answers: dict[str, Any] = {}
    context: dict[str, str] = {}


@router.post("/labs/review-response")
def submit_review(request: Request, body: ReviewSubmitBody) -> dict[str, Any]:
    """File a ReviewCard's answers into review_responses — the callable
    validates each answer against the prompt's own question shapes."""
    _user, uid, token, verifier = _labs_caller(request)
    prompt_id = body.prompt_id.strip()
    if not prompt_id:
        raise HTTPException(400, "prompt_id required")
    try:
        res = verifier.labs_submit_review(
            uid, token, prompt_id, body.answers,
            request.client.host if request.client else None,
        )
    except Exception as e:
        raise HTTPException(502, f"review submit failed: {e}")
    return {"ok": True, "id": (res or {}).get("id") if isinstance(res, dict) else None}


class ReviewDismissBody(BaseModel):
    prompt_id: str
    action: str


@router.post("/labs/review-dismiss")
def dismiss_review(request: Request, body: ReviewDismissBody) -> dict[str, Any]:
    """Record a ReviewCard cancel/snooze on the user's Firestore doc —
    users/{uid}/review_state/{prompt_id}, honored by
    getActiveReviewPrompt on every device."""
    _user, uid, token, verifier = _labs_caller(request)
    prompt_id = body.prompt_id.strip()
    if not prompt_id:
        raise HTTPException(400, "prompt_id required")
    if body.action not in {"snooze", "dismiss"}:
        raise HTTPException(400, "action must be snooze|dismiss")
    try:
        verifier.labs_dismiss_review(uid, token, prompt_id, body.action)
    except Exception as e:
        raise HTTPException(502, f"review dismiss failed: {e}")
    return {"ok": True}


@router.get("/avatar")
def get_avatar(request: Request) -> FileResponse:
    user = require_auth(request)
    path = request.app.state.user_ctx.user_dir(user.id) / "avatar.img"
    if not path.is_file():
        raise HTTPException(404)
    ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    # the file is saved without its original extension — sniff the
    # leading magic bytes instead so png/jpg/gif/webp/svg all serve
    # right (the Labs-generated avatar is an SVG)
    head = path.read_bytes()[:512]
    if head[:8] == b"\x89PNG\r\n\x1a\n": ctype = "image/png"
    elif head[:3] == b"\xff\xd8\xff": ctype = "image/jpeg"
    elif head[:6] in (b"GIF87a", b"GIF89a"): ctype = "image/gif"
    elif head[:4] == b"RIFF" and head[8:12] == b"WEBP": ctype = "image/webp"
    elif b"<svg" in head.lower(): ctype = "image/svg+xml"
    headers = None
    if ctype == "image/svg+xml":
        # SVG can carry scripts — serve the real type for <img>, but
        # sandbox direct navigation so it can't act on our origin
        headers = {"Content-Security-Policy": "sandbox; default-src 'none'"}
    return FileResponse(path, media_type=ctype, headers=headers)
