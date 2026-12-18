# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Shared fixtures — tmp data dir (env set BEFORE app import), a
recording bus that stands in for EventBus in unit tests, and helpers
to await watcher events without sleeps-in-the-dark."""

import os
import sys
import tempfile
import threading
import time
from pathlib import Path

import pytest

_TMP_DATA = tempfile.mkdtemp(prefix="sorcery-test-data-")
os.environ["SORCERY_DATA_DIR"] = _TMP_DATA
# Hermetic config — the real ~/.sorcery/config.json can enable
# os_provision.auto, which (running as root) would useradd REAL OS
# accounts during tests. Pin an isolated config so host state is never
# touched.
os.environ["SORCERY_CONFIG"] = str(Path(_TMP_DATA) / "config.json")
Path(os.environ["SORCERY_CONFIG"]).write_text(
    '{"data_dir": "%s", "os_provision": {"auto": false, "direct": false},'
    ' "orchestrator": {"allow_unbound": true}}'
    % _TMP_DATA
)
# RETRY_MAX=6 with backoff is for real providers (429/503) — tests hit
# dead local daemons that never recover; one shot keeps unreachable-
# model assertions inside their deadlines.
os.environ.setdefault("SORCERY_AGENT_RETRY_MAX", "1")
# Host-header validation (core/hostcheck.py) is on for every request —
# the TestClient's default base URL host is "testserver", so allowlist
# it for the suite. Host-validation-specific tests override per request.
_existing_hosts = os.environ.get("SORCERY_HOST_ALLOWLIST", "")
os.environ["SORCERY_HOST_ALLOWLIST"] = (
    f"{_existing_hosts},testserver" if _existing_hosts else "testserver"
)
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.core.store import Store  # noqa: E402
from app.files.watcher import WatcherService  # noqa: E402
from app.files.workspaces import WorkspaceManager  # noqa: E402
from app.files.service import FileService  # noqa: E402


class CollectBus:
    """Synchronous stand-in for EventBus — captures (timestamp, type,
    data) so tests can await conditions instead of sleeping."""

    def __init__(self) -> None:
        self.events: list[tuple[float, str, dict]] = []
        # owners[i] is the owner tag of events[i] — kept parallel so
        # tests unpacking the 3-tuple are unaffected
        self.owners: list[str | None] = []
        self._cv = threading.Condition()

    def publish(self, type_: str, data: dict, owner: str | None = None) -> None:
        with self._cv:
            self.events.append((time.monotonic(), type_, data))
            self.owners.append(owner)
            self._cv.notify_all()

    def wait_for(self, type_: str, predicate=None, timeout: float = 5.0):
        """Block until a matching event arrives; returns (ts, data)."""
        deadline = time.monotonic() + timeout
        with self._cv:
            while True:
                for ts, t, d in self.events:
                    if t == type_ and (predicate is None or predicate(d)):
                        return ts, d
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(
                        f"no {type_!r} event in {timeout}s; saw "
                        f"{[t for _, t, _ in self.events][-10:]}"
                    )
                self._cv.wait(remaining)

    def collect(self, type_: str, count: int, timeout: float = 15.0) -> list[dict]:
        """Block until `count` events of a type have arrived."""
        deadline = time.monotonic() + timeout
        with self._cv:
            while True:
                got = [d for _, t, d in self.events if t == type_]
                if len(got) >= count:
                    return got
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(
                        f"wanted {count} {type_!r} events, got {len(got)}"
                    )
                self._cv.wait(remaining)


@pytest.fixture()
def store(tmp_path: Path) -> Store:
    return Store(tmp_path / "data")


@pytest.fixture()
def workspaces(store: Store) -> WorkspaceManager:
    return WorkspaceManager(store)


@pytest.fixture()
def files(workspaces: WorkspaceManager) -> FileService:
    return FileService(workspaces)


@pytest.fixture()
def bus() -> CollectBus:
    return CollectBus()


@pytest.fixture()
def watcher(bus: CollectBus):
    svc = WatcherService(bus, debounce_ms=40)  # faster for tests
    svc.start()
    yield svc
    svc.stop()


@pytest.fixture()
def workspace(workspaces: WorkspaceManager, watcher: WatcherService, tmp_path: Path):
    """A registered + watched workspace folder."""
    root = tmp_path / "ws"
    root.mkdir()
    folder = workspaces.add(root)
    watcher.watch(folder)
    return folder


def changes_of(bus: CollectBus, folder_id: str) -> dict[str, str]:
    """Flatten all files.changed batches for a folder into {path: type},
    last write wins — mirrors what a client reducers would see."""
    out: dict[str, str] = {}
    for _, t, d in bus.events:
        if t != "files.changed" or d["folder"] != folder_id:
            continue
        for c in d["changes"]:
            out[c["path"]] = c["type"]
    return out
