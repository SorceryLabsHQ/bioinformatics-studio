# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Bulk + stress — the no-freeze proof.

Watch bursts and concurrent API traffic: the watcher thread and the
API threadpool must stay decoupled, so a 300-file burst cannot stall
list/read calls.
"""

import threading
import time
from pathlib import Path

from app.files.service import FileService
from conftest import CollectBus, changes_of


def _prime(bus: CollectBus, folder) -> None:
    """Arm the watch before the burst — inotify registers a few ms after
    watch() returns; writes before that are invisible by definition."""
    for attempt in range(5):
        (folder.path / "prime.probe").write_text(f"p{attempt}")
        try:
            bus.wait_for(
                "files.changed",
                lambda d: d["folder"] == folder.id
                and any(c["path"] == "prime.probe" for c in d["changes"]),
                timeout=3,
            )
            return
        except TimeoutError:
            continue
    raise TimeoutError("watcher never armed")


def test_bulk_create_all_events_arrive(bus: CollectBus, watcher, workspace):
    """300-file burst — every add must eventually reach the bus."""
    n = 300
    _prime(bus, workspace)
    (workspace.path / "bulk").mkdir()
    for i in range(n):
        (workspace.path / "bulk" / f"f{i:03}.txt").write_text(f"{i}")

    deadline = time.monotonic() + 20
    seen_paths: set[str] = set()
    while time.monotonic() < deadline:
        for _, t, d in bus.events:
            if t != "files.changed" or d["folder"] != workspace.id:
                continue
            for c in d["changes"]:
                if c["path"].startswith("bulk/"):
                    seen_paths.add(c["path"])
        if len(seen_paths) >= n:
            break
        time.sleep(0.1)
    assert len(seen_paths) == n, f"only {len(seen_paths)}/{n} events delivered"


def test_burst_does_not_freeze_api(
    bus: CollectBus, watcher, workspace, files: FileService
):
    """While a 500-file burst is in flight, service calls must stay
    fast — the freeze check."""
    burst_dir = workspace.path / "burst"
    burst_dir.mkdir()

    stop = threading.Event()
    latencies: list[float] = []
    errors: list[Exception] = []

    def hammer() -> None:
        while not stop.is_set():
            t0 = time.monotonic()
            try:
                files.list(files.resolve(workspace.id, ""))
                files.stat(files.resolve(workspace.id, "burst"))
                latencies.append(time.monotonic() - t0)
            except Exception as e:
                errors.append(e)

    threads = [threading.Thread(target=hammer, daemon=True) for _ in range(4)]
    for t in threads:
        t.start()

    for i in range(500):
        (burst_dir / f"s{i:03}.txt").write_text("x")

    # keep hammering while events flush through
    time.sleep(1.0)
    stop.set()
    for t in threads:
        t.join(timeout=5)

    assert not errors
    assert latencies, "no API calls completed during burst"
    worst = max(latencies)
    print(
        f"\n  api during burst: {len(latencies)} calls, "
        f"worst={worst*1000:.0f}ms"
    )
    assert worst < 1.0, f"API stalled during burst: {worst:.2f}s"


def test_many_nested_dirs(bus: CollectBus, watcher, workspace, files):
    """Deep tree — 20 levels — watch + tree stay correct."""
    deep = workspace.path / "a"
    for i in range(20):
        deep = deep / f"l{i}"
    deep.mkdir(parents=True)
    (deep / "leaf.txt").write_text("deep")

    bus.wait_for(
        "files.changed",
        lambda d: any("leaf.txt" in c["path"] for c in d["changes"]),
        timeout=10,
    )

    tree = files.tree(files.resolve(workspace.id, ""), depth=8)
    assert tree["type"] == "directory"
