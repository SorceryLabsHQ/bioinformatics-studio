# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Event coalescing — a port of VS Code's EventCoalescer
(src/vs/platform/files/common/watcher.ts).

Rules, same as theirs:
  create + delete   -> drop both (file never persisted)
  delete + create   -> UPDATED   (atomic-save pattern)
  create + update   -> keep ADDED
  anything else     -> last type wins
  delete under a deleted parent -> drop (one DELETED for the whole tree)
"""

import os
import sys

from .types import ChangeType, FileChange

# Linux fs is case-sensitive; macOS/Windows aren't (VS Code: same rule).
_IGNORE_CASE = sys.platform != "linux"


def _key(path_str: str) -> str:
    return path_str.casefold() if _IGNORE_CASE else path_str


def _is_parent(parent: str, child: str) -> bool:
    parent, child = _key(parent), _key(child)
    return child.startswith(parent + os.sep)


class EventCoalescer:
    def __init__(self) -> None:
        self._changes: dict[str, FileChange] = {}

    def process(self, change: FileChange) -> None:
        key = _key(str(change.path))
        existing = self._changes.get(key)

        if existing is None:
            self._changes[key] = change
            return

        cur, new = existing.type, change.type
        if cur == ChangeType.ADDED and new == ChangeType.DELETED:
            del self._changes[key]
        elif cur == ChangeType.DELETED and new == ChangeType.ADDED:
            self._changes[key] = FileChange(ChangeType.UPDATED, change.path)
        elif cur == ChangeType.ADDED and new == ChangeType.UPDATED:
            pass  # keep ADDED
        else:
            self._changes[key] = FileChange(new, change.path)

    def coalesce(self) -> list[FileChange]:
        changes = list(self._changes.values())
        kept = [c for c in changes if c.type is not ChangeType.DELETED]
        # shortest path first: parents register before children check
        deleted = sorted(
            (c for c in changes if c.type == ChangeType.DELETED),
            key=lambda c: len(str(c.path)),
        )
        deleted_roots: list[str] = []
        for c in deleted:
            if any(_is_parent(root, str(c.path)) for root in deleted_roots):
                continue
            deleted_roots.append(str(c.path))
            kept.append(c)
        return kept


def coalesce_changes(changes: list[FileChange]) -> list[FileChange]:
    c = EventCoalescer()
    for change in changes:
        c.process(change)
    return c.coalesce()
