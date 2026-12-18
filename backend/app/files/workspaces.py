# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""WorkspaceManager — the set of active workspace folders.

Multi-root like VS Code: each registered folder is a watched root and a
confinement boundary — FileService may only touch paths inside one.
Folders persist in the store so a restart restores them; 'missing'
means the root vanished on disk (kept so it can resurrect).
"""

import threading
import uuid
from pathlib import Path

from ..core.store import Store
from .errors import WorkspaceNotFoundError
from .types import WorkspaceFolder


class WorkspaceManager:
    def __init__(self, store: Store) -> None:
        self._store = store
        self._lock = threading.Lock()
        self._folders: dict[str, WorkspaceFolder] = {}
        self._by_path: dict[Path, str] = {}
        for row in store.list_workspace_folders():
            self._load(row["id"], Path(row["path"]), row.get("name") or "")

    def _load(self, folder_id: str, path: Path, name: str) -> WorkspaceFolder:
        folder = WorkspaceFolder(
            id=folder_id, path=path.resolve(), name=name,
            missing=not path.exists(),
        )
        self._folders[folder.id] = folder
        self._by_path[folder.path] = folder.id
        return folder

    def list(self) -> list[WorkspaceFolder]:
        with self._lock:
            for f in self._folders.values():
                f.missing = not f.path.exists()
            return list(self._folders.values())

    def get(self, folder_id: str) -> WorkspaceFolder:
        with self._lock:
            folder = self._folders.get(folder_id)
        if folder is None:
            raise WorkspaceNotFoundError(folder_id)
        return folder

    def add(self, path: Path, name: str | None = None) -> WorkspaceFolder:
        path = path.expanduser().resolve()
        with self._lock:
            if existing := self._by_path.get(path):
                folder = self._folders[existing]
                folder.missing = False
                return folder
        row = self._store.add_workspace_folder(
            uuid.uuid4().hex, str(path), name if name else path.name)
        with self._lock:
            return self._load(row["id"], Path(row["path"]), row.get("name") or "")

    def remove(self, folder_id: str) -> None:
        with self._lock:
            folder = self._folders.pop(folder_id, None)
            if folder:
                self._by_path.pop(folder.path, None)
        if folder is None:
            raise WorkspaceNotFoundError(folder_id)
        self._store.remove_workspace_folder(folder_id)

    def find_by_path(self, path: Path) -> WorkspaceFolder | None:
        with self._lock:
            return self._folders.get(self._by_path.get(path.resolve(), ""))
