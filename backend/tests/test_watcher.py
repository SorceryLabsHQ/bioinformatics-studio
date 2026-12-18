# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""WatcherService — real inotify events through the real pipeline.

Measures actual external-change latency (the number the user asked
about), verifies VS Code coalescing end-to-end, and multi-folder
watching. debounce is lowered to 40ms for speed; production uses 75ms
(VS Code's FILE_CHANGES_HANDLER_DELAY).
"""

import statistics
import time
from pathlib import Path

import pytest

from conftest import CollectBus, changes_of


def _prime(bus: CollectBus, watcher, folder, tmp_name="prime.probe") -> None:
    """Write a throwaway file and wait for its event — arms the watch
    and clears startup noise. Retries: the inotify watches arm a few ms
    after watch() returns (call_soon_threadsafe hop), so the first
    write can land before them. Each retry uses a fresh name — a retry
    rewrite of the same file emits a legit "updated" that would
    overwrite the earlier "added" in last-wins state rolls."""
    for attempt in range(5):
        tmp_name = f"prime{attempt}.probe"
        (folder.path / tmp_name).write_text(f"prime{attempt}")
        try:
            bus.wait_for(
                "files.changed",
                lambda d: d["folder"] == folder.id
                and any(c["path"] == tmp_name for c in d["changes"]),
                timeout=3,
            )
            return
        except TimeoutError:
            continue
    raise TimeoutError("watcher never armed")


def test_add_modify_delete_detected(bus, watcher, workspace):
    f = workspace.path / "f.txt"
    _prime(bus, watcher, workspace)

    f.write_text("hello")
    _, d = bus.wait_for(
        "files.changed",
        lambda d: any(c["path"] == "f.txt" and c["type"] == "added" for c in d["changes"]),
    )
    time.sleep(0.3)  # let the batch settle

    f.write_text("world")
    bus.wait_for(
        "files.changed",
        lambda d: any(c["path"] == "f.txt" and c["type"] == "updated" for c in d["changes"]),
    )
    time.sleep(0.3)

    f.unlink()
    bus.wait_for(
        "files.changed",
        lambda d: any(c["path"] == "f.txt" and c["type"] == "deleted" for c in d["changes"]),
    )

    final = changes_of(bus, workspace.id)
    # prime probes exist purely to arm the watch — a probe written before
    # the baseline scan lands in it and reports "updated", so just check
    # the priming produced events at all (wait_for already proved it)
    assert any(k.startswith("prime") for k in final)


def test_event_latency(bus, watcher, workspace):
    """How fast an external change reaches the bus — the number that
    decides whether the explorer feels live."""
    f = workspace.path / "lat.txt"
    _prime(bus, watcher, workspace)
    bus.events.clear()

    latencies = []
    for i in range(15):
        f.write_text(f"v{i}")
        t0 = time.monotonic()
        ts, _ = bus.wait_for(
            "files.changed",
            lambda d: any(
                c["path"] == "lat.txt" and c["type"] in ("added", "updated")
                for c in d["changes"]
            ),
            timeout=5,
        )
        latencies.append(ts - t0)
        bus.events.clear()

    med = statistics.median(latencies)
    p95 = sorted(latencies)[int(len(latencies) * 0.95) - 1]
    print(
        f"\n  watcher latency: min={min(latencies)*1000:.0f}ms "
        f"median={med*1000:.0f}ms p95={p95*1000:.0f}ms max={max(latencies)*1000:.0f}ms"
    )
    assert med < 0.5, f"median latency too high: {med:.3f}s"
    assert max(latencies) < 2.0


def test_rapid_writes_coalesce(bus, watcher, workspace):
    """10 back-to-back writes collapse into ADDED (+ maybe one UPDATED)
    — never 10 separate UPDATED events."""
    f = workspace.path / "burst.txt"
    _prime(bus, watcher, workspace)
    bus.events.clear()

    for i in range(10):
        f.write_text(f"v{i}")
    bus.wait_for(
        "files.changed",
        lambda d: any(c["path"] == "burst.txt" for c in d["changes"]),
    )
    time.sleep(0.5)

    seen = [
        c["type"]
        for _, t, d in bus.events
        if t == "files.changed"
        for c in d["changes"]
        if c["path"] == "burst.txt"
    ]
    assert seen and seen[0] == "added"
    assert len(seen) <= 2, f"expected coalesced events, got {seen}"


def test_dir_delete_collapses_children(bus, watcher, workspace):
    """Deleting a dir of files emits one DELETED for the dir — not one
    per child (VS Code's parent-collapse rule)."""
    d = workspace.path / "tree"
    d.mkdir()
    for i in range(5):
        (d / f"f{i}.txt").write_text("x")
    _prime(bus, watcher, workspace)
    bus.events.clear()

    import shutil

    shutil.rmtree(d)
    bus.wait_for(
        "files.changed",
        lambda dd: any(c["path"] == "tree" and c["type"] == "deleted" for c in dd["changes"]),
        timeout=10,
    )
    time.sleep(0.5)

    child_deletes = [
        c["path"]
        for _, t, dd in bus.events
        if t == "files.changed"
        for c in dd["changes"]
        if c["type"] == "deleted" and c["path"].startswith("tree/")
    ]
    assert child_deletes == [], f"child deletes leaked: {child_deletes}"


def test_multi_folder(bus, watcher, workspaces, tmp_path):
    """Two active workspace folders — events carry the right folder id."""
    a = tmp_path / "ws_a"
    b = tmp_path / "ws_b"
    a.mkdir()
    b.mkdir()
    fa = workspaces.add(a)
    fb = workspaces.add(b)
    watcher.watch(fa)
    watcher.watch(fb)

    # prime each watch (writes before inotify arms are invisible), then a
    # fresh create in each folder must land as added with the right id
    _prime(bus, watcher, fa)
    _prime(bus, watcher, fb)
    bus.events.clear()

    (a / "in_a.txt").write_text("v1")
    (b / "in_b.txt").write_text("v1")
    bus.wait_for(
        "files.changed",
        lambda d: d["folder"] == fa.id
        and any(c["path"] == "in_a.txt" and c["type"] == "added" for c in d["changes"]),
    )
    bus.wait_for(
        "files.changed",
        lambda d: d["folder"] == fb.id
        and any(c["path"] == "in_b.txt" and c["type"] == "added" for c in d["changes"]),
    )


def test_excluded_paths_silent(bus, watcher, workspace):
    """watcherExclude-style: node_modules changes never reach the bus."""
    nm = workspace.path / "node_modules" / "pkg"
    nm.mkdir(parents=True)
    _prime(bus, watcher, workspace)
    bus.events.clear()

    (nm / "index.js").write_text("x")
    keep = workspace.path / "keep.txt"
    keep.write_text("y")
    bus.wait_for(
        "files.changed",
        lambda d: any(c["path"] == "keep.txt" for c in d["changes"]),
    )
    time.sleep(0.5)

    assert all(
        "node_modules" not in c["path"]
        for _, t, d in bus.events
        if t == "files.changed"
        for c in d["changes"]
    )


def test_root_delete_marks_missing(bus, watcher, workspaces, workspace):
    import shutil

    _prime(bus, watcher, workspace)
    shutil.rmtree(workspace.path)
    bus.wait_for(
        "files.workspace_missing",
        lambda d: d["folder"] == workspace.id,
        timeout=10,
    )
    assert workspaces.get(workspace.id).missing
