# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

from __future__ import annotations

"""FileService — the explorer surface, VS Code IFileService parity.

Every method is synchronous and safe to run on FastAPI's threadpool:
no shared mutable state, Path operations only. All paths are confined
to a registered workspace root — resolve() defeats `..` and symlink
escapes before any syscall.

Change events for writes made here come back through the watcher —
the watcher is the single source of change truth, so our own writes
and external edits flow through the same files.changed batches.
"""

import base64
import fnmatch
import hashlib
import os
import shutil
import threading
import uuid
from pathlib import Path

from .errors import (
    AlreadyExistsError,
    DirectoryNotEmptyError,
    EtagMismatchError,
    InvalidOperationError,
    IsDirectoryError,
    NotADirectoryError,
    NotFoundError,
    OutsideWorkspaceError,
    TooLargeError,
)
from .types import DEFAULT_WATCH_EXCLUDES, FileStat, FileType, WorkspaceFolder
from .workspaces import WorkspaceManager

MAX_READ_BYTES = 32 * 1024 * 1024  # 32MB — larger files need streaming viewers
MAX_TREE_ENTRIES = 100_000
ATOMIC_TMP_SUFFIX = ".sorcery-tmp"  # VS Code's ".vsctmp" postfix equivalent


def _content_etag(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:16]


def _utf8_slice(data: bytes, at_eof: bool) -> tuple[str, int]:
    """Decode a byte-range as utf-8 without splitting a codepoint.
    Leading continuation bytes are dropped (the caller resumed mid-
    char — the previous page already showed it); when the read isn't
    at EOF a truncated trailing sequence is left out and uncounted so
    the next page resumes at its start. Returns (text, bytes consumed
    from data[0])."""
    start = 0
    while start < len(data) and (data[start] & 0xC0) == 0x80:
        start += 1
    end = len(data)
    if not at_eof:
        # walk back over trailing continuation bytes to the seq lead
        while end > start and (data[end - 1] & 0xC0) == 0x80:
            end -= 1
        if end > start:
            b = data[end - 1]
            seq_len = (1 if b < 0x80 else 2 if b < 0xE0
                       else 3 if b < 0xF0 else 4)
            if len(data) - (end - 1) < seq_len:
                end -= 1          # truncated sequence — next page's
            else:
                end = len(data)   # complete sequence — keep it all
        if end <= start:
            end = len(data)       # a lone partial char — don't stall
    return data[start:end].decode("utf-8", "replace"), end


class FileService:
    def __init__(
        self, workspaces: WorkspaceManager, owner: tuple[int, int] | None = None
    ) -> None:
        self._workspaces = workspaces
        # (uid, gid) files should be created as — the workspace owner's
        # OS identity. The backend process may run as root while the
        # user's shell/workers run demoted; without this chown, files the
        # app writes inside the user's home would be backend-owned and
        # unwritable by the user themselves. Best-effort: non-root
        # deployments silently skip.
        self._owner = owner
        # striped locks keyed by path hash — serialize the etag
        # check+replace pair so concurrent writers to the same file
        # can't both pass the check and blind-overwrite (TOCTOU).
        # Bounded memory; different files share a slot only ~1/64th of
        # the time.
        self._write_locks = [threading.Lock() for _ in range(64)]

    def _chown(self, path: Path, recursive: bool = False) -> None:
        if self._owner is None:
            return
        # os.geteuid / os.chown are Unix-only. Windows desktop has no
        # uid demotion — the process already runs as the logged-in user
        # — so a set owner must not AttributeError into an HTTP 500 on
        # every save (files_for still records st_uid/st_gid there).
        geteuid = getattr(os, "geteuid", None)
        chown = getattr(os, "chown", None)
        if geteuid is None or chown is None or geteuid() != 0:
            return
        uid, gid = self._owner
        try:
            if recursive and path.is_dir() and not path.is_symlink():
                for p in path.rglob("*"):
                    chown(p, uid, gid, follow_symlinks=False)
            chown(path, uid, gid, follow_symlinks=False)
        except PermissionError:
            pass

    def _write_lock(self, path: Path) -> threading.Lock:
        return self._write_locks[hash(path) % 64]

    # -- path confinement ------------------------------------------------------

    def workspace(self, folder_id: str) -> WorkspaceFolder:
        return self._workspaces.get(folder_id)

    def resolve(self, folder_id: str, rel: str) -> Path:
        """rel -> absolute path inside the workspace, or OutsideWorkspace."""
        root = self._workspaces.get(folder_id).path
        candidate = (root / rel).resolve()
        if candidate != root and root not in candidate.parents:
            raise OutsideWorkspaceError(candidate)
        return candidate

    # -- stat & listings --------------------------------------------------------

    def stat(self, path: Path) -> FileStat:
        try:
            st = path.lstat()
        except FileNotFoundError:
            raise NotFoundError(path) from None
        if path.is_symlink():
            ftype = FileType.SYMLINK
        elif path.is_dir():
            ftype = FileType.DIRECTORY
        else:
            ftype = FileType.FILE
        return FileStat(
            name=path.name,
            path=str(path),
            type=ftype,
            size=st.st_size,
            mtime_ms=int(st.st_mtime_ns / 1_000_000),
            etag=f"{st.st_mtime_ns:x}-{st.st_size:x}",
        )

    def exists(self, path: Path) -> bool:
        return path.exists()

    def list(self, path: Path) -> list[FileStat]:
        """One level, directories first — the explorer row order."""
        if not path.exists():
            raise NotFoundError(path)
        if not path.is_dir():
            raise NotADirectoryError(path)
        children = sorted(
            (self.stat(p) for p in path.iterdir()),
            key=lambda s: (s.type is not FileType.DIRECTORY, s.name.casefold()),
        )
        return children

    def tree(self, path: Path, depth: int = 2) -> dict:
        """Nested listing — depth and entry-count capped to keep
        payloads sane on huge trees."""
        depth = min(max(depth, 0), 8)
        count = 0

        def counted_iter(p: Path):
            nonlocal count
            for c in self._iterdir(p):
                count += 1
                if count > MAX_TREE_ENTRIES:
                    return
                yield c

        def node(p: Path, d: int) -> dict:
            stat = self.stat(p)
            entry = stat.as_dict()
            if stat.type is FileType.DIRECTORY and d > 0:
                entry["children"] = [node(c, d - 1) for c in counted_iter(p)]
            return entry

        if not path.exists():
            raise NotFoundError(path)
        return node(path, depth)

    def _iterdir(self, path: Path):
        return sorted(
            path.iterdir(),
            key=lambda p: (not p.is_dir(), p.name.casefold()),
        )

    # -- search ---------------------------------------------------------------

    def search(
        self,
        folder_id: str,
        query: str,
        limit: int = 50,
        excludes: tuple[str, ...] = DEFAULT_WATCH_EXCLUDES,
    ) -> list[dict]:
        """Filename search — bounded recursive walk honoring watcher
        excludes, scored basename-first like a quick-open palette."""
        root = self._workspaces.get(folder_id).path
        q = query.casefold()
        if not q:
            return []
        # space-stripped form — "test data" still fuzzy-matches test_data.py;
        # spaces in a name are matched by the substring tiers above
        qf = "".join(q.split())
        def subseq(s: str) -> bool:
            """chars of qf appear in s in order — fuzzy recall so 'rdme'
            still surfaces README.md; the client re-ranks for precision."""
            if len(qf) < 2:
                return False  # single chars stay strict — too noisy
            it = iter(s)
            try:
                for c in qf:
                    while next(it) != c:
                        pass
                return True
            except StopIteration:
                return False
        scored: list[tuple[int, str, FileType]] = []
        visited = 0
        stack = [root]
        while stack and visited < MAX_TREE_ENTRIES:
            current = stack.pop()
            try:
                entries = list(os.scandir(current))
            except OSError:
                continue
            visited += len(entries)
            for e in entries:
                rel = e.path[len(str(root)) + 1 :]
                if any(
                    fnmatch.fnmatch(rel, pat)
                    or fnmatch.fnmatch("/" + rel, pat)
                    or fnmatch.fnmatch("/" + rel + "/", pat)
                    for pat in excludes
                ):
                    continue
                is_dir = e.is_dir(follow_symlinks=False)
                if is_dir:
                    stack.append(e.path)
                name = e.name.casefold()
                if q in name:
                    # basename match ranks above path-segment matches;
                    # earlier/shorter wins within a tier
                    score = (0 if name.startswith(q) else 1) * 10_000 + len(rel)
                    scored.append((score, rel, FileType.DIRECTORY if is_dir else FileType.FILE))
                elif q in rel.casefold():
                    scored.append((20_000 + len(rel), rel, FileType.DIRECTORY if is_dir else FileType.FILE))
                elif subseq(name) or subseq(rel.casefold()):
                    # fuzzy tier — ranks below every substring hit
                    scored.append((30_000 + len(rel), rel, FileType.DIRECTORY if is_dir else FileType.FILE))
        scored.sort(key=lambda t: t[0])
        return [
            {"path": rel, "name": rel.rsplit("/", 1)[-1],
             "type": t.name.lower()}
            for _, rel, t in scored[:limit]
        ]

    # -- read/write ---------------------------------------------------------------

    def read(self, path: Path, max_bytes: int = MAX_READ_BYTES,
             offset: int = 0, limit: int | None = None) -> dict:
        stat = self.stat(path)
        if stat.type is FileType.DIRECTORY:
            raise IsDirectoryError(path)
        if offset or limit is not None:
            # ranged read — the oversized-table viewer's pages. limit
            # caps at max_bytes; offset/limit are byte positions, and
            # the utf-8 slice is aligned to char boundaries so a split
            # codepoint never mojibakes (next_offset always lands on a
            # char start)
            offset = max(0, int(offset))
            lim = min(int(limit if limit is not None else max_bytes),
                      max_bytes)
            if offset >= stat.size:
                return {**stat.as_dict(), "etag": "", "encoding": "utf-8",
                        "content": "", "offset": offset,
                        "next_offset": offset, "eof": True}
            with open(path, "rb") as f:
                f.seek(offset)
                data = f.read(lim)
            at_eof = offset + len(data) >= stat.size
            text, consumed = _utf8_slice(data, at_eof)
            next_off = offset + consumed
            return {**stat.as_dict(), "etag": "", "encoding": "utf-8",
                    "content": text, "offset": offset,
                    "next_offset": next_off,
                    "eof": next_off >= stat.size}
        if stat.size > max_bytes:
            raise TooLargeError(path, stat.size, max_bytes)
        data = path.read_bytes()
        # The concurrency etag is content-derived: filesystems with
        # coarse mtime granularity (network fs, some containers) can't
        # be trusted to distinguish rapid same-size writes.
        etag = _content_etag(data)
        try:
            return {
                **stat.as_dict(),
                "etag": etag,
                "encoding": "utf-8",
                "content": data.decode("utf-8"),
            }
        except UnicodeDecodeError:
            return {
                **stat.as_dict(),
                "etag": etag,
                "encoding": "base64",
                "content": base64.b64encode(data).decode("ascii"),
            }

    def write(
        self,
        path: Path,
        content: bytes,
        etag: str | None = None,
        create_parents: bool = True,
    ) -> FileStat:
        """Overwrite/create — VS Code semantics: writes create parents.
        If an etag is sent it must match the on-disk file's content
        hash (the etag read() returned). The check and the replace run
        under a per-path lock — otherwise two writers holding the same
        etag both pass the check and the second one's update is lost."""
        with self._write_lock(path):
            if path.exists() and not path.is_symlink():
                if path.is_dir():
                    raise IsDirectoryError(path)
                if etag is not None:
                    current = _content_etag(path.read_bytes())
                    if current != etag:
                        raise EtagMismatchError(path, current)
            elif not path.exists() and not create_parents and not path.parent.exists():
                raise NotFoundError(path.parent)
            if create_parents:
                path.parent.mkdir(parents=True, exist_ok=True)
            self._write_atomic(path, content)
            self._chown(path)
        stat = self.stat(path)
        return FileStat(
            name=stat.name, path=stat.path, type=stat.type,
            size=stat.size, mtime_ms=stat.mtime_ms,
            etag=_content_etag(content),
        )

    @staticmethod
    def _write_atomic(path: Path, content: bytes) -> None:
        """VS Code doWriteFileAtomic: temp sibling + fsync + rename-over.

        A torn write can never be observed — readers see the old file
        or the new one, nothing between. Renaming is same-filesystem
        (temp lives next to the target) so the replace is atomic.

        Symbolic links are written through directly: renaming over a
        link would replace the link itself, not its target (VS Code's
        canWriteFileAtomic refuses for the same reason).
        """
        if path.is_symlink():
            path.write_bytes(content)
            return
        # unique temp per writer — a fixed sibling name makes two
        # concurrent writers to the same file race on the same inode:
        # one's os.replace steals the other's temp (FileNotFoundError)
        # or interleaves content
        tmp = path.with_name(f"{path.name}.{uuid.uuid4().hex[:12]}{ATOMIC_TMP_SUFFIX}")
        try:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
            with os.fdopen(fd, "wb") as f:
                f.write(content)
                f.flush()
                os.fsync(f.fileno())
            if path.exists():
                # preserve mode bits — a chmod +x script stays +x
                os.chmod(tmp, path.stat().st_mode & 0o777)
            os.replace(tmp, path)
        except BaseException:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            raise

    def mkdir(self, path: Path, recursive: bool = True) -> FileStat:
        if path.exists():
            raise AlreadyExistsError(path)
        # parents=True creates missing intermediates root-owned — record
        # which ancestors don't exist yet so we can chown them too
        missing_parents = [
            p for p in path.parents if not p.exists()
        ]
        path.mkdir(parents=recursive)
        self._chown(path)
        for p in missing_parents:
            self._chown(p)
        return self.stat(path)

    # -- destructive / moves -----------------------------------------------------

    def delete(self, path: Path, recursive: bool = False) -> None:
        if not path.exists() and not path.is_symlink():
            raise NotFoundError(path)
        if path.is_dir() and not path.is_symlink():
            if recursive:
                shutil.rmtree(path)
            else:
                try:
                    path.rmdir()
                except OSError:
                    raise DirectoryNotEmptyError(path) from None
        else:
            path.unlink()

    @staticmethod
    def _check_move_target(src: Path, dst: Path) -> None:
        """Reject self-moves and nesting a dir inside its own subtree —
        shutil raises a bare Error for these, which would surface as a
        500 instead of a clean 400. Worse: `move(a, a, overwrite=True)`
        would delete `a` before discovering the move is impossible."""
        if src == dst:
            raise InvalidOperationError(f"source and destination are the same: {src}")
        if src.is_dir() and src in dst.parents:
            raise InvalidOperationError(
                f"cannot move/copy a directory into its own subtree: {src} -> {dst}"
            )

    def move(self, src: Path, dst: Path, overwrite: bool = False) -> FileStat:
        if not src.exists():
            raise NotFoundError(src)
        self._check_move_target(src, dst)
        if dst.exists():
            if not overwrite:
                raise AlreadyExistsError(dst)
            self.delete(dst, recursive=True)
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(src), str(dst))
        self._chown(dst, recursive=True)
        return self.stat(dst)

    def copy(self, src: Path, dst: Path, overwrite: bool = False) -> FileStat:
        if not src.exists():
            raise NotFoundError(src)
        self._check_move_target(src, dst)
        if dst.exists():
            if not overwrite:
                raise AlreadyExistsError(dst)
            self.delete(dst, recursive=True)
        dst.parent.mkdir(parents=True, exist_ok=True)
        if src.is_dir() and not src.is_symlink():
            shutil.copytree(src, dst, symlinks=True)
        else:
            shutil.copy2(src, dst, follow_symlinks=False)
        self._chown(dst, recursive=True)
        return self.stat(dst)
