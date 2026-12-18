# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

from .coalesce import EventCoalescer, coalesce_changes
from .errors import FileError
from .service import FileService
from .types import ChangeType, FileChange, FileStat, FileType, WorkspaceFolder
from .watcher import WatcherService
from .workspaces import WorkspaceManager

__all__ = [
    "ChangeType",
    "EventCoalescer",
    "FileChange",
    "FileError",
    "FileService",
    "FileStat",
    "FileType",
    "WatcherService",
    "WorkspaceFolder",
    "WorkspaceManager",
    "coalesce_changes",
]
