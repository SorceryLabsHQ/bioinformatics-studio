# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""EventCoalescer — ported VS Code semantics, exercised rule by rule."""

from pathlib import Path

from app.files.coalesce import coalesce_changes
from app.files.types import ChangeType, FileChange as C


def test_create_then_delete_drops_both():
    p = Path("/w/f.txt")
    assert coalesce_changes(
        [C(ChangeType.ADDED, p), C(ChangeType.DELETED, p)]
    ) == []


def test_delete_then_create_becomes_updated():
    p = Path("/w/f.txt")
    out = coalesce_changes([C(ChangeType.DELETED, p), C(ChangeType.ADDED, p)])
    assert [(c.type, c.path) for c in out] == [(ChangeType.UPDATED, p)]


def test_create_then_update_stays_added():
    p = Path("/w/f.txt")
    out = coalesce_changes([C(ChangeType.ADDED, p), C(ChangeType.UPDATED, p)])
    assert [(c.type, c.path) for c in out] == [(ChangeType.ADDED, p)]


def test_repeated_updates_collapse_to_one():
    p = Path("/w/f.txt")
    out = coalesce_changes([C(ChangeType.UPDATED, p)] * 5)
    assert len(out) == 1 and out[0].type is ChangeType.UPDATED


def test_last_type_wins_otherwise():
    p = Path("/w/f.txt")
    out = coalesce_changes(
        [C(ChangeType.UPDATED, p), C(ChangeType.DELETED, p)]
    )
    assert out[0].type is ChangeType.DELETED


def test_delete_under_deleted_parent_dropped():
    d = Path("/w/dir")
    out = coalesce_changes(
        [
            C(ChangeType.DELETED, d / "a.txt"),
            C(ChangeType.DELETED, d / "sub" / "b.txt"),
            C(ChangeType.DELETED, d),
        ]
    )
    assert [(c.type, c.path) for c in out] == [(ChangeType.DELETED, d)]


def test_distinct_paths_all_kept():
    out = coalesce_changes(
        [C(ChangeType.ADDED, Path(f"/w/f{i}.txt")) for i in range(3)]
    )
    assert len(out) == 3
