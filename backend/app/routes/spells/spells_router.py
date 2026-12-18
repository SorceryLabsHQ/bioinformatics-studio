# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Spells browser — the hub's ready-made workflow/skill catalog for the
launcher's "ready-made workflow" search.

    frontend → /api/spells/* → Labs /api/hub/skills + /api/hub/runbook/*

The corpus lives in Firestore on the Labs side; the query mechanics
(scoring, index caching, runbook byte fetch) are the agent catalog's —
`app/agent/catalog/skills.py` is the canonical implementation and this
router is a thin authenticated surface over it, so the launcher and the
agent always rank the same corpus the same way.

Failure shape: search never hard-fails — a dead/unconfigured Labs comes
back as 200 + `unavailable` so the launcher can degrade quietly. Fetch
is a deliberate user action and raises proper status codes instead.
"""

import re

from fastapi import APIRouter, Depends, HTTPException, Query, Request

from ...agent.catalog import skills as skills_catalog
from ...agent.catalog import CatalogError
from ...core import endpoints as endpoints_core
from ...hub import installer as hub_installer
from ...hub import packref
from ...deps import CurrentUser, require_auth

router = APIRouter(prefix="/api/spells", tags=["spells"])


def _status(e: CatalogError) -> int:
    return {"not_found": 404, "bad_args": 400, "ambiguous": 409}.get(e.code, 503)


def _has_runbook(row: dict) -> bool:
    m = row.get("_raw") or row
    return bool(
        m.get("runbook_files") or m.get("runbook_file") or m.get("runbooks")
    )


@router.get("/search")
def search(
    q: str = Query(default=""),
    limit: int = Query(default=8, ge=1, le=25),
    # the launcher is a WORKFLOW surface — a spell without a runbook is a
    # read-only doc, not something you can run. require_runbook keeps
    # those out of the results (the agent's catalog still sees everything)
    require_runbook: bool = Query(default=False),
    user: CurrentUser = Depends(require_auth),
):
    rows, err = skills_catalog._hub_rows()
    if err:
        return {"matches": [], "unavailable": err}
    if require_runbook:
        rows = [m for m in rows if _has_runbook(m)]
    def counts(row_list):
        return {
            str(m.get("id")): len(m.get("runbook_files") or m.get("runbooks") or [])
            for m in row_list
        }

    def annotate(matches):
        cnt = counts(rows)
        raw = {str(m.get("id")): m for m in rows}
        ep = endpoints_core.resolve()
        labs = (ep.labs_public_url or ep.labs_url or "").rstrip("/")
        for m in matches:
            if not isinstance(m, dict):
                continue
            mid = str(m.get("id"))
            m["runbook_count"] = cnt.get(mid, 0)
            author = (raw.get(mid) or {}).get("author") or (
                mid.split("__", 1)[0] if "__" in mid else ""
            )
            m["author"] = author
            slug = m.get("slug") or ""
            if labs and author and slug:
                m["page_url"] = f"{labs}/hub/{author}/spells/{slug}"
        return matches

    q = str(q or "").strip()
    if not q:
        # browse mode — the catalog in index order, capped
        return {"matches": annotate([skills_catalog._hub_row(m) for m in rows[:limit]])}
    try:
        # hub_search scores off the cached global rows, not our filtered
        # list — so for the runbook-only surface we post-filter its output
        # (same ordering, fewer rows) instead of reimplementing scoring
        scored = skills_catalog._hub_search(None, q, limit if not require_runbook else 25)
    except CatalogError as e:
        return {"matches": [], "unavailable": e.message}
    if not isinstance(scored, list):
        scored = []
    if require_runbook:
        ids = {str(m.get("id")) for m in rows}
        scored = [r for r in scored if str(r.get("id")) in ids][:limit]
    return {"matches": annotate(scored)}


def _filename_safe(slug: str) -> str:
    s = re.sub(r"[^a-zA-Z0-9_-]+", "-", str(slug).strip()).strip("-").lower()
    return s or "workflow"


@router.get("/fetch")
def fetch(
    id: str = Query(min_length=1),
    file: str = Query(default=""),
    user: CurrentUser = Depends(require_auth),
):
    """Resolve one spell to a downloadable file: the byte-exact pinned
    runbook when the spell carries runbooks, else the spell's markdown
    body. The launcher writes whatever `filename` comes back into the
    workspace root — no format decisions client-side."""
    try:
        spell = skills_catalog._hub_get_one(id)
    except CatalogError as e:
        raise HTTPException(_status(e), e.message)
    slug = str(spell.get("slug") or id).strip()
    runbooks = spell.get("runbook_files") or spell.get("runbooks") or []
    if runbooks:
        try:
            base = skills_catalog._labs_base()
        except CatalogError as e:
            raise HTTPException(503, e.message)
        try:
            content = skills_catalog._runbook_bytes(base, slug, file)
        except CatalogError as e:
            raise HTTPException(_status(e), e.message)
        return {
            "filename": f"{_filename_safe(slug)}.runbook",
            "kind": "runbook",
            "title": spell.get("title") or slug,
            "content": content,
        }
    body = None
    for key in ("body", "body_md", "markdown", "content"):
        v = spell.get(key)
        if isinstance(v, str) and v.strip():
            body = v
            break
    if body:
        return {
            "filename": f"{_filename_safe(slug)}.md",
            "kind": "markdown",
            "title": spell.get("title") or slug,
            "content": body,
        }
    raise HTTPException(
        404,
        f"'{spell.get('title') or slug}' carries no runbook or body to download",
    )


def _spell_body(spell: dict) -> str | None:
    for key in ("body", "body_md", "markdown", "content"):
        v = spell.get(key)
        if isinstance(v, str) and v.strip():
            return v
    return None


@router.get("/bundle")
def bundle(
    request: Request,
    id: str = Query(min_length=1),
    user: CurrentUser = Depends(require_auth),
):
    """Everything one install needs in a single shot: the folder name,
    EVERY runbook the spell carries (real filenames, byte-exact) and the
    markdown body. Multi-runbook spells install as a folder of workflows,
    not one arbitrary pinned file. A runbook that fails to fetch fails
    the whole bundle — a partial install is a broken pipeline the user
    only discovers at runtime."""
    try:
        spell = skills_catalog._hub_get_one(id)
    except CatalogError as e:
        raise HTTPException(_status(e), e.message)
    slug = str(spell.get("slug") or id).strip()
    title = spell.get("title") or slug
    runbooks = spell.get("runbook_files") or spell.get("runbooks") or []
    files = []
    if runbooks:
        try:
            base = skills_catalog._labs_base()
        except CatalogError as e:
            raise HTTPException(503, e.message)
        for fname in runbooks:
            if not isinstance(fname, str) or not fname.strip():
                continue
            fname = fname.strip()
            try:
                content = skills_catalog._runbook_bytes(base, slug, fname)
            except CatalogError as e:
                raise HTTPException(
                    _status(e), f"{fname}: {e.message}"
                )
            files.append({"filename": fname, "kind": "runbook", "content": content})
    body = _spell_body(spell)
    if body:
        files.append({
            "filename": f"{_filename_safe(slug)}.md",
            "kind": "markdown",
            "content": body,
        })
    if not files:
        raise HTTPException(
            404, f"'{title}' carries no runbook or body to download"
        )
    # pack requirements — the runbooks' custom:<node_id> refs resolved
    # against the registry's reverse index, annotated with what this
    # user already has. The launcher installs whatever is missing in
    # the same click (fire-and-forget — conda provisioning is minutes,
    # the files must never wait on it). An unreachable registry yields
    # an empty index: the download lands, the packs just don't
    # auto-install.
    refs = packref.runbook_node_refs(files)
    packs = []
    unresolved: list[str] = []
    if refs:
        index = packref.reverse_index(request.app.state.config)
        needed = sorted({index[n] for n in refs if n in index})
        unresolved = sorted(refs - set(index))
        if needed:
            try:
                have = {str(p.get("id"))
                        for p in hub_installer.installed_packs(
                            request.app.state, user.id)}
            except Exception:
                have = set()
            packs = [{"id": p, "installed": p in have} for p in needed]
    return {
        "title": title,
        "slug": slug,
        "folder": _filename_safe(slug),
        "files": files,
        "runbook_count": len(runbooks),
        "packs": packs,
        "unresolved_nodes": unresolved,
    }
