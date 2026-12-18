# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Agent service — domain logic for the agent surface.

The api/ router stays a thin HTTP layer; everything that knows about
flags semantics, sessions, or message ordering lives here. When the
model loop lands it mounts behind post_message() — the persistence and
broadcast path doesn't change.

Implements AGENT_CONTROL_PLANE §1: one AgentFlags object per user,
persisted as a setting, read at gate time, mutated live.

Chat sessions are independent conversations — each holds its own
model pick and message history; messages carry the per-send context
(meta: permission mode, model, @-mentioned files/tools, skills) so the
model loop can replay exactly what the user had armed.
"""

import json
import urllib.request
from typing import Any, Literal

from ...core import endpoints
from ...core.bus import EventBus
from ...core.store import Store

PermissionMode = Literal["apprentice", "adept", "scribe", "archmage"]

DEFAULT_FLAGS: dict[str, Any] = {
    "permission_mode": "adept",
    "db_queries_enabled": True,
    "compaction_enabled": True,
    "memory_enabled": True,
    "ingest_mode": "auto",
    "reasoning_effort": "high",
    "disabled_tools": [],
    "deny": [],
}

FLAGS_KEY = "agent.flags"


def _ollama_tags_url() -> str:
    return f"{endpoints.resolve().ollama_url}/api/tags"


def get_flags(store: Store) -> dict[str, Any]:
    return {**DEFAULT_FLAGS, **(store.get_setting(FLAGS_KEY) or {})}


def patch_flags(
    store: Store, bus: EventBus, patch: dict[str, Any], owner: str | None = None
) -> dict[str, Any]:
    # the flat field lands as the dotted key skills.py's extra-root
    # discovery reads — popping keeps the flat name out of the store
    skills_dir = patch.pop("agent_skills_dir", None)
    if skills_dir is not None:
        patch["agent.skills.dir"] = skills_dir
    # atomic merge under the store's write lock — concurrent PATCHes on
    # disjoint fields can't lose each other's updates
    def merge(current: dict[str, Any] | None) -> dict[str, Any]:
        flags = {**DEFAULT_FLAGS, **(current or {})}
        flags.update({k: v for k, v in patch.items() if v is not None})
        return flags

    flags = store.update_setting_json(FLAGS_KEY, merge)
    bus.publish("agent.flags", flags, owner=owner)
    return flags


# -- sessions -----------------------------------------------------------------


def list_sessions(store: Store) -> dict[str, Any]:
    return {"sessions": store.list_agent_sessions()}


def create_session(
    store: Store,
    title: str | None = None,
    model: str | None = None,
    bus: EventBus | None = None,
    owner: str | None = None,
) -> dict[str, Any]:
    session = store.create_agent_session(title=title, model=model)
    if bus is not None:
        # every open window grows the tab — one create, one broadcast
        bus.publish("agent.session", session, owner=owner)
    return session


def session_detail(store: Store, session_id: str) -> dict[str, Any] | None:
    session = store.get_agent_session(session_id)
    if session is None:
        return None
    return {
        "session": session,
        "messages": store.list_agent_messages(session_id),
    }


def patch_session(
    store: Store,
    session_id: str,
    patch: dict[str, Any],
    bus: EventBus | None = None,
    owner: str | None = None,
) -> dict[str, Any] | None:
    title_auto = patch.pop("title_auto", None)
    session = store.patch_agent_session(
        session_id,
        title=patch.get("title"),
        model=patch.get("model"),
        archived=patch.get("archived"),
    )
    if session is not None and "title" in patch:
        # title ownership decides whether the auto-titler may still
        # revise it: an explicit auto write stays replaceable, every
        # other rename (UI dialog, agent op) is user-owned for good
        from ...agent.title import AUTO_KEY
        key = f"{AUTO_KEY}.{session_id}"
        if title_auto:
            store.set_setting(key, True)
        else:
            store.delete_setting(key)
    if session is not None and bus is not None:
        # renames, model picks and archive/unarchive land in every window
        bus.publish("agent.session", session, owner=owner)
    return session


def fork_session(
    store: Store,
    session_id: str,
    bus: EventBus | None = None,
    owner: str | None = None,
    until: int | None = None,
) -> dict[str, Any] | None:
    """Duplicate a whole conversation — the new session lands in every
    window's tab strip via the same agent.session broadcast as create.
    `until` clones only up to that message id — a mid-chat branch."""
    session = store.fork_agent_session(session_id, until)
    if session is not None and bus is not None:
        bus.publish("agent.session", session, owner=owner)
    return session


def delete_session(
    store: Store,
    session_id: str,
    bus: EventBus | None = None,
    owner: str | None = None,
) -> bool:
    ok = store.delete_agent_session(session_id)
    if ok and bus is not None:
        bus.publish("agent.session_deleted", {"id": session_id}, owner=owner)
    return ok


def post_message(
    store: Store,
    bus: EventBus,
    session_id: str,
    content: str,
    meta: dict[str, Any] | None = None,
    owner: str | None = None,
    enqueue: Any = None,
) -> dict[str, Any] | None:
    """Commit the user message, broadcast it, then hand the turn to the
    model loop — the assistant's rows arrive over the bus as the turn
    streams (`agent.delta`/`agent.tool`/`agent.message`). `enqueue` is
    the runner's per-session kick; without it the message still stores
    and broadcasts, the turn just never starts (tests, detached calls)."""
    if store.get_agent_session(session_id) is None:
        return None

    user_msg = store.append_agent_message(session_id, "user", content, meta=meta)

    queued = False
    if enqueue is not None:
        # a live turn answers True — the client marks the message as a
        # queued steer right away instead of waiting for the turn's
        # first event (which can be many seconds out on a thinking
        # model) to learn the input wasn't lost. enqueue only schedules
        # the task — nothing runs until post_message returns, so the
        # flag patch still lands before any turn event
        queued = bool(enqueue(session_id))
    if queued:
        # the row sits in the transcript at SEND position even though
        # strict queueing means the model only reads it after this
        # turn settles — flag it so the UI pins the bubble to that
        # point (started_at) and opens a fresh stats turn rather than
        # merging it into the one it waited behind
        try:
            store.patch_agent_message_meta(user_msg["id"], {"queued": True})
        except Exception:
            pass
        # durable flag or not, the broadcast row and POST response
        # still carry it — the client marks the wait now
        user_msg["meta"] = {**(user_msg.get("meta") or {}),
                            "queued": True}
    bus.publish("agent.message", user_msg, owner=owner)

    from ...agent import profile as _profile
    _profile.observe_message(store, content, session_id=session_id)

    return {"session_id": session_id, "user": user_msg,
            "accepted": True, "queued": queued}


# -- legacy single-session surface (pre-multi-tab clients) --------------------


def get_session(store: Store) -> dict[str, Any]:
    session_id = store.agent_session_id()
    return {"session_id": session_id, "messages": store.list_agent_messages(session_id)}


def post_message_legacy(
    store: Store, bus: EventBus, content: str, owner: str | None = None,
    enqueue: Any = None,
) -> dict[str, Any]:
    session_id = store.agent_session_id()
    result = post_message(
        store, bus, session_id, content, owner=owner, enqueue=enqueue)
    assert result is not None  # agent_session_id() just created/verified it
    return result


# -- asks (questions + permission waits) ---------------------------------------


def pending_asks(user_id: str) -> dict[str, Any]:
    from ...agent.gate import ASKS
    return {"asks": ASKS.pending(owner=user_id)}


def running_sessions(runner: Any) -> dict[str, Any]:
    """Sessions with a live turn — lets a refreshed window mark chats
    that are still generating even when their tabs are closed."""
    fn = getattr(runner, "running_sessions", None)
    return {"running": fn() if fn else []}


# -- turn context + restart recovery --------------------------------------------


def turn_context(state: Any, user_id: str, home_dir: str | None,
                 session_id: str, os_username: str | None = None) -> Any:
    """The per-turn service bundle every tool call sees — same shape
    the message route builds, shared with the boot recovery sweep."""
    from ...agent.tools import ToolContext
    from ...hub.client import HubClient

    uctx = state.user_ctx
    return ToolContext(
        store=uctx.store_for(user_id),
        workspaces=uctx.workspaces_for(user_id, home_dir),
        files=uctx.files_for(user_id, home_dir),
        terminal=getattr(state, "terminal", None),
        orch=orch_for(state, user_id),
        bus=state.bus,
        packages=getattr(state, "packages", None),
        # the registry handle — db=hub reads/installs ride the caller's
        # stored hub tokens, exactly like the /api/hub/* proxy
        hub=HubClient(state, user_id),
        user_id=user_id,
        session_id=session_id,
        os_username=os_username,
        home_dir=home_dir,
    )


def orch_for(state: Any, user_id: str) -> Any:
    """The lazy per-user orchestrator — shared instance so agent casts
    land in the same run store (built by the shared factory)."""
    from ...orchestrator.service import get_orchestrator
    runner = getattr(state, "agent_runner", None)
    decider = None
    if runner is not None:
        from ...agent.router_bridge import RouterDecider
        decider = RouterDecider(
            state.user_ctx.store_for(user_id), runner.registry)
    return get_orchestrator(state, user_id, decider=decider)


def recover_turns(state: Any) -> int:
    """Boot sweep — resume turns whose exec claim survived a process
    death. A claim the runner didn't release means the turn died
    mid-flight; each resume bumps the attempt count so a crash loop
    gives up after RESUME_MAX and terminalises honestly."""
    import logging
    from pathlib import Path

    from ...agent.loop import _CLAIM_KEY, RESUME_MAX

    log = logging.getLogger(__name__)
    runner = getattr(state, "agent_runner", None)
    uctx = getattr(state, "user_ctx", None)
    if runner is None or uctx is None:
        return 0
    root = Path(uctx.data_dir) / "users"
    if not root.is_dir():
        return 0
    resumed = 0
    for d in sorted(root.iterdir()):
        if not d.is_dir():
            continue
        uid = d.name
        try:
            store = uctx.store_for(uid)
            sessions = store.list_agent_sessions()
        except Exception:
            continue
        for s in sessions:
            sid = s.get("id")
            if not sid:
                continue
            claim = store.get_setting(f"{_CLAIM_KEY}.{sid}")
            if not isinstance(claim, dict):
                continue
            attempts = int(claim.get("attempts") or 0)
            # graceful-marked claims (clean shutdown) resume regardless
            # of count — the ceiling only gates turns that keep dying
            if attempts >= RESUME_MAX and not claim.get("graceful"):
                # repeated crash resumes — stop trying, say so
                row = store.append_agent_message(
                    sid, "assistant",
                    "_Interrupted by a restart — this turn could not "
                    "be resumed. Ask me to pick up where it left off._",
                    meta={"interrupted": True})
                try:
                    state.bus.publish("agent.message", row, owner=uid)
                except Exception:
                    pass
                store.delete_setting(f"{_CLAIM_KEY}.{sid}")
                continue
            user = state.users.get(uid) if hasattr(state, "users") \
                else None
            home = user.get("home_dir") if isinstance(user, dict) \
                else getattr(user, "home_dir", None)
            os_user = user.get("os_username") if isinstance(user, dict) \
                else getattr(user, "os_username", None)
            try:
                ctx = turn_context(state, uid, home, sid, os_user)
                if runner.enqueue_threadsafe(ctx):
                    resumed += 1
                    log.info("resuming orphaned agent turn (session %s, "
                             "attempt %d)", sid, attempts + 1)
                else:
                    log.warning("no loop bound — cannot resume "
                                "session %s", sid)
            except Exception:
                log.exception("failed to resume session %s", sid)
    return resumed


# -- queued (unseen) user messages ----------------------------------------------


def queued_messages(store: Store, runner: Any,
                    session_id: str) -> list[dict[str, Any]]:
    """User rows the running turn hasn't consumed yet — they wait for
    their own turn. Marked at send (meta.queued) and unmarked at
    pickup (meta.started_at), so the list never leans on the runner's
    watermark — a cold runner (restart) can't tell history from a
    waiter by id alone. Idle sessions have no queue."""
    running = session_id in (
        getattr(runner, "running_sessions", lambda: [])()
        if runner is not None else [])
    if not running:
        return []
    return [r for r in store.list_agent_messages(session_id)
            if r["role"] == "user"
            and (r.get("meta") or {}).get("queued")
            and not (r.get("meta") or {}).get("started_at")]


def cancel_queued(store: Store, bus: EventBus, runner: Any,
                  session_id: str, message_id: int,
                  owner: str | None = None) -> dict[str, Any]:
    """Delete a queued user message before the model sees it. A row
    the turn already read is 409 — it's a steer in flight, not a
    queue entry."""
    row = next((r for r in store.list_agent_messages(session_id)
                if r["id"] == message_id), None)
    if row is None or row["role"] != "user":
        return {"error": "not_found"}
    meta = row.get("meta") or {}
    # started_at = the model already read it (a steer in flight); a
    # row that was never queued is history — neither is a queue
    # entry the caller can take back
    if meta.get("started_at") or not meta.get("queued"):
        return {"error": "already_delivered"}
    if not store.delete_agent_message(session_id, message_id):
        return {"error": "not_found"}
    bus.publish("agent.message_deleted",
                {"session_id": session_id, "id": message_id},
                owner=owner)
    return {"ok": True}


# -- file review queue -----------------------------------------------------------


def _review_public(row: dict[str, Any]) -> dict[str, Any]:
    """List rows omit `before` — the snapshot can be 200k chars; the
    diff endpoint serves it on demand."""
    return {k: v for k, v in row.items() if k != "before"}


def list_reviews(store: Store, session_id: str) -> dict[str, Any]:
    from ...agent import review as _review
    return {"pending": [_review_public(r) for r in
                        _review.list_pending(store, session_id)]}


def review_diff(store: Store, files: Any, session_id: str,
                review_id: str) -> dict[str, Any]:
    from ...agent import review as _review
    return _review.diff(store, session_id, review_id, files)


def review_accept(store: Store, bus: EventBus, session_id: str,
                  review_id: str, owner: str | None = None) -> bool:
    from ...agent import review as _review
    ok = _review.accept(store, session_id, review_id)
    if ok:
        _review.notify_review(bus, session_id, owner)
    return ok


def review_reject(store: Store, files: Any, bus: EventBus,
                  session_id: str, review_id: str,
                  owner: str | None = None) -> dict[str, Any]:
    """{ok} or {ok, restored} — an unrestorable snapshot (oversized /
    unreadable when written) refuses rather than losing data."""
    from ...agent import review as _review
    row = next((r for r in _review.list_pending(store, session_id)
                if r.get("id") == review_id), None)
    if row is None:
        return {"ok": False, "reason": "not_found"}
    # existed but the snapshot failed (oversized/unreadable) — reject
    # would write empty bytes over real data, so refuse
    if row.get("existed") and row.get("before") is None:
        return {"ok": False, "reason": "unrestorable"}
    if not _review.reject(store, session_id, review_id, files):
        return {"ok": False, "reason": "unrestorable"}
    _review.notify_review(bus, session_id, owner)
    return {"ok": True, "restored": True}


def review_accept_all(store: Store, bus: EventBus, session_id: str,
                      owner: str | None = None) -> dict[str, Any]:
    from ...agent import review as _review
    n = 0
    for r in _review.list_pending(store, session_id):
        if _review.accept(store, session_id, r["id"]):
            n += 1
    _review.notify_review(bus, session_id, owner)
    return {"accepted": n}


def review_reject_all(store: Store, files: Any, bus: EventBus,
                      session_id: str,
                      owner: str | None = None) -> dict[str, Any]:
    from ...agent import review as _review
    rejected, failed = 0, []
    for r in _review.list_pending(store, session_id):
        if r.get("existed") and r.get("before") is None:
            failed.append(r["id"])
            continue
        if _review.reject(store, session_id, r["id"], files):
            rejected += 1
        else:
            failed.append(r["id"])
    _review.notify_review(bus, session_id, owner)
    return {"rejected": rejected, "failed": failed}


def resolve_ask(request_id: str, answer: Any = None,
                approved: bool | None = None,
                message: str = "", always: bool = False,
                user_id: str | None = None) -> bool:
    from ...agent.gate import ASKS
    if approved is False:
        return ASKS.reject(request_id, message, owner=user_id)
    return ASKS.resolve(
        request_id, {"answer": answer, "approved": True if approved is None
                     else approved, "always": always, "message": message},
        owner=user_id)


# -- models -------------------------------------------------------------------

# Cloud models the paid tier sells — the picker's upsell catalog on free
# plans (gateway /v1/models needs a key free users don't have, so the
# lineup is declared here). config.json "agent": {"hosted_models": [...]}
# overrides; entries take a name or {name, context_length} dict.
DEFAULT_HOSTED_MODELS: list[dict[str, Any]] = [
    {"name": "glm-5.3-flash", "context_length": 131_072},
    {"name": "deepseek-v4.1-flash", "context_length": 131_072},
]


def hosted_catalog(config: Any, live: list[Any]) -> list[dict[str, Any]]:
    """Hosted models NOT already usable — deduped against the live list
    so an armed model never shows as a locked upsell row."""
    cfg = config.get("agent") if config is not None else None
    rows = (cfg.get("hosted_models") if isinstance(cfg, dict)
            else None) or DEFAULT_HOSTED_MODELS
    live_names = {
        (m.get("name") if isinstance(m, dict) else m) or "" for m in live
    }
    # the registry prefixes provider names — a live 'gateway:glm-5' also
    # covers a hosted 'glm-5'
    live_names |= {n.split(":", 1)[1] for n in live_names if ":" in n}
    out = []
    for row in rows:
        if isinstance(row, str):
            row = {"name": row}
        if not isinstance(row, dict) or not row.get("name"):
            continue
        if row["name"] in live_names:
            continue
        out.append({
            "name": row["name"],
            "provider": "sorcery",
            "context_length": row.get("context_length"),
            "free": False,
        })
    return out


def list_models() -> dict[str, Any]:
    """Probe the local Ollama daemon for installed models. Returns an
    empty list when the daemon is down — the UI falls back to freeform."""
    try:
        with urllib.request.urlopen(_ollama_tags_url(), timeout=0.5) as r:
            data = json.loads(r.read().decode())
        return {"models": sorted(m.get("name", "") for m in data.get("models", []))}
    except Exception:
        return {"models": []}
