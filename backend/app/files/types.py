# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Shared types for the files domain.

Mirrors VS Code's contract: FileChangeType (files.ts) and the IFileChange
batch shape — clients always receive arrays, never single events.
"""

from dataclasses import dataclass, field
from enum import IntEnum
from pathlib import Path


class ChangeType(IntEnum):
    UPDATED = 1
    ADDED = 2
    DELETED = 3


class FileType(IntEnum):
    FILE = 0
    DIRECTORY = 1
    SYMLINK = 2


@dataclass(frozen=True)
class FileChange:
    """One fs change — the wire shape inside a files.changed batch."""

    type: ChangeType
    path: Path

    def as_dict(self, root: Path) -> dict:
        return {
            "type": self.type.name.lower(),
            "path": self.path.relative_to(root).as_posix(),
        }


@dataclass(frozen=True)
class FileStat:
    """Stat snapshot — etag is a cheap optimistic-concurrency token
    (mtime+size), the same role VS Code's mtime plays in writeFile."""

    name: str
    path: str            # absolute
    type: FileType
    size: int
    mtime_ms: int
    etag: str

    def as_dict(self) -> dict:
        return {
            "name": self.name,
            "path": self.path,
            "type": self.type.name.lower(),
            "size": self.size,
            "mtime": self.mtime_ms,
            "etag": self.etag,
        }


@dataclass
class WorkspaceFolder:
    id: str
    path: Path
    name: str = ""
    missing: bool = False

    def __post_init__(self) -> None:
        if not self.name:
            self.name = self.path.name

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "path": str(self.path),
            "name": self.name,
            "missing": self.missing,
        }


# Default excludes — VS Code's files.watcherExclude defaults
# (src/vs/platform/files/common/files.ts) plus Python dev artifacts.
DEFAULT_WATCH_EXCLUDES: tuple[str, ...] = (
    "**/.git/objects/**",
    "**/.git/subtree-cache/**",
    "**/node_modules/**",
    "**/.hg/store/**",
    "**/__pycache__/**",
    "**/.venv/**",
    "**/.tox/**",
    "**/dist/**",
    "**/.pytest_cache/**",
    "**/.mypy_cache/**",
    "**/.ruff_cache/**",
    "**/*.sorcery-tmp",  # atomic-write temps — clients never see them
)
