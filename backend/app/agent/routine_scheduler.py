# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""RoutineScheduler — the engine that fires routine rows.

Three independent feeds converge on one claim path (routines.claim_fire,
whose UNIQUE(routine_id, fire_key) is the dedupe mutex):

  tick       — 1s sweep for schedule triggers due (next_run_at <= now)
  bus        — files.changed / run.finished / chat.mention / mention requeue
  reconcile  — periodic walk of watched roots diffed against
               agent_routine_seen; catches events the transient bus
               dropped (watch floor — bus loss ≠ lost files)

Boot: per-user stores are scanned under data_dir/users/*/; orphaned
run rows settle as 'interrupted', missed schedules fire once as
boot_catchup (no back-fill), and pending approvals survive untouched.

Everything runs on the app's asyncio loop; store work hops through
asyncio.to_thread so a slow disk never stalls requests.
"""

from __future__ import annotations

import asyncio
import fnmatch
import json
import logging
import os
import time
import threading
from collections import deque
from pathlib import Path
from typing import Any

from . import routines as R

log = logging.getLogger(__name__)

# how deep run_finished hook chains may nest before we stop firing
MAX_HOOK_DEPTH = 3
RECONCILE_S = float(os.environ.get("SORCERY_ROUTINE_RECONCILE_S", "300"))
TICK_S = float(os.environ.get("SORCERY_ROUTINE_TICK_S", "1"))
BUS_QUEUE = 4096
# mention requeue is in-memory and bounded — a persistent backlog would
# need its own table; three attempts over ~15s covers a busy run
_REQUEUE_SCAN = 1.0


def _routine_ts(routine: dict[str, Any]) -> float:
    """created_at is SQLite datetime('now') — UTC, naive. Parsing it as
    local time shifts it by the host offset; pin UTC explicitly."""
    from datetime import datetime, timezone
    try:
        dt = datetime.fromisoformat(str(routine.get("created_at") or ""))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return 0.0


class RoutineScheduler:
    """Owns the tick/bus/reconcile loops and the spawn entry.

    state: app.state duck — needs .user_ctx, .bus, .agent_runner.
    """

    def __init__(self, state: Any, *, tick_s: float = TICK_S,
                 reconcile_s: float = RECONCILE_S) -> None:
        self.state = state
        self.tick_s = tick_s
        self.reconcile_s = reconcile_s
        self._tasks: list[asyncio.Task] = []
        self._queue: asyncio.Queue | None = None
        self._requeue: deque[dict[str, Any]] = deque()
        # bus-consumer threads append, the tick thread drains — the
        # drain rebuilds the deque, so both sides take this lock
        self._rq_lock = threading.Lock()
        self._stopping = False
        self._loop: asyncio.AbstractEventLoop | None = None

    # -- lifecycle --------------------------------------------------------

    def start(self) -> None:
        """Lifespan call — runs ON the app loop (TASKS.bind happens in
        ensure_ctx/enqueue, both driven from here)."""
        self._loop = asyncio.get_running_loop()
        self._queue = self.state.bus.subscribe(maxsize=BUS_QUEUE)
        self._tasks = [
            asyncio.create_task(self._tick_loop()),
            asyncio.create_task(self._bus_loop()),
            asyncio.create_task(self._reconcile_loop()),
        ]
        self.bootstrap()

    def stop(self) -> None:
        self._stopping = True
        for t in self._tasks:
            t.cancel()
        if self._queue is not None:
            try:
                self.state.bus.unsubscribe(self._queue)
            except Exception:
                pass

    def bootstrap(self) -> int:
        """Sweep every user store once at boot. Returns users touched."""
        root = Path(self.state.user_ctx.data_dir) / "users"
        if not root.is_dir():
            return 0
        touched = 0
        now = time.time()
        for d in sorted(root.iterdir()):
            if not d.is_dir():
                continue
            uid = d.name
            try:
                store = self.state.user_ctx.store_for(uid)
                # agent.tasks rows are user-scoped too — sweep them for
                # every user, not just ones that own routines
                from .tasks import sweep_orphans
                sweep_orphans(store)
                rows = R.list_routines(store)
            except Exception:
                continue
            if not rows:
                continue
            touched += 1
            R.mark_orphans_interrupted(store)
            R.expire_approvals(store, now)
            for routine in rows:
                if routine["trigger_kind"] != "schedule":
                    continue
                if not routine["enabled"]:
                    continue
                if routine.get("next_run_at") is None:
                    R.recompute_next_run(store, routine, now)
                elif routine["next_run_at"] <= now:
                    # app was closed at fire time — one catch-up, never
                    # back-fill every missed interval
                    try:
                        self.fire(uid, routine, "boot_catchup",
                                  f"sched:{int(routine['next_run_at'])}",
                                  {"caught_up": True})
                    except Exception:
                        log.exception("catch-up fire failed for %s",
                                      routine.get("id"))
                    finally:
                        R.recompute_next_run(store, routine, now)
        return touched

    # -- context ------------------------------------------------------------

    def ensure_ctx(self, uid: str, session_id: str = "") -> Any:
        """A ToolContext for a user who may never have chatted — cron
        only sees users with cached contexts, routines must not.
        session_id='' is a placeholder; spawn replaces it."""
        from ..routes.agent.service import turn_context
        user = self._user(uid)
        return turn_context(self.state, uid,
                            (user or {}).get("home_dir"),
                            session_id,
                            (user or {}).get("os_username"))

    def _user(self, uid: str) -> dict[str, Any] | None:
        try:
            return self.state.users.get(uid)
        except Exception:
            return None

    # -- loops --------------------------------------------------------------

    async def _tick_loop(self) -> None:
        while not self._stopping:
            try:
                await asyncio.to_thread(self._tick)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("routine tick failed")
            try:
                self._drain_requeue()
            except Exception:
                log.exception("mention requeue drain failed")
            await asyncio.sleep(self.tick_s)

    def _tick(self) -> None:
        root = Path(self.state.user_ctx.data_dir) / "users"
        if not root.is_dir():
            return
        now = time.time()
        for d in sorted(root.iterdir()):
            if not d.is_dir():
                continue
            uid = d.name
            try:
                store = self.state.user_ctx.store_for(uid)
                for routine in R.due_schedules(store, now):
                    key = f"sched:{int(routine['next_run_at'])}"
                    # one broken routine must not starve the user's
                    # others, and its schedule must still advance — or
                    # it retries (and fails) every second forever
                    try:
                        self.fire(uid, routine, "schedule", key,
                                  {"scheduled_for": routine["next_run_at"]})
                    except Exception:
                        log.exception("routine %s fire failed",
                                      routine.get("id"))
                    finally:
                        R.recompute_next_run(store, routine, now)
            except Exception:
                log.exception("routine tick failed for user %s", uid)

    async def _bus_loop(self) -> None:
        assert self._queue is not None
        while not self._stopping:
            try:
                ev = await self._queue.get()
            except asyncio.CancelledError:
                raise
            except Exception:
                continue
            try:
                await asyncio.to_thread(self._on_event, ev)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("routine bus consumer failed on %s",
                              ev.get("type"))

    async def _reconcile_loop(self) -> None:
        while not self._stopping:
            await asyncio.sleep(self.reconcile_s)
            try:
                await asyncio.to_thread(self._reconcile)
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("routine reconcile failed")

    # -- events -------------------------------------------------------------

    def _on_event(self, ev: dict[str, Any]) -> None:
        t = ev.get("type")
        if t == "files.changed":
            self._on_files_changed(ev)
        elif t == "run.finished":
            self._on_run_finished(ev)
        elif t == "chat.mention":
            self._on_mention(ev)
        elif t == "files.workspace_missing":
            self._on_workspace_missing(ev)

    def _on_files_changed(self, ev: dict[str, Any]) -> None:
        uid = ev.get("owner")
        if not uid:
            return
        store = self.state.user_ctx.store_for(uid)
        data = ev.get("data") or {}
        folder_id = data.get("folder")
        root = self._folder_root(uid, folder_id)
        if root is None:
            return
        changes = data.get("changes") or []
        now = time.time()
        for routine in R.routines_for_trigger(store, "watch") + \
                [r for r in R.routines_with_hook(store, "file_created")
                 if r["trigger_kind"] != "watch"]:
            detail = routine["trigger_detail"]
            watch_root = detail.get("path") if \
                routine["trigger_kind"] == "watch" else None
            hooks = [h for h in routine["hooks"]
                     if h.get("kind") == "file_created"]
            for ch in changes:
                if not isinstance(ch, dict):
                    continue
                rel = ch.get("path")
                if not rel:
                    continue
                # wire shape: {type: added|updated|deleted, path: <root-
                # relative>} — resolve against the folder's root, then
                # realpath so a symlinked entry can't lie about location
                ap = os.path.realpath(os.path.join(root, rel))
                kind = str(ch.get("type") or "")
                if kind == "deleted":
                    continue
                try:
                    st = os.stat(ap)
                except OSError:
                    continue
                cand = {"path": ap, "size": st.st_size,
                        "mtime": st.st_mtime}
                # watch trigger: file under the watched root
                if watch_root and \
                        R.in_write_zone(ap, [watch_root]):
                    ok, why = R.eval_condition(
                        detail.get("condition"), cand)
                    key = (f"watch:{ap}:{int(st.st_mtime)}:{st.st_size}")
                    if not ok:
                        self._record_skip(store, routine, key, cand, why)
                    else:
                        settle = float(detail.get("settle_s") or 0)
                        if settle > 0 and st.st_mtime + settle > now:
                            R.seen_put(store, ap, st.st_mtime, st.st_size,
                                       pending_until=st.st_mtime + settle,
                                       rid=routine["id"])
                        else:
                            self.fire(uid, routine, "watch", key, cand)
                            R.seen_put(store, ap, st.st_mtime, st.st_size,
                                       rid=routine["id"])
                # file_created hooks — new files only
                if kind != "added":
                    continue
                for h in hooks:
                    hroot = h.get("path")
                    if hroot and not R.in_write_zone(ap, [hroot]):
                        continue
                    ok, why = R.eval_condition(h.get("condition"), cand)
                    key = (f"hook:file_created:{ap}:{int(st.st_mtime)}:"
                           f"{st.st_size}")
                    if not ok:
                        self._record_skip(store, routine, key, cand, why)
                        continue
                    self.fire(uid, routine, "file_created", key, cand)

    def _on_run_finished(self, ev: dict[str, Any]) -> None:
        uid = ev.get("owner")
        if not uid:
            return
        store = self.state.user_ctx.store_for(uid)
        data = ev.get("data") or {}
        origin = data.get("origin") or {}
        for routine in R.routines_with_hook(store, "run_finished"):
            # self-exclusion — a routine must never react to runs it
            # itself launched (or it loops on its own output)
            if origin.get("kind") == "routine" and \
                    origin.get("routine_id") == routine["id"]:
                continue
            cand = {"status": data.get("status"),
                    "plan_id": data.get("plan_id"),
                    "name": data.get("name"),
                    "run_id": data.get("run_id")}
            for h in routine["hooks"]:
                if h.get("kind") != "run_finished":
                    continue
                ok, why = R.eval_condition(h.get("condition"), cand)
                key = f"hook:run_finished:{data.get('run_id')}"
                if not ok:
                    self._record_skip(store, routine, key, cand, why)
                    continue
                depth = int(origin.get("depth") or 0) + 1 \
                    if origin.get("kind") == "routine" else 1
                if depth > MAX_HOOK_DEPTH:
                    self._record_skip(store, routine, key, cand,
                                      "hook depth cap")
                    continue
                self.fire(uid, routine, "run_finished", key, cand,
                          depth=depth)

    def _on_mention(self, ev: dict[str, Any]) -> None:
        uid = ev.get("owner")
        if not uid:
            return
        store = self.state.user_ctx.store_for(uid)
        data = ev.get("data") or {}
        rid = data.get("routine_id")
        msg_id = data.get("message_id")
        if not rid or not msg_id:
            return
        routine = R.get_routine(store, rid)
        if routine is None or not routine["enabled"]:
            return
        key = f"mention:{msg_id}"
        run, reason = R.claim_fire(
            store, routine, "chat_mention", key,
            {"message_id": msg_id, "session_id": data.get("session_id"),
             "text": data.get("text", "")[:500]})
        if run is not None:
            self._spawn(uid, routine, run)
        elif reason == "overlap":
            # a user's @-mention must not vanish — bounded backoff
            # requeue (AIRI's scheduledNotifies pattern)
            self._requeue_add({
                "at": time.time() + R.MENTION_REQUEUE_S,
                "uid": uid, "routine_id": rid,
                "fire_key": key, "attempts": 0,
                "payload": {"message_id": msg_id,
                            "session_id": data.get("session_id"),
                            "text": data.get("text", "")[:500]}})

    def _requeue_add(self, item: dict[str, Any]) -> None:
        with self._rq_lock:
            self._requeue.append(item)

    def _drain_requeue(self) -> None:
        now = time.time()
        with self._rq_lock:                  # take the batch atomically
            batch, self._requeue = list(self._requeue), deque()
        keep: list[dict[str, Any]] = []
        for item in batch:
            if item["at"] > now:
                keep.append(item)
                continue
            store = self.state.user_ctx.store_for(item["uid"])
            routine = R.get_routine(store, item["routine_id"])
            if routine is None or not routine["enabled"]:
                continue
            run, reason = R.claim_fire(
                store, routine, "mention_requeue",
                item["fire_key"], item["payload"])
            if run is not None:
                self._spawn(item["uid"], routine, run)
            elif reason == "overlap":
                item["attempts"] += 1
                if item["attempts"] < R.MENTION_REQUEUE_MAX:
                    item["at"] = now + R.MENTION_REQUEUE_S * (
                        item["attempts"] + 1)
                    keep.append(item)
        with self._rq_lock:                  # put survivors back FIRST so
            self._requeue.extendleft(reversed(keep))   # order is kept

    def _on_workspace_missing(self, ev: dict[str, Any]) -> None:
        uid = ev.get("owner")
        if not uid:
            return
        store = self.state.user_ctx.store_for(uid)
        R.notify(store, self.state.bus, uid,
                 "Watched folder missing",
                 "A routine watch folder was removed or renamed.",
                 status="failed", data=ev.get("data") or {})

    # -- reconcile ------------------------------------------------------------

    def _reconcile(self) -> None:
        """Walk every watched root + file_created hook prefix, diff
        against agent_routine_seen, and fire what the bus missed.
        This is the durability floor for file triggers."""
        root = Path(self.state.user_ctx.data_dir) / "users"
        if not root.is_dir():
            return
        now = time.time()
        for d in sorted(root.iterdir()):
            if not d.is_dir():
                continue
            uid = d.name
            try:
                self._reconcile_user(uid, now)
            except Exception:
                log.exception("routine reconcile failed for %s", uid)

    def _reconcile_user(self, uid: str, now: float) -> None:
        store = self.state.user_ctx.store_for(uid)
        # periodic, not just at boot — a long-lived app would otherwise
        # keep week-old approvals (and their blocked runs) forever
        R.expire_approvals(store, now)
        watches = [(r, r["trigger_detail"]) for r in
                   R.routines_for_trigger(store, "watch")]
        for r in R.routines_with_hook(store, "file_created"):
            for h in r["hooks"]:
                if h.get("kind") == "file_created" and h.get("path"):
                    watches.append((r, {"path": h["path"],
                                        "condition": h.get("condition"),
                                        "_hook": True}))
        for routine, spec in watches:
            wroot = spec.get("path")
            if not wroot or not os.path.isdir(wroot):
                continue
            for dirpath, _dirs, files in os.walk(wroot):
                for name in files:
                    p = os.path.join(dirpath, name)
                    ap = os.path.realpath(p)
                    try:
                        st = os.stat(ap)
                    except OSError:
                        continue
                    seen = R.seen_get(store, ap, routine["id"])
                    cand = {"path": ap, "size": st.st_size,
                            "mtime": st.st_mtime}
                    if seen is None:
                        # baseline: register so a restart doesn't
                        # refire the whole tree; a file whose mtime
                        # post-dates routine creation is a real miss —
                        # the app was down when it landed
                        R.seen_put(store, ap, st.st_mtime, st.st_size,
                                   rid=routine["id"])
                        if spec.get("_hook"):
                            continue
                        if st.st_mtime <= _routine_ts(routine):
                            continue
                        ok, _why = R.eval_condition(
                            spec.get("condition"), cand)
                        if ok:
                            self.fire(uid, routine, "reconcile",
                                      f"reconcile:{ap}:{int(st.st_mtime)}"
                                      f":{st.st_size}", cand)
                        continue
                    pend = seen.get("pending_until")
                    if pend and pend <= now:
                        # settle_s elapsed — the write has stopped
                        R.seen_put(store, ap, st.st_mtime, st.st_size,
                                   rid=routine["id"])
                        ok, _ = R.eval_condition(
                            spec.get("condition"), cand)
                        if ok:
                            self.fire(uid, routine, "reconcile",
                                      f"watch:{ap}:{int(st.st_mtime)}:"
                                      f"{st.st_size}", cand)
                        continue
                    if (st.st_mtime, st.st_size) != \
                            (seen["mtime"], seen["size"]):
                        R.seen_put(store, ap, st.st_mtime, st.st_size,
                                   rid=routine["id"])
                        ok, _ = R.eval_condition(
                            spec.get("condition"), cand)
                        if ok:
                            self.fire(uid, routine, "reconcile",
                                      f"watch:{ap}:{int(st.st_mtime)}:"
                                      f"{st.st_size}", cand)

    # -- fire / spawn -----------------------------------------------------------

    def _record_skip(self, store: Any, routine: dict[str, Any],
                     fire_key: str, payload: dict[str, Any],
                     reason: str | None) -> None:
        run = R._insert_run(store, routine["id"], "skipped", fire_key,
                            payload, 0, "skipped")
        if run:
            R._settle(store, run["id"], "skipped", error=reason or "condition")

    def fire_ex(self, uid: str, routine: dict[str, Any], fired_by: str,
                fire_key: str, payload: dict[str, Any] | None = None,
                depth: int = 0
                ) -> tuple[dict[str, Any] | None, str | None]:
        """Claim + spawn. (run, None) when a turn spawned, else
        (None, reason) — reason is None for a silent dedupe."""
        store = self.state.user_ctx.store_for(uid)
        run, reason = R.claim_fire(store, routine, fired_by, fire_key,
                                   payload, depth)
        if run is None:
            if reason and reason not in ("cooldown", "paused"):
                R.notify(store, self.state.bus, uid,
                         f"{routine['name']} skipped",
                         reason, status="info",
                         nid=f"rskip:{routine['id']}")
            return None, reason
        self._spawn(uid, routine, run)
        return run, None

    def fire(self, uid: str, routine: dict[str, Any], fired_by: str,
             fire_key: str, payload: dict[str, Any] | None = None,
             depth: int = 0) -> dict[str, Any] | None:
        """Claim + spawn. Returns the run row when a turn spawned."""
        return self.fire_ex(uid, routine, fired_by, fire_key,
                            payload, depth)[0]

    def _spawn(self, uid: str, routine: dict[str, Any],
               run: dict[str, Any]) -> None:
        """Where the run's turn lands: a mention answers in the asking
        session, fresh_chat mints a new chat per run, and the default
        is one persistent, visible chat session per routine every run
        appends to, so 'share it in chat' literally lands in a tab the
        user can open and scroll. The routine ctx marker turns every
        gate 'ask' into an approval row — no human card, no hang."""
        store = self.state.user_ctx.store_for(uid)
        # a mention fire answers where it was asked — the session in
        # the payload is the user's chat, not the routine's own tab
        target = str((run.get("trigger_payload") or {})
                     .get("session_id") or "")
        # "" = follow the user's defaults — Settings → Agents'
        # dedicated routine model first, then the chat model, never
        # the env daemon default (GLM users' runs would die on ollama)
        model = (routine.get("model")
                 or R.routine_default_model(store)
                 or store.get_setting("agent.model", scope="user")
                 or None)
        if target and store.get_agent_session(target):
            sid = target
        elif routine.get("fresh_chat"):
            # every run gets its own chat — independent jobs (a
            # notebook section analysis, a watch hit) read badly as
            # one endless thread
            sid = store.create_agent_session(
                title=f"{routine['name']} · {run['fired_by']} "
                      f"{time.strftime('%H:%M')}",
                model=model,
                # the tab resolves the agent's avatar/identity off this
                # link — a fresh session id never equals chat_session_id
                routine_id=routine["id"])["id"]
        else:
            sid = R.ensure_chat_session(store, routine)
            # only the routine's own tab gets its model set — a mention
            # reply must not retune the user's session
            if model:
                store.patch_agent_session(sid, model=model)
        if not R.run_started(store, run["id"], sid):
            # the claim landed but the row was settled (cancelled/
            # skipped) before this spawn — launching a turn anyway
            # would run work the ledger already called dead
            return
        # an un-archived session joins the tab strip on this event —
        # without it the routine's chat only appears after a reload
        fresh = store.get_agent_session(sid)
        if fresh:
            self.state.bus.publish("agent.session", fresh, owner=uid)
        task_text = self._task_text(routine, run)
        store.append_agent_message(
            sid, "user", task_text,
            meta={"routine_id": routine["id"], "run_id": run["id"],
                  "fired_by": run["fired_by"], "system_nudge": True})
        ctx = self.ensure_ctx(uid, sid)
        ctx.runner = self.state.agent_runner
        ctx.routine = {
            "routine_id": routine["id"],
            "run_id": run["id"],
            "mode": routine.get("mode") or "auto",
            "write_zone": routine.get("write_zone") or [],
            "depth": run.get("depth") or 0,
            "model": model,   # honored over a foreign session's model
            "budget": {"max_steps": R.routine_max_steps(store),
                       "max_tokens": R.routine_token_budget(store)},
        }
        ctx.subagent_depth = 1  # routine turns sit below interactive depth
        R.notify(store, self.state.bus, uid, routine["name"],
                 f"run started — {run['fired_by']}", status="running",
                 nid=f"rrun:{run['id']}",
                 data={"routine_id": routine["id"], "run_id": run["id"],
                       "session_id": sid, "fired_by": run["fired_by"],
                       "avatar_seed": routine.get("avatar_seed")})
        # hop to the bound app loop when we can — _spawn runs on a
        # worker thread, and runner.enqueue_threadsafe only falls back
        # to a loop the runner itself already bound (None until the
        # first interactive turn, so fresh servers would fail every
        # routine fire without this)
        if self._loop is not None and self._loop.is_running():
            self._loop.call_soon_threadsafe(
                self.state.agent_runner.enqueue, ctx)
            ok = True
        else:
            ok = self.state.agent_runner.enqueue_threadsafe(ctx)
        if not ok:
            R.settle_run(store, run, "failed",
                         error="no agent loop to run the turn on")
            R.notify(store, self.state.bus, uid, routine["name"],
                     "failed — agent loop unavailable", status="failed",
                     nid=f"rrun:{run['id']}")
            return
        R.prune_runs(store, routine["id"])
        # settle the run row when the turn's task finishes — the loop
        # owns the turn; the run row is our ledger. _spawn runs on a
        # worker thread, so the monitor hops to the app loop
        if self._loop is not None and self._loop.is_running():
            asyncio.run_coroutine_threadsafe(
                self._settle(uid, run, routine, sid), self._loop)

    async def _settle(self, uid: str, run: dict[str, Any],
                      routine: dict[str, Any], sid: str) -> None:
        # the enqueue hop lands _tasks[sid] a tick later — wait for it
        task = None
        for _ in range(200):  # ~10s worst case for the hop
            task = self.state.agent_runner._tasks.get(sid)
            if task is not None:
                break
            await asyncio.sleep(0.05)
        if task is None:
            return
        status, error, result = "completed", None, None
        try:
            await task
        except asyncio.CancelledError:
            status, error = "cancelled", "turn cancelled"
        except Exception as e:  # turn raised — honest failure
            status, error = "failed", f"{type(e).__name__}: {e}"
        try:
            # store IO stays off the loop thread
            await asyncio.to_thread(
                self._finish_run, uid, run, routine, sid, status, error)
        except Exception:
            log.exception("routine settle failed for %s", run["id"])

    def _finish_run(self, uid: str, run: dict[str, Any],
                    routine: dict[str, Any], sid: str, status: str,
                    error: str | None) -> None:
        store = self.state.user_ctx.store_for(uid)
        result = None
        if status == "completed":
            # a turn that "returns normally" can still have failed: a
            # provider error is written as the final assistant reply
            # (meta.error), and a gated call leaves an approval open
            status, result, error = self._outcome(store, sid, run["id"])
        R.settle_run(store, run, status, result=result, error=error)
        limit = R.routine_fail_streak(store)
        if status == "failed" and limit and \
                R.fail_streak(store, routine["id"]) >= limit:
            R.patch_routine(store, routine["id"], {"enabled": False})
            R.notify(store, self.state.bus, uid,
                     f"{routine['name']} auto-disabled",
                     f"{limit} consecutive failures",
                     status="failed",
                     data={"routine_id": routine["id"],
                           "avatar_seed": routine.get("avatar_seed")})
        note = {"completed": "done", "awaiting_approval": "info"}.get(
            status, "failed")
        body = {"awaiting_approval": "needs your approval",
                "failed": f"run failed — {error}"}.get(
                    status, f"run {status}")
        R.notify(store, self.state.bus, uid, routine["name"],
                 body + (f" — {error}" if error and status not in
                         ("failed",) else ""),
                 status=note, nid=f"rrun:{run['id']}",
                 data={"routine_id": routine["id"], "run_id": run["id"],
                       "fired_by": run["fired_by"],
                       "avatar_seed": routine.get("avatar_seed")})

    @staticmethod
    def _outcome(store: Any, sid: str, run_id: str
                 ) -> tuple[str, str | None, str | None]:
        """(status, result, error) for a turn that ended without raising."""
        msgs = store.list_agent_messages(sid)
        last = next((m for m in reversed(msgs)
                     if m["role"] == "assistant"), None) or {}
        text = (last.get("content") or "").strip()[:4000] or None
        meta = last.get("meta") or {}
        if meta.get("error"):
            return "failed", text, str(meta["error"])[:500]
        if any(a["run_id"] == run_id for a in R.pending_approvals(store)):
            return "awaiting_approval", text, None
        if text is None and not last.get("tool_calls"):
            # the nudge-exhausted empty reply persists as "" — that IS
            # a failure (nothing reached the notebook/feed); calling
            # it completed hid the run and reset the fail streak. A
            # tool-call segment with empty content is legit mid-turn
            # shape, not failure.
            return "failed", None, "empty reply"
        return "completed", text, None

    def _task_text(self, routine: dict[str, Any],
                   run: dict[str, Any]) -> str:
        from .prompts import utility
        payload = run.get("trigger_payload") or {}
        parts = [utility("routine"), "\n\n<task>\n",
                 routine["instructions"], "\n</task>"]
        if routine.get("personality"):
            parts.append(
                "\n\n<personality>\n" + routine["personality"]
                + "\n</personality>")
        if payload:
            parts.append(
                "\n\n<trigger>\n" + json.dumps(payload, indent=1)
                + "\n</trigger>")
        return "".join(parts)

    def _folder_root(self, uid: str, folder_id: Any) -> str | None:
        try:
            mgr = self.state.user_ctx.workspaces_for(uid)
            for f in mgr.list():
                if f.id == folder_id and not f.missing:
                    return str(f.path)
        except Exception:
            return None
        return None

    # -- approval resolve (called by the REST layer) -----------------------------

    def resolve_approval(self, uid: str, raid: str,
                         approve: bool) -> dict[str, Any] | None:
        store = self.state.user_ctx.store_for(uid)
        row = R.resolve_approval(store, raid, approve)
        if row is None:
            return None
        routine = R.get_routine(store, row["routine_id"])
        run = R.get_run(store, row["run_id"])
        if routine is None or run is None:
            return row
        if not approve:
            R._settle(store, run["id"], "cancelled",
                      error="approval rejected")
            R.expire_run_approvals(store, run["id"])
            return row
        # approved → re-fire the same trigger payload; the single-use
        # grant inside the approval row clears the gated call
        new_run = R._insert_run(
            store, routine["id"], "approval_refire",
            f"refire:{row['run_id']}", run["trigger_payload"],
            run.get("depth") or 0, "queued")
        if new_run:
            R._settle(store, run["id"], "cancelled",
                      error="superseded by approved re-fire")
            R.expire_run_approvals(store, run["id"])
            self._spawn(uid, routine, new_run)
        return row
