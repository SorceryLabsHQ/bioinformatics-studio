# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""File domain errors — each maps to an HTTP status in the router."""

from pathlib import Path


class FileError(Exception):
    status_code = 500

    def __init__(self, detail: str, **extra) -> None:
        super().__init__(detail)
        self.detail = detail
        # merged into the error JSON — e.g. current etag on conflict
        self.extra = extra


class NotFoundError(FileError):
    status_code = 404

    def __init__(self, path: Path) -> None:
        super().__init__(f"not found: {path}")


class IsDirectoryError(FileError):
    status_code = 400

    def __init__(self, path: Path) -> None:
        super().__init__(f"is a directory: {path}")


class NotADirectoryError(FileError):
    status_code = 400

    def __init__(self, path: Path) -> None:
        super().__init__(f"not a directory: {path}")


class AlreadyExistsError(FileError):
    status_code = 409

    def __init__(self, path: Path) -> None:
        super().__init__(f"already exists: {path}")


class OutsideWorkspaceError(FileError):
    status_code = 403

    def __init__(self, path: Path) -> None:
        super().__init__(f"path escapes workspace: {path}")


class DirectoryNotEmptyError(FileError):
    status_code = 409

    def __init__(self, path: Path) -> None:
        super().__init__(f"directory not empty (pass recursive): {path}")


class EtagMismatchError(FileError):
    status_code = 412

    def __init__(self, path: Path, current_etag: str | None = None) -> None:
        super().__init__(
            f"etag mismatch — file changed on disk: {path}",
            etag=current_etag,
        )
        self.current_etag = current_etag


class TooLargeError(FileError):
    status_code = 413

    def __init__(self, path: Path, size: int, limit: int) -> None:
        super().__init__(f"file too large: {path} ({size}B > {limit}B limit)")


class InvalidOperationError(FileError):
    status_code = 400

    def __init__(self, detail: str) -> None:
        super().__init__(detail)


class WorkspaceNotFoundError(FileError):
    status_code = 404

    def __init__(self, workspace_id: str) -> None:
        super().__init__(f"workspace not registered: {workspace_id}")
