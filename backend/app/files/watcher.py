# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""WatcherService — native recursive file watching, VS Code style.

VS Code uses @parcel/watcher (inotify/FSEvents/ReadDirectoryChanges);
we use watchfiles, which wraps the same-class Rust `notify` crate.
Each workspace folder gets one awatch task — inotify per-directory
watches managed by the kernel, no polling.

Threading model (the no-freeze guarantee):
  - ONE daemon thread owns ONE asyncio loop; all awatch tasks live there
  - raw events are already debounced+batched by the Rust side
    (debounce=75ms — VS Code's FILE_CHANGES_HANDLER_DELAY, on top of
    parcel-equivalent ~50ms internal batching)
  - batches pass through the VS Code EventCoalescer port, then publish
    to the EventBus, which hops to the uvicorn loop via
    call_soon_threadsafe — nothing in this file ever runs on the
    request path or the server loop

Delivery contract: {"type": "files.changed", "data": {"folder": id,
"changes": [{type, path}...]}} — batches, matching VS Code's
IFileChange[] emission.
"""

import asyncio
import fnmatch
import logging
import threading
from dataclasses import dataclass
from pathlib import Path

from watchfiles import Change, awatch

from ..core.bus import EventBus
from .coalesce import coalesce_changes
from .types import DEFAULT_WATCH_EXCLUDES, ChangeType, FileChange, WorkspaceFolder

log = logging.getLogger(__name__)

_CHANGE_MAP = {
    Change.added: ChangeType.ADDED,
    Change.modified: ChangeType.UPDATED,
    Change.deleted: ChangeType.DELETED,
}

RESTART_DELAY_S = 0.8   # VS Code restarts a failed watcher after 800ms
MAX_RESTARTS = 5


@dataclass
class _FolderWatch:
    folder_id: str
    root: Path
    stop_event: asyncio.Event
    task: asyncio.Task
    restarts: int = 0
    owner: str | None = None  # app user who registered the root — scopes events


class WatcherService:
    """Owns every folder watch. All public methods are thread-safe —
    they hop onto the watcher loop via call_soon_threadsafe."""

    def __init__(
        self,
        bus: EventBus,
        excludes: tuple[str, ...] = DEFAULT_WATCH_EXCLUDES,
        debounce_ms: int = 75,
    ) -> None:
        self._bus = bus
        self._excludes = excludes
        self._debounce_ms = debounce_ms
        self._lock = threading.Lock()
        self._watchers: dict[str, _FolderWatch] = {}
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(
            target=self._loop.run_forever, name="sorcery-watcher", daemon=True
        )
        self._started = False

        def _set_loop() -> None:
            asyncio.set_event_loop(self._loop)

        self._loop.call_soon(_set_loop)

    # -- lifecycle -----------------------------------------------------------

    def start(self) -> None:
        if not self._started:
            self._thread.start()
            self._started = True

    def stop(self) -> None:
        if not self._started:
            return
        with self._lock:
            watchers = list(self._watchers.values())
        for w in watchers:
            w.stop_event.set()

        async def _drain() -> None:
            if watchers:
                await asyncio.gather(*(w.task for w in watchers), return_exceptions=True)

        fut = asyncio.run_coroutine_threadsafe(_drain(), self._loop)
        try:
            fut.result(timeout=5)
        except Exception:
            log.warning("watcher drain failed on shutdown", exc_info=True)
        self._loop.call_soon_threadsafe(self._loop.stop)
        self._thread.join(timeout=5)
        self._started = False

    def watch(self, folder: WorkspaceFolder, owner: str | None = None) -> None:
        """Register a recursive watch for a workspace folder. `owner`
        scopes emitted events to that user's /ws connections — fs paths
        must not leak across users."""
        self._loop.call_soon_threadsafe(self._start_watch, folder, owner)

    def unwatch(self, folder_id: str) -> None:
        def _stop() -> None:
            if w := self._watchers.pop(folder_id, None):
                w.stop_event.set()

        self._loop.call_soon_threadsafe(_stop)

    def watching(self) -> list[str]:
        with self._lock:
            return list(self._watchers)

    # -- watcher-loop internals ----------------------------------------------

    def _start_watch(self, folder: WorkspaceFolder, owner: str | None = None) -> None:
        if folder.id in self._watchers:
            self._watchers.pop(folder.id).stop_event.set()
        if not folder.path.exists():
            folder.missing = True
            return
        stop_event = asyncio.Event()
        watch = _FolderWatch(
            folder_id=folder.id,
            root=folder.path,
            stop_event=stop_event,
            task=asyncio.get_running_loop().create_task(
                self._watch_loop(folder, stop_event, owner)
            ),
            owner=owner,
        )
        with self._lock:
            self._watchers[folder.id] = watch
        self._bus.publish(
            "files.watch_started", {"folder": folder.id, "path": str(folder.path)},
            owner=owner,
        )

    async def _watch_loop(
        self, folder: WorkspaceFolder, stop_event: asyncio.Event, owner: str | None = None
    ) -> None:
        root = folder.path
        try:
            async for raw_changes in awatch(
                root,
                debounce=self._debounce_ms,
                step=25,
                recursive=True,
                ignore_permission_denied=True,
                watch_filter=self._make_filter(root),
                stop_event=stop_event,
            ):
                changes = self._translate(raw_changes, root)
                if not changes:
                    continue
                self._bus.publish(
                    "files.changed",
                    {
                        "folder": folder.id,
                        "changes": [c.as_dict(root) for c in changes],
                    },
                    owner=owner,
                )
                if not root.exists():
                    self._on_root_deleted(folder)
                    return
        except asyncio.CancelledError:
            pass
        except Exception:
            log.exception("watcher failed for %s", root)
            self._schedule_restart(folder)

    def _schedule_restart(self, folder: WorkspaceFolder) -> None:
        watch = self._watchers.get(folder.id)
        if watch is None or watch.restarts >= MAX_RESTARTS:
            self._bus.publish(
                "files.watcher_failed", {"folder": folder.id, "path": str(folder.path)},
                owner=watch.owner,
            )
            return

        async def _restart() -> None:
            await asyncio.sleep(RESTART_DELAY_S)
            if folder.path.exists() and folder.id in self._watchers:
                watch.restarts += 1
                watch.task = asyncio.get_running_loop().create_task(
                    self._watch_loop(folder, watch.stop_event, watch.owner)
                )

        asyncio.get_running_loop().create_task(_restart())

    def _on_root_deleted(self, folder: WorkspaceFolder) -> None:
        folder.missing = True
        watch = self._watchers.pop(folder.id, None)
        self._bus.publish(
            "files.workspace_missing",
            {"folder": folder.id, "path": str(folder.path)},
            owner=watch.owner if watch else None,
        )

    # -- filtering & translation ----------------------------------------------

    def _make_filter(self, root: Path):
        excludes = self._excludes

        def watch_filter(change: Change, path: str) -> bool:
            rel = path[len(str(root)) + 1 :] if path.startswith(str(root)) else path
            # "**/x/**" patterns need a leading slash to match root-level
            # paths (fnmatch `*` crosses `/`, so `**/` wants `x` preceded
            # by a separator).
            rel_rooted = "/" + rel
            return not any(
                fnmatch.fnmatch(rel, pat) or fnmatch.fnmatch(rel_rooted, pat)
                for pat in excludes
            )

        return watch_filter

    def _translate(
        self, raw: set[tuple[Change, str]], root: Path
    ) -> list[FileChange]:
        # Defensive filter: watch_filter already ran Rust-side, but a
        # deleted parent's children can arrive unfiltered — the
        # coalescer's parent-collapse handles those.
        return coalesce_changes(
            [
                FileChange(_CHANGE_MAP[change], Path(path))
                for change, path in raw
                if change in _CHANGE_MAP
            ]
        )
