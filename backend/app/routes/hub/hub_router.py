# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Sorcery Hub proxy — thin authenticated bridge to the standalone
sorcery-hub registry service.

    frontend → /api/hub/* → sorcery-hub service
                                  │
                    git-backed registry + validation

Model (extension_hub/PLAN.md):
  • Reads pass through with the caller's hub token *if one exists* —
    anonymous otherwise, so public browse works signed-out and the
    caller's own private repos stay visible when signed in.
  • Mutations require a stored hub token; the frontend never holds a hub
    credential — login lands the token pair in SecretService (Fernet)
    keyed per-user, and the proxy attaches it server-side.
  • On hub 401 the stored refresh token is exchanged once and the request
    retried; a second 401 clears the credentials → clean "sign in again".
  • Install reuses the canonical path: fetch pack nodes → validate_pack →
    CustomNodeStore (same pipeline as manual upload — one validator).

This module is routes only: the transport + token bridge is
`app/hub/client.py` (HubClient) and the install pipeline is
`app/hub/installer.py`, so the agent's `db_query(db="hub")` reaches the
same registry and the same install path without going through HTTP.
"""

import base64
import json
from typing import Any, AsyncIterator

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from ...core import endpoints
from ...deps import CurrentUser, require_auth
from ...hub import installer
from ...hub.client import (
    _access_key,
    _client,
    client as hub_for,
)
from ...hub.envprov import normalize_env
from ...hub.secrets import SecretError
from ...orchestrator.nodepacks import (
    LocalPackageStore,
    valid_pack_name,
    validate_node_spec,
    validate_pack,
)

router = APIRouter(prefix="/api/hub", tags=["hub"])

DEFAULT_HUB_URL = endpoints.profile_default("production", "hub_url")
LOCAL_HUB_URL = endpoints.profile_default("production", "hub_local_url")


def _bases(request: Request) -> list[str]:
    """Base URLs to try, in order. A configured hub_url (env/config)
    wins outright; otherwise the profile's registry is primary and the
    local sidecar is the fallback — tried only on transport failure,
    never on HTTP errors."""
    return endpoints.resolve(request.app.state.config).hub_candidates()


def _secret(request: Request, key: str) -> str | None:
    try:
        return request.app.state.secrets.resolve(key)
    except SecretError:
        return None


def _hub_username(request: Request, user: CurrentUser) -> str | None:
    return hub_for(request.app.state, user).username


def _store_tokens(
    request: Request, user: CurrentUser, tokens: dict, username: str
) -> None:
    hub_for(request.app.state, user).store_tokens(tokens, username)


def _clear_tokens(request: Request, user: CurrentUser) -> None:
    hub_for(request.app.state, user).clear_tokens()


async def _raw(
    request: Request,
    user: CurrentUser,
    method: str,
    path: str,
    *,
    params: dict | None = None,
    json: Any = None,
    auth_required: bool = False,
) -> httpx.Response:
    """The registry round-trip (token attach, refresh-retry, error
    mapping) lives on HubClient — the agent's db=hub uses the same
    code, so a UI call and an agent call can't diverge."""
    return await hub_for(request.app.state, user).raw(
        method, path, params=params, json=json,
        auth_required=auth_required)


async def _call(request: Request, user: CurrentUser, method: str, path: str,
                **kw) -> Any:
    """For routes that consume the hub body (login, install)."""
    return await hub_for(request.app.state, user).call(method, path, **kw)


def _passthrough(r: httpx.Response) -> Response:
    """Preserve the upstream status + body verbatim (201 on repo create,
    binary icons, …) — a passthrough shouldn't flatten the registry's
    semantics to 200 or assume JSON."""
    return Response(
        status_code=r.status_code,
        content=r.content,
        media_type=r.headers.get("content-type"))


# -- status / auth bridge -------------------------------------------------------


@router.get("/status")
async def status(request: Request, user: CurrentUser = Depends(require_auth)):
    """Liveness for the UI banner — configured/reachable + the caller's
    sign-in state. Never raises for hub-down; reachable=false instead."""
    out = {"configured": True, "reachable": False, "service": None,
           "signed_in": False, "username": None}
    for base in _bases(request):
        try:
            async with _client(base) as c:
                r = await c.get("/healthz")
            if r.status_code == 200:
                out["reachable"] = True
                out["service"] = r.json()
            break
        except httpx.HTTPError:
            continue
    username = _hub_username(request, user)
    out["signed_in"] = bool(username and _secret(request, _access_key(user.id)))
    out["username"] = username
    return out


class HubCredentials(BaseModel):
    username: str = Field(min_length=1, max_length=100)
    password: str = Field(min_length=1, max_length=200)


@router.post("/auth/register")
async def hub_register(
    body: HubCredentials, request: Request, user: CurrentUser = Depends(require_auth)
):
    r = await _call(request, user, "POST", "/auth/register",
                    json=body.model_dump())
    return r


@router.post("/auth/login")
async def hub_login(
    body: HubCredentials, request: Request, user: CurrentUser = Depends(require_auth)
):
    pair = await _call(request, user, "POST", "/auth/login",
                       json=body.model_dump())
    _store_tokens(request, user, pair, body.username)
    return {"signed_in": True, "username": body.username,
            "expires_in": pair.get("expires_in")}


@router.post("/auth/logout")
async def hub_logout(request: Request, user: CurrentUser = Depends(require_auth)):
    _clear_tokens(request, user)
    return {"signed_in": False}


class FirebaseBody(BaseModel):
    id_token: str | None = Field(default=None, max_length=8192)


@router.post("/auth/firebase")
async def hub_firebase(
    body: FirebaseBody, request: Request, user: CurrentUser = Depends(require_auth)
):
    """Sign in to the hub with the caller's Sorcery (Firebase) ID token —
    no separate hub password. The token arrives in the body or as the
    x-firebase-token header the frontend already sends for Labs calls.
    Hub-side 403 labs_account_required passes through verbatim."""
    id_token = body.id_token or request.headers.get("x-firebase-token", "")
    if not id_token:
        raise HTTPException(400, "id_token required (body or x-firebase-token)")
    pair = await _call(request, user, "POST", "/auth/firebase",
                       json={"id_token": id_token})
    _store_tokens(request, user, pair, pair["user"]["username"])
    return {"signed_in": True, "username": pair["user"]["username"],
            "expires_in": pair.get("expires_in")}


@router.get("/auth/me")
async def hub_me(request: Request, user: CurrentUser = Depends(require_auth)):
    username = _hub_username(request, user)
    token = _secret(request, _access_key(user.id))
    if not (username and token):
        return {"signed_in": False, "username": None}
    me = await _call(request, user, "GET", "/auth/me")
    return {"signed_in": True, "username": username, "user": me.get("user")}


# -- read passthrough ------------------------------------------------------------

@router.get("/packages")
async def list_packages(
    request: Request,
    q: str = Query("", max_length=200),
    tag: str = Query("", max_length=100),
    owner: str = Query("", max_length=100),
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    user: CurrentUser = Depends(require_auth),
):
    """Browse — proxy-cached per (query, viewer); writes clear it."""
    return await hub_for(request.app.state, user).packages(
        q=q, tag=tag, owner=owner, limit=limit, offset=offset)


@router.get("/packages/{owner}/{name}")
async def package_detail(
    owner: str, name: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    return _passthrough(await _raw(
        request, user, "GET", f"/v1/packages/{owner}/{name}"))


@router.get("/packages/{owner}/{name}/{rest:path}")
async def package_sub(
    owner: str, name: str, rest: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """nodes/versions/readme/tree/file/icon/validation/history/diff —
    generic GET passthrough; query string (e.g. file?path=) forwarded."""
    return _passthrough(await _raw(
        request, user, "GET", f"/v1/packages/{owner}/{name}/{rest}",
        params=dict(request.query_params)))


# -- install / uninstall ---------------------------------------------------------

class InstallBody(BaseModel):
    version: str | None = None
    # land the nodes without provisioning (no env build, no install.sh)
    nodes_only: bool = False


@router.post("/packages/{owner}/{name}/install")
async def install_package(
    owner: str, name: str, body: InstallBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """Fetch the pack's nodes → validate_pack → CustomNodeStore — the same
    pipeline as manual upload, so the registry and the editor can't drift
    on what "installable" means. The pipeline itself lives in
    `app/hub/installer.py` — the agent's db=hub install calls it too."""
    return await installer.install_pack(
        request.app.state, user, f"{owner}/{name}", body.version,
        nodes_only=body.nodes_only)


def _remove_pack(request: Request, user: CurrentUser, pack_id: str) -> dict:
    return installer.uninstall_pack(request.app.state, user.id, pack_id)


@router.post("/packages/{owner}/{name}/uninstall")
async def uninstall_package(
    owner: str, name: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    return _remove_pack(request, user, f"{owner}/{name}")


@router.post("/packages/{name}/uninstall")
async def uninstall_bare_pack(
    name: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """Bare-name packs — pre-owner/name manual uploads and nodepack
    installs carry only a `pack` tag. Without this route the request
    matches the GET detail shape and 405s."""
    return _remove_pack(request, user, name)


@router.get("/installed")
async def list_installed(request: Request, user: CurrentUser = Depends(require_auth)):
    return {"packs": installer.installed_packs(request.app.state, user.id)}


# -- write passthrough (auth-required) --------------------------------------------

@router.api_route(
    "/repos/{owner}/{name}",
    methods=["POST", "DELETE", "PATCH"])
async def repo_root(
    owner: str, name: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    body = None
    if request.method in ("POST", "PATCH"):
        try:
            body = await request.json()
        except Exception:
            body = None
    return _passthrough(await _raw(
        request, user, request.method, f"/v1/repos/{owner}/{name}",
        params=dict(request.query_params), json=body,
        auth_required=True))


@router.api_route(
    "/repos/{owner}/{name}/{rest:path}",
    methods=["POST", "PUT", "DELETE", "PATCH"])
async def repo_sub(
    owner: str, name: str, rest: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """readme / file / nodes / nodes/{fn} / publish — generic authed
    passthrough so the hub can grow endpoints without proxy churn."""
    body = None
    if request.method in ("POST", "PUT", "PATCH"):
        try:
            body = await request.json()
        except Exception:
            body = None
    return _passthrough(await _raw(
        request, user, request.method, f"/v1/repos/{owner}/{name}/{rest}",
        params=dict(request.query_params), json=body,
        auth_required=True))


# -- local draft packages ---------------------------------------------------------
# Authoring needs NO hub sign-in — drafts live in the caller's own user
# store. Only /publish talks to the registry (auth_required → 401 when
# signed out, so the frontend can open the sign-in dialog at that point).

def _local(request: Request, user: CurrentUser) -> LocalPackageStore:
    return LocalPackageStore(request.app.state.user_ctx.store_for(user.id))


class LocalCreateBody(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    display_name: str = Field("", max_length=200)
    description: str = Field("", max_length=2000)
    license: str = Field("", max_length=100)
    tags: list[str] = Field(default_factory=list, max_length=20)
    visibility: str = Field("public", pattern="^(public|private)$")
    environment: dict | None = None


class LocalPatchBody(BaseModel):
    display_name: str | None = Field(None, max_length=200)
    description: str | None = Field(None, max_length=2000)
    author: str | None = Field(None, max_length=200)
    license: str | None = Field(None, max_length=100)
    tags: list[str] | None = Field(None, max_length=20)
    visibility: str | None = Field(None, pattern="^(public|private)$")
    environment: dict | None = None


class LocalTextBody(BaseModel):
    content: str = Field("", max_length=2_000_000)


class LocalNodeBody(BaseModel):
    function_name: str = Field(min_length=1, max_length=128)
    node_id: str | None = Field(None, max_length=200)
    title: str = ""
    language: str = "python"
    description: str = ""
    source_code: str = ""
    inputs: list[dict] = Field(default_factory=list)
    outputs: list[dict] = Field(default_factory=list)
    tunables: list[dict] = Field(default_factory=list)
    env: dict = Field(default_factory=dict)
    tags: list[str] = Field(default_factory=list)
    force: bool = False


class LocalPublishBody(BaseModel):
    version: str = Field(pattern=r"^\d+\.\d+\.\d+$")
    changelog: str = Field("", max_length=20000)


class LocalIconBody(BaseModel):
    content_b64: str = Field(min_length=1, max_length=3_000_000)
    mime: str = "image/png"


_ICON_EXTS = {"image/png": "png", "image/jpeg": "jpg",
              "image/webp": "webp", "image/svg+xml": "svg"}


def _local_or_404(request: Request, user: CurrentUser, name: str) -> dict:
    d = _local(request, user).detail(name)
    if d is None:
        raise HTTPException(404, "local package not found")
    return d


@router.get("/local/packages")
async def local_list(request: Request, user: CurrentUser = Depends(require_auth)):
    return {"packages": _local(request, user).list()}


@router.post("/local/packages", status_code=201)
async def local_create(
    body: LocalCreateBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    name = body.name.strip()
    if not valid_pack_name(name):
        raise HTTPException(400, "invalid package name")
    p = _local(request, user).create(
        name,
        display_name=body.display_name.strip() or None,
        description=body.description.strip() or None,
        license=body.license.strip() or None,
        tags=[t.strip() for t in body.tags if t.strip()] or None,
        visibility=body.visibility,
        environment=normalize_env(body.environment),
    )
    if p is None:
        raise HTTPException(409, f"local package '{name}' already exists")
    return p


@router.get("/local/packages/{name}")
async def local_detail(
    name: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    d = _local_or_404(request, user, name)
    # health badge parity with cloud detail — same validator, run live
    report = validate_pack({"pack": name, "nodes": d["nodes"]})
    d["validation"] = {"ok": report["ok"], "total": report["total"],
                       "healthy": report["healthy"]}
    return {"package": d}


@router.patch("/local/packages/{name}")
async def local_patch(
    name: str, body: LocalPatchBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    fields = body.model_dump(exclude_unset=True)
    if "environment" in fields:
        fields["environment"] = normalize_env(fields["environment"])
    if "tags" in fields:
        fields["tags"] = [str(t).strip() for t in fields["tags"]
                          if str(t).strip()][:20]
    p = _local(request, user).patch_meta(name, fields)
    if p is None:
        raise HTTPException(404, "local package not found")
    return p


@router.delete("/local/packages/{name}")
async def local_delete(
    name: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    if not _local(request, user).delete(name):
        raise HTTPException(404, "local package not found")
    return {"deleted": True, "id": name}


@router.put("/local/packages/{name}/readme")
async def local_readme(
    name: str, body: LocalTextBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    p = _local(request, user).update(
        name, lambda pkg: pkg.__setitem__("readme", body.content))
    if p is None:
        raise HTTPException(404, "local package not found")
    return {"id": name}


@router.put("/local/packages/{name}/install-sh")
async def local_install_sh(
    name: str, body: LocalTextBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    p = _local(request, user).update(
        name, lambda pkg: pkg.__setitem__("install_sh", body.content))
    if p is None:
        raise HTTPException(404, "local package not found")
    return {"id": name}


@router.get("/local/packages/{name}/icon")
async def local_icon(
    name: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    d = _local_or_404(request, user, name)
    if not d.get("icon_b64"):
        raise HTTPException(404, "no icon")
    return Response(
        content=base64.b64decode(d["icon_b64"]),
        media_type=d.get("icon_mime") or "image/png")


@router.put("/local/packages/{name}/icon")
async def local_put_icon(
    name: str, body: LocalIconBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    if body.mime not in _ICON_EXTS:
        raise HTTPException(400, f"icon must be one of {sorted(_ICON_EXTS)}")
    try:
        raw = base64.b64decode(body.content_b64, validate=True)
    except ValueError:
        raise HTTPException(400, "content_b64 is not valid base64")
    if len(raw) > 2 * 1024 * 1024:
        raise HTTPException(400, "icon exceeds 2MB")
    p = _local(request, user).update(
        name,
        lambda pkg: pkg.update(icon_b64=body.content_b64,
                               icon_mime=body.mime))
    if p is None:
        raise HTTPException(404, "local package not found")
    return {"id": name}


@router.delete("/local/packages/{name}/icon")
async def local_delete_icon(
    name: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    p = _local(request, user).update(
        name, lambda pkg: pkg.pop("icon_b64", None) or
        pkg.pop("icon_mime", None))
    if p is None:
        raise HTTPException(404, "local package not found")
    return {"id": name}


@router.post("/local/packages/{name}/nodes", status_code=201)
async def local_save_node(
    name: str, body: LocalNodeBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """Same two-sided validation as the hub write path — the spec is
    checked before it lands in the draft; `force` is the escape hatch."""
    if _local(request, user).get(name) is None:
        raise HTTPException(404, "local package not found")
    spec = body.model_dump()
    report = validate_node_spec(spec)
    if not report["ok"] and not body.force:
        raise HTTPException(422, {"issues": report["issues"],
                                  "derived": report.get("derived")})
    # drafts key nodes the way CustomNodeStore does — node_id or
    # function_name — so same-function_name nodes (bash_script packs)
    # import losslessly like the direct palette upload
    key = body.node_id or body.function_name
    _local(request, user).update(
        name, lambda pkg: pkg.setdefault("nodes", {})
        .__setitem__(key, spec))
    return {"id": name, "node": body.function_name,
            "validated": report["ok"], "issues": report["issues"]}


@router.delete("/local/packages/{name}/nodes/{function_name}")
async def local_delete_node(
    name: str, function_name: str, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    p = _local(request, user).get(name)
    if p is None:
        raise HTTPException(404, "local package not found")
    nodes = p.get("nodes") or {}
    # key = node_id-or-function_name (draft identity); a bare
    # function_name param resolves to the (unambiguous) matching entry
    key = (function_name if function_name in nodes else next(
        (k for k, s in nodes.items()
         if isinstance(s, dict)
         and s.get("function_name") == function_name), None))
    if key is None:
        raise HTTPException(404, "node not found")
    _local(request, user).update(
        name, lambda pkg: pkg["nodes"].pop(key, None))
    return {"id": name, "node": function_name}


@router.post("/local/packages/{name}/install")
async def local_install(
    name: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    """Install a draft's nodes into the palette — identical pipeline to
    a hub install (validate_pack → CustomNodeStore), no sign-in needed.
    pack is 'local:<name>' so these entries stay distinguishable."""
    _local_or_404(request, user, name)
    return await installer.install_local_pack(request.app.state, user, name)


@router.post("/local/packages/{name}/uninstall")
async def local_uninstall(
    name: str, request: Request, user: CurrentUser = Depends(require_auth)
):
    """local: packs have no registry record — the pack-tag sweep is the
    whole story here too."""
    return installer.uninstall_pack(
        request.app.state, user.id, f"local:{name}")


@router.post("/local/packages/{name}/publish")
async def local_publish(
    name: str, body: LocalPublishBody, request: Request,
    user: CurrentUser = Depends(require_auth),
):
    """Push the draft to the registry and tag it — the only local-package
    endpoint that needs a hub sign-in. Sequence mirrors hand-publishing:
    create (idempotent) → manifest → readme → install.sh → nodes → tag.
    A node push failure aborts BEFORE the tag so a version never ships
    incomplete content (already-written files stay on the branch —
    they're commits, not a release).

    Streams NDJSON progress events so the UI can show status and keep
    running if the dialog is closed (the request is owned by the client
    store, not the dialog mount):
      {"phase":"create"|"manifest"|"readme"|"install"|"icon"|"node"|"tag"|"done"|"error", ...}
    """
    d = _local_or_404(request, user, name)
    if not d["nodes"]:
        raise HTTPException(422, "pack has no nodes")
    username = _hub_username(request, user)
    if not username:
        raise HTTPException(401, "sign in to Sorcery Hub first")
    cloud_id = f"{username}/{name}"
    nodes = list(d["nodes"])
    total = len(nodes)

    def _line(obj: dict) -> str:
        return json.dumps(obj, default=str) + "\n"

    async def _events() -> AsyncIterator[str]:
        try:
            yield _line({
                "phase": "create",
                "message": f"Creating {cloud_id}…",
                "id": cloud_id,
            })
            await _raw(request, user, "POST", f"/v1/repos/{cloud_id}",
                       json={"visibility": d["visibility"],
                             "description": d["description"]},
                       auth_required=True)
            manifest = {k: d[k] for k in
                        ("display_name", "description", "author", "license",
                         "tags", "environment")
                        if d.get(k)}
            if manifest:
                yield _line({
                    "phase": "manifest",
                    "message": "Updating package metadata…",
                })
                await _raw(request, user, "PATCH",
                           f"/v1/repos/{cloud_id}/manifest", json=manifest,
                           auth_required=True)
            if d["readme"]:
                yield _line({
                    "phase": "readme", "message": "Uploading README…",
                })
                await _raw(request, user, "PUT",
                           f"/v1/repos/{cloud_id}/readme",
                           json={"content": d["readme"]}, auth_required=True)
            if d["install_sh"]:
                yield _line({
                    "phase": "install",
                    "message": "Uploading install.sh…",
                })
                await _raw(request, user, "PUT",
                           f"/v1/repos/{cloud_id}/file",
                           params={"path": "install.sh"},
                           json={"content": d["install_sh"],
                                 "message": "Update install.sh"},
                           auth_required=True)
            if d.get("icon_b64"):
                yield _line({
                    "phase": "icon", "message": "Uploading icon…",
                })
                await _raw(
                    request, user, "PUT", f"/v1/repos/{cloud_id}/file",
                    params={"path": (
                        f"icon.{_ICON_EXTS.get(d['icon_mime'], 'png')}"
                    )},
                    json={"content_b64": d["icon_b64"],
                          "message": "Update icon"},
                    auth_required=True)
            failed: list[dict] = []
            # Batch first: one commit for all nodes (hubs that predate
            # /nodes/batch 404 → fall back to the per-node loop).
            yield _line({
                "phase": "node", "i": 1, "n": total,
                "message": f"Pushing {total} nodes…",
            })
            try:
                await _raw(
                    request, user, "POST",
                    f"/v1/repos/{cloud_id}/nodes/batch",
                    json={"nodes": nodes}, auth_required=True)
            except HTTPException as e:
                if e.status_code not in (404, 405):
                    raise
                for i, spec in enumerate(nodes, 1):
                    fn = spec.get("function_name", "?")
                    yield _line({
                        "phase": "node", "i": i, "n": total, "name": fn,
                        "message": f"Pushing node {i}/{total}: {fn}",
                    })
                    try:
                        await _raw(
                            request, user, "POST",
                            f"/v1/repos/{cloud_id}/nodes",
                            json=spec, auth_required=True)
                    except HTTPException as node_err:
                        failed.append({
                            "node": fn, "detail": node_err.detail,
                        })
            if failed:
                yield _line({
                    "phase": "error", "status": 502,
                    "detail": {
                        "message": "node push failed — not tagged",
                        "failed": failed,
                    },
                })
                return
            yield _line({
                "phase": "tag",
                "message": f"Tagging v{body.version}…",
            })
            info = await _call(
                request, user, "POST",
                f"/v1/repos/{cloud_id}/publish",
                json={"version": body.version,
                      "changelog": body.changelog},
                auth_required=True)
            _local(request, user).update(
                name, lambda p: p.update(
                    published_id=cloud_id,
                    latest_version=body.version))
            yield _line({
                "phase": "done",
                "id": cloud_id,
                "version": body.version,
                "nodes": total,
                **(info or {}),
                "message": f"Published {cloud_id} v{body.version}",
            })
        except HTTPException as e:
            yield _line({
                "phase": "error",
                "status": e.status_code,
                "detail": e.detail,
            })
        except Exception as e:
            yield _line({
                "phase": "error", "status": 500,
                "detail": str(e),
            })

    return StreamingResponse(
        _events(), media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
