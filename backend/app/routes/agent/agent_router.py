# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Agent HTTP surface — thin router over ./service.

The backend owns the conversation: POST commits to the store, then
broadcasts the row over the event bus. Reconnected clients replay via
GET /sessions/{id}, never from the bus.
"""

import asyncio
import json
import os
import queue
import re
import secrets
import tempfile
from pathlib import Path
from typing import Any, Literal
from xml.sax.saxutils import escape as _esc


def _attr(s: str) -> str:
    """Attribute-safe escape — xml escape() leaves quotes alone, and
    filenames can carry them straight into the <attachment> attrs."""
    return _esc(s, {'"': "&quot;", "'": "&apos;"})

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel

from ...agent.attach import extract as extract_attachment, kind_for
from ...deps import CurrentUser, require_auth, verify_token
from ...core.store import Store
from . import service


def _store(request: Request) -> Store:
    user = require_auth(request)
    return request.app.state.user_ctx.store_for(user.id)

router = APIRouter(prefix="/api/agent", tags=["agent"])

PermissionMode = Literal["apprentice", "adept", "scribe", "archmage"]


class FlagsPatch(BaseModel):
    permission_mode: PermissionMode | None = None
    db_queries_enabled: bool | None = None
    compaction_enabled: bool | None = None
    memory_enabled: bool | None = None
    disabled_tools: list[str] | None = None
    deny: list[str] | None = None
    think: bool | None = None
    web_enabled: bool | None = None
    bio_enabled: bool | None = None
    web_search_url: str | None = None
    fallback_models: list[str] | None = None
    ingest_mode: Literal["off", "ask", "auto"] | None = None
    # glm-5.3+ always reasons — low|high|max; "default" clears the
    # override back to provider behavior (tool steps fall back to low)
    reasoning_effort: Literal["default", "low", "high", "max"] | None = None
    # sampling temperature — a number pins it on every step; "default"
    # clears the override back to provider behavior (gateway pins 0.2)
    temperature: Literal["default"] | float | None = None
    # context window for local models — ollama's daemon default is
    # 4096, far under an agent turn; unset uses the probed
    # context_length
    num_ctx: int | None = None
    # extra skill-discovery folder — pydantic can't name the dotted
    # key skills.py reads ("agent.skills.dir"), so the flat field gets
    # translated in service.patch_flags; "" disables the extra root
    agent_skills_dir: str | None = None


class SessionCreate(BaseModel):
    title: str | None = None
    model: str | None = None


class SessionPatch(BaseModel):
    title: str | None = None
    model: str | None = None
    archived: bool | None = None
    # marks a title write as machine-derived (first-message truncation)
    # — the auto-titler may revise it; any other rename owns the title
    title_auto: bool | None = None


class Mention(BaseModel):
    # "file" | "tool" | "skill" | "context" | "node" | "workflow" |
    # "notebook" | "database" | "run" | "env" | "chat" | "agent" —
    # free-form; the context block just prints type:id, and "agent"
    # additionally fires the routine's chat_mention hook
    type: str
    id: str              # file path, node ref, skill id, db name, …
    label: str | None = None


class Attachment(BaseModel):
    """An uploaded file attached to a message — paths point inside the
    sender's agent dir (<data>/users/<uid>/agent/uploads/…)."""

    name: str
    kind: str                       # pdf | docx | image | text | binary
    path: str                       # the raw upload
    extract_path: str | None = None  # extracted-text sibling, when any
    chars: int = 0                  # extracted length (0 = no extract)
    size: int = 0                   # raw bytes
    meta: dict[str, Any] = {}


class MessageMeta(BaseModel):
    """Per-send context — what was armed when the user hit send."""

    mode: PermissionMode | None = None
    model: str | None = None
    skills: list[str] = []
    mentions: list[Mention] = []
    attachments: list[Attachment] = []


class MessageBody(BaseModel):
    content: str
    meta: MessageMeta | None = None


# -- flags --------------------------------------------------------------------


@router.get("/flags")
def get_flags(request: Request) -> dict:
    return service.get_flags(_store(request))


@router.patch("/flags")
def patch_flags(request: Request, body: FlagsPatch) -> dict:
    return service.patch_flags(
        _store(request), request.app.state.bus, body.model_dump(),
        owner=require_auth(request).id,
    )


def _routines_for(request: Request, uid: str) -> list[dict]:
    try:
        from ...agent import routines as _R
        return _R.list_routines(
            request.app.state.user_ctx.store_for(uid), enabled_only=False)
    except Exception:
        return []


@router.get("/mentions")
def mention_sources(request: Request) -> dict:
    """The composer @-picker catalog — callable tools, discoverable
    skills, and db_query databases in one round-trip. Read-only; the
    flag-filtered tool list means a disabled tool can't even be
    picked."""
    from types import SimpleNamespace

    from ...agent import skills as _skills
    from ...agent.catalog import op_names
    from ...agent.tools import tool_schemas

    user = require_auth(request)
    flags = service.get_flags(_store(request))
    uctx = request.app.state.user_ctx
    # discover() only reads ctx.workspaces — a namespace stands in for
    # the full ToolContext a turn would build
    ctx = SimpleNamespace(
        workspaces=uctx.workspaces_for(user.id, user.home_dir)
    )
    return {
        "tools": [
            {
                "name": fn["name"],
                "description": (fn.get("description") or "").split("\n", 1)[
                    0
                ][:160],
            }
            for s in tool_schemas(flags)
            for fn in [s["function"]]
        ],
        "skills": [s.to_dict() for s in _skills.discover(ctx, flags)],
        "dbs": [
            {"name": name, "ops": ops}
            for name, ops in sorted(op_names().items())
        ],
        # routines answer @-mentions — type 'agent' so the composer can
        # address them; mention-trigger routines fire on chat.mention.
        # Disabled ones are listed too (hinted in the picker) — hidden
        # entirely, a user can't discover the category exists
        "routines": [
            {"id": r["id"], "name": r["name"], "enabled": r["enabled"],
             "trigger_kind": r["trigger_kind"],
             "avatar_seed": r.get("avatar_seed")}
            for r in _routines_for(request, user.id)
        ],
    }


@router.get("/knowledge-graphs")
def knowledge_graphs(request: Request) -> dict:
    """Every graph the agent has built — id, title, counts. The
    Experiments Knowledge tab lists these; each opens as an editor tab."""
    from ...agent.catalog.graph import list_graphs

    return {"graphs": list_graphs(_store(request))}


@router.delete("/knowledge-graphs/{graph_id}")
def delete_knowledge_graph(request: Request, graph_id: str) -> dict:
    """Delete one graph (the Knowledge tab's trash button). `main` is
    emptied; `profile` removes the user's rules/habits."""
    from ...agent.catalog.graph import drop_graph

    try:
        return drop_graph(_store(request), graph_id)
    except KeyError as e:
        raise HTTPException(404, str(e))


class GraphRename(BaseModel):
    title: str


@router.patch("/knowledge-graphs/{graph_id}")
def rename_knowledge_graph(request: Request, graph_id: str,
                           body: GraphRename) -> dict:
    """Rename a graph card (the Knowledge tab's pencil). `main`'s
    title is fixed."""
    from ...agent.catalog import CatalogError
    from ...agent.catalog.graph import rename_graph

    try:
        return rename_graph(_store(request), graph_id, body.title)
    except KeyError as e:
        raise HTTPException(404, str(e))
    except CatalogError as e:
        raise HTTPException(400, str(e))


@router.post("/knowledge-graphs/{graph_id}/duplicate")
def duplicate_knowledge_graph(request: Request, graph_id: str) -> dict:
    """Clone a graph into a new named graph (the Knowledge tab's
    Duplicate context-menu item)."""
    from ...agent.catalog import CatalogError
    from ...agent.catalog.graph import duplicate_graph

    try:
        return duplicate_graph(_store(request), graph_id)
    except KeyError as e:
        raise HTTPException(404, str(e))
    except CatalogError as e:
        raise HTTPException(400, str(e))


@router.get("/knowledge-graph")
def knowledge_graph(request: Request, limit: int = 500,
                    graph_id: str = "main") -> dict:
    """One entity graph (the db=graph store) — genes, proteins,
    pathways… Read-only feed; mutations still go through catalog ops
    so per-node/edge provenance survives."""
    from ...agent.catalog.graph import load_graph, norm_id

    gid = norm_id(graph_id)
    g = load_graph(_store(request), gid)
    nodes = g.nodes[:limit]
    keep = {n.id for n in nodes}
    edges = [e for e in g.edges
             if e.source in keep and e.target in keep]
    by_type: dict[str, int] = {}
    for n in nodes:
        t = n.node_type.value
        by_type[t] = by_type.get(t, 0) + 1
    return {
        "id": gid,
        "title": g.name,
        "nodes": [n.to_dict() for n in nodes],
        "edges": [e.to_dict() for e in edges],
        "stats": {
            "nodes": g.node_count,
            "edges": g.edge_count,
            "by_type": by_type,
        },
    }


@router.get("/profile")
def profile_items(request: Request) -> dict:
    """The user's rules + habits (the reserved `profile` graph, flat)."""
    from ...agent import profile as _p

    return {"items": _p.list_items(_store(request))}


@router.post("/profile/{item_id}/{action}")
def profile_action(request: Request, item_id: str, action: str) -> dict:
    """UI-driven edits: disable|enable|dismiss|delete|promote. A UI click
    is the user's own confirmation, so promote needs no extra quote."""
    from ...agent import profile as _p

    try:
        if action == "promote":
            return _p.promote(_store(request), item_id,
                              quote="confirmed in the Knowledge tab")
        return _p.set_status(_store(request), item_id, action)
    except KeyError as e:
        raise HTTPException(404, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))


# -- sessions (multi-chat) ------------------------------------------------------


@router.get("/sessions")
def list_sessions(request: Request) -> dict:
    return service.list_sessions(_store(request))


@router.post("/sessions", status_code=201)
def create_session(request: Request, body: SessionCreate) -> dict:
    return service.create_session(
        _store(request),
        title=body.title,
        model=body.model,
        bus=request.app.state.bus,
        owner=require_auth(request).id,
    )


# GET sub-routes MUST be declared before /sessions/{session_id:path} —
# the path converter swallows "/sessions/foo/reviews" as one id.


@router.get("/sessions/{session_id}/queue")
def list_queue(request: Request, session_id: str) -> dict:
    """User messages sent mid-turn that the model hasn't consumed —
    each steers at the next step boundary until then."""
    require_auth(request)
    store = _store(request)
    if not store.get_agent_session(session_id):
        raise HTTPException(status_code=404, detail="session not found")
    return {"queued": service.queued_messages(
        store, getattr(request.app.state, "agent_runner", None),
        session_id)}


@router.get("/sessions/{session_id}/reviews")
def list_reviews(request: Request, session_id: str) -> dict:
    """Pending agent changes — snapshot metadata only; diff fetches
    the before/after bodies."""
    require_auth(request)
    store = _store(request)
    if not store.get_agent_session(session_id):
        raise HTTPException(status_code=404, detail="session not found")
    return service.list_reviews(store, session_id)


@router.delete("/sessions/{session_id}/queue/{message_id}")
def cancel_queued(request: Request, session_id: str,
                  message_id: int) -> dict:
    """Drop a queued message before the model sees it. Already-seen
    rows are 409 — a steer in flight can't be taken back."""
    user = require_auth(request)
    store = _store(request)
    if not store.get_agent_session(session_id):
        raise HTTPException(status_code=404, detail="session not found")
    result = service.cancel_queued(
        store, request.app.state.bus,
        getattr(request.app.state, "agent_runner", None),
        session_id, message_id, owner=user.id)
    if result.get("error") == "not_found":
        raise HTTPException(status_code=404, detail="message not found")
    if result.get("error") == "already_delivered":
        raise HTTPException(
            status_code=409,
            detail="the model already saw this message")
    return result


@router.get("/sessions/{session_id}/reviews/{review_id}/diff")
def review_diff(request: Request, session_id: str,
                review_id: str) -> dict:
    user = require_auth(request)
    store = _store(request)
    if not store.get_agent_session(session_id):
        raise HTTPException(status_code=404, detail="session not found")
    uctx = request.app.state.user_ctx
    try:
        return service.review_diff(
            store, uctx.files_for(user.id, user.home_dir),
            session_id, review_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="review not found")


@router.get("/sessions/{session_id:path}")
def get_session_detail(request: Request, session_id: str) -> dict:
    detail = service.session_detail(_store(request), session_id)
    if detail is None:
        raise HTTPException(status_code=404, detail="session not found")
    return detail


@router.patch("/sessions/{session_id:path}")
def patch_session(request: Request, session_id: str, body: SessionPatch) -> dict:
    session = service.patch_session(
        _store(request),
        session_id,
        body.model_dump(exclude_unset=True),
        bus=request.app.state.bus,
        owner=require_auth(request).id,
    )
    if session is None:
        raise HTTPException(status_code=404, detail="session not found")
    return session


@router.post("/sessions/{session_id}/fork", status_code=201)
def fork_session(
    request: Request, session_id: str, until: int | None = None
) -> dict:
    session = service.fork_session(
        _store(request),
        session_id,
        bus=request.app.state.bus,
        owner=require_auth(request).id,
        until=until,
    )
    if session is None:
        raise HTTPException(status_code=404, detail="session not found")
    return session


@router.delete("/sessions/{session_id:path}")
def delete_session(request: Request, session_id: str) -> dict:
    if not service.delete_session(
        _store(request),
        session_id,
        bus=request.app.state.bus,
        owner=require_auth(request).id,
    ):
        raise HTTPException(status_code=404, detail="session not found")
    return {"ok": True}


@router.post("/sessions/{session_id}/messages", status_code=201)
async def post_chat_message(request: Request, session_id: str, body: MessageBody) -> dict:
    user = require_auth(request)
    # exclude_unset — meta persists verbatim, so absent fields stay
    # absent rather than materializing as empty lists
    meta = body.meta.model_dump(exclude_unset=True) if body.meta else None
    store = _store(request)

    # attachments ride in meta for the UI chips AND get composed into
    # the stored body — history replays content, not meta, so the
    # block is the only place the model sees them on later turns
    content = body.content
    if meta and meta.get("attachments"):
        block = await asyncio.to_thread(
            _attachments_block, meta["attachments"],
            Path(store.data_dir) / "agent")
        if block:
            content = f"{content}\n\n{block}" if content.strip() else block

    ctx = _turn_context(request, user, session_id)

    def enqueue(sid: str) -> bool:
        return request.app.state.agent_runner.enqueue(ctx)

    result = service.post_message(
        store,
        request.app.state.bus,
        session_id,
        content,
        meta=meta,
        owner=user.id,
        enqueue=enqueue,
    )
    if result is None:
        raise HTTPException(status_code=404, detail="session not found")
    if meta:
        for m in meta.get("mentions") or []:
            if m.get("type") == "agent" and m.get("id"):
                request.app.state.bus.publish("chat.mention", {
                    "routine_id": m["id"],
                    "message_id": (result.get("user") or {}).get("id"),
                    "session_id": session_id,
                    "text": body.content[:500],
                }, owner=user.id)
    return result


# -- attachments ---------------------------------------------------------------

MAX_UPLOAD_BYTES = 64 * 1024 * 1024   # chat attachments aren't genomics
MAX_ATTACHMENTS = 6                   # per message
ATTACH_PREVIEW_CHARS = 3_000          # inline digest per attachment


@router.post("/uploads", status_code=201)
async def upload_attachment(request: Request, name: str) -> StreamingResponse:
    """Stream a chat attachment to <user_dir>/agent/uploads/<slot>/ —
    data dir, never the repo — then run the format's extractor and keep
    the text beside it as `extract.txt`. The response is ndjson:
    `{"stage":"extract","pct":N}` progress lines while the extractor
    runs (pdf pages report real percentages), then one final
    `{"attachment": {...}}` line. The attachment dict rides verbatim in
    message meta; the model reads the extract inline and can file_op
    the raw/extracted paths (agent dir is a trusted file_op root)."""
    store = _store(request)
    root = Path(store.data_dir) / "agent" / "uploads"
    safe = re.sub(r"[^\w.() -]+", "_", Path(name).name).strip(". ")
    safe = safe[:80] or "upload"
    slot = root / f"{secrets.token_hex(4)}_{safe}"
    slot.mkdir(parents=True, exist_ok=True)
    target = slot / safe

    written = 0
    fd, tmp = tempfile.mkstemp(dir=slot, prefix=".u-", suffix=".part")
    try:
        with os.fdopen(fd, "wb") as out:
            async for chunk in request.stream():
                written += len(chunk)
                if written > MAX_UPLOAD_BYTES:
                    raise HTTPException(413, "attachment too large")
                out.write(chunk)
        os.replace(tmp, target)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise

    head = target.read_bytes()[:4096]
    kind = kind_for(safe, head)

    async def gen():
        yield json.dumps({"stage": "extract", "pct": 0}) + "\n"
        # the extractor runs in a thread — progress callbacks land in a
        # thread-safe queue this generator drains into the stream
        q: queue.SimpleQueue[int] = queue.SimpleQueue()
        task = asyncio.create_task(
            asyncio.to_thread(extract_attachment, target, kind, q.put))
        while not task.done() or not q.empty():
            while not q.empty():
                yield json.dumps(
                    {"stage": "extract", "pct": q.get()}) + "\n"
            if not task.done():
                await asyncio.sleep(0.03)
        info = task.result()
        extract_path = None
        chars = 0
        if info.get("text"):
            try:
                xp = slot / "extract.txt"
                xp.write_text(info["text"])
                extract_path = str(xp)
                chars = len(info["text"])
            except OSError:
                pass  # extract file is a cache — raw path still valid
        yield json.dumps({
            "attachment": {
                "name": safe,
                "kind": kind,
                "path": str(target),
                "extract_path": extract_path,
                "chars": chars,
                "size": written,
                "meta": info.get("meta") or {},
            }
        }) + "\n"

    return StreamingResponse(
        gen(), media_type="application/x-ndjson", status_code=201)


@router.get("/uploads/raw")
def attachment_raw(request: Request, path: str,
                   token: str | None = None) -> FileResponse:
    """Serve an upload back to the UI (thumbnails, previews). <img>
    can't carry an Authorization header, so the session token rides as
    ?token= — same channel as file downloads. Confined to the caller's
    uploads dir; anything else is a plain 404."""
    if not token:
        raise HTTPException(401, "authentication required")
    verified = verify_token(request, token)
    user = verified and request.app.state.users.get(verified["user_id"])
    if not user:
        raise HTTPException(401, "invalid or expired session")
    store = request.app.state.user_ctx.store_for(user["id"])
    root = (Path(store.data_dir) / "agent" / "uploads").resolve()
    try:
        p = Path(path).resolve()
    except OSError:
        raise HTTPException(404, "not found")
    if not p.is_file() or (p != root and root not in p.parents):
        raise HTTPException(404, "not found")
    return FileResponse(p)


def _attachments_block(atts: list[dict[str, Any]] | None,
                       agent_root: Path) -> str:
    """Message-body trailer the model reads: one <attachment> element
    per upload with an inline extract digest + the raw/extract paths.
    Paths are client-supplied — only reads under the sender's agent
    dir are honored, so meta can't smuggle an arbitrary file into the
    model's context."""
    if not atts:
        return ""
    root = agent_root.resolve()
    parts = ["<attachments>"]
    for a in atts[:MAX_ATTACHMENTS]:
        name = _attr(str(a.get("name") or "file"))
        kind = str(a.get("kind") or "binary")
        path = str(a.get("path") or "")
        xp = str(a.get("extract_path") or "")
        body = ""
        if xp:
            try:
                p = Path(xp).resolve()
                if p == root or root in p.parents:
                    body = p.read_text(errors="replace")[
                        :ATTACH_PREVIEW_CHARS]
            except OSError:
                body = ""
        if not body:
            if kind == "image":
                body = (
                    "image file — attached raw for vision-capable "
                    "models; on other models process it via tools.")
            else:
                body = ("no text extraction for this format — the file "
                        "is at `file`; process it with tools")
        attrs = f'name="{name}" kind="{_attr(kind)}" file="{_attr(path)}"'
        if xp:
            attrs += f' text="{_attr(xp)}"'
        parts.append(f"<attachment {attrs}>\n{body}\n</attachment>")
    parts.append("</attachments>")
    return "\n".join(parts)


@router.get("/running")
def running_sessions(request: Request) -> dict:
    require_auth(request)
    return service.running_sessions(
        getattr(request.app.state, "agent_runner", None))


@router.post("/sessions/{session_id}/stop")
def stop_turn(request: Request, session_id: str) -> dict:
    """Cancel the session's running turn. The runner's cancel path
    persists a 'Stopped' row, resolves pending asks, and still
    broadcasts turn_end — every client's live state settles."""
    require_auth(request)
    if not _store(request).get_agent_session(session_id):
        raise HTTPException(status_code=404, detail="session not found")
    stopped = request.app.state.agent_runner.stop_turn(session_id)
    return {"ok": True, "stopped": stopped}


# -- queued (unseen) user messages ----------------------------------------------
# GET /queue and DELETE /queue/{id} live before the :path session
# routes; this section keeps the review write ops.


# -- file review queue -----------------------------------------------------------


@router.post("/sessions/{session_id}/reviews/accept-all")
def accept_all_reviews(request: Request, session_id: str) -> dict:
    user = require_auth(request)
    store = _store(request)
    if not store.get_agent_session(session_id):
        raise HTTPException(status_code=404, detail="session not found")
    return service.review_accept_all(
        store, request.app.state.bus, session_id, owner=user.id)


@router.post("/sessions/{session_id}/reviews/reject-all")
def reject_all_reviews(request: Request, session_id: str) -> dict:
    user = require_auth(request)
    store = _store(request)
    if not store.get_agent_session(session_id):
        raise HTTPException(status_code=404, detail="session not found")
    uctx = request.app.state.user_ctx
    return service.review_reject_all(
        store, uctx.files_for(user.id, user.home_dir),
        request.app.state.bus, session_id, owner=user.id)


@router.post("/sessions/{session_id}/reviews/{review_id}/accept")
def accept_review(request: Request, session_id: str,
                  review_id: str) -> dict:
    user = require_auth(request)
    store = _store(request)
    if not store.get_agent_session(session_id):
        raise HTTPException(status_code=404, detail="session not found")
    if not service.review_accept(
            store, request.app.state.bus, session_id, review_id,
            owner=user.id):
        raise HTTPException(status_code=404, detail="review not found")
    return {"ok": True}


@router.post("/sessions/{session_id}/reviews/{review_id}/reject")
def reject_review(request: Request, session_id: str,
                  review_id: str) -> dict:
    user = require_auth(request)
    store = _store(request)
    if not store.get_agent_session(session_id):
        raise HTTPException(status_code=404, detail="session not found")
    uctx = request.app.state.user_ctx
    result = service.review_reject(
        store, uctx.files_for(user.id, user.home_dir),
        request.app.state.bus, session_id, review_id, owner=user.id)
    if not result.get("ok"):
        status = 404 if result.get("reason") == "not_found" else 409
        raise HTTPException(
            status_code=status,
            detail="snapshot can not be restored"
            if status == 409 else "review not found")
    return result


def _turn_context(request: Request, user: CurrentUser, session_id: str):
    """The per-turn service bundle every tool call sees — resolved once
    per message, passed to the runner."""
    return service.turn_context(
        request.app.state, user.id, user.home_dir, session_id,
        user.os_username)


# -- asks — the question/permission answer channel -------------------------------


class AskAnswer(BaseModel):
    answer: str | None = None       # ask_user: the human's reply text
    approved: bool | None = None    # permission ask: yes/no
    always: bool = False            # permission: grant the pattern scope
    message: str = ""               # rejection steering feedback


@router.get("/asks")
def list_asks(request: Request) -> dict:
    user = require_auth(request)
    return service.pending_asks(user.id)


@router.post("/asks/{request_id}")
def answer_ask(request: Request, request_id: str, body: AskAnswer) -> dict:
    user = require_auth(request)
    # capture the session before resolving — once answered the ask is
    # gone from the registry
    sid = next((a.get("session_id") for a in service.pending_asks(
        user.id)["asks"] if a["id"] == request_id), None)
    ok = service.resolve_ask(
        request_id, answer=body.answer, approved=body.approved,
        message=body.message, always=body.always, user_id=user.id)
    if not ok:
        raise HTTPException(status_code=404, detail="ask not found or already answered")
    # sweep the card on every client — the ask may have been answered
    # from another window, and a denial sweeps the session's siblings
    request.app.state.bus.publish("agent.ask_resolved", {
        "request_id": request_id,
        "session_id": sid,
        "approved": body.approved is not False,
    }, owner=user.id)
    return {"ok": True}


# -- studio commands — the UI's reply channel -----------------------------------


class StudioResultBody(BaseModel):
    """The StudioResult the frontend's registry produced for a
    studio_command — ferried back verbatim as the tool's result."""
    result: Any = None


@router.post("/studio-result/{request_id}")
def studio_result(request_id: str, request: Request,
                  body: StudioResultBody) -> dict:
    user = require_auth(request)
    from ...agent.tools.studio_ops import resolve_studio
    if not resolve_studio(request_id, body.result, owner=user.id):
        raise HTTPException(
            404, "studio command not found or already answered")
    return {"ok": True}


# -- models ---------------------------------------------------------------------


@router.get("/models")
async def list_models(request: Request) -> dict:
    require_auth(request)
    # prefer the provider registry — env-aware URL + capabilities +
    # context lengths; the flat name list is the offline fallback.
    # `hosted` is the paid-tier catalog the picker locks on free plans.
    models: list = []
    try:
        models = await request.app.state.agent_runner.registry \
            .list_models()
    except Exception:
        pass
    if not models:
        # offline ollama probe returns bare tags — mark them local &
        # free so the picker's plan gate never locks the user's own
        # daemon rows
        models = [
            {"name": n, "provider": "ollama", "free": True}
            for n in service.list_models().get("models", []) if n
        ]
    return {
        "models": models,
        "hosted": service.hosted_catalog(
            getattr(request.app.state, "config", None), models),
    }


# -- legacy single-session surface ------------------------------------------------


class LegacyMessageBody(BaseModel):
    content: str


@router.get("/session")
def get_session(request: Request) -> dict:
    return service.get_session(_store(request))


@router.post("/messages")
async def post_message(request: Request, body: LegacyMessageBody) -> dict:
    user = require_auth(request)
    store = _store(request)
    session_id = store.agent_session_id()
    ctx = _turn_context(request, user, session_id)
    return service.post_message_legacy(
        store, request.app.state.bus, body.content,
        owner=user.id,
        enqueue=lambda sid: request.app.state.agent_runner.enqueue(ctx),
    )
