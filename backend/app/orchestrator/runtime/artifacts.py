# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""ArtifactStore — bytes on disk, metadata in DB (invariant 11).

Layout: <artifact_root>/<run_id>/<node_id>/<port_id> — run-scoped
namespaces so run A can never read run B's outputs (invariant 10b).
commit() is move+checksum+row; dedup() hardlinks identical checksums —
one physical copy per artifact, ever.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from ...core.security import new_id
from .schema import ensure_schema


_CLONE_MIN_BYTES = 1 << 20


def _clone_or_copy(src: Path, dst: Path) -> None:
    """Copy-on-write where the filesystem allows (APFS clonefile,
    btrfs/xfs reflink) — two artifacts that start byte-identical get
    independent blocks on first write, so a node editing its input in
    place can never corrupt every other run sharing the checksum (the
    old os.link dedup let exactly that happen). `cp -c`/`--reflink=auto`
    self-fall-back to a plain copy; the last copy2 is for odd cp
    variants. Small files just copy: a process spawn per commit costs
    more than the bytes it would save (inline values dedup constantly)."""
    try:
        if src.stat().st_size < _CLONE_MIN_BYTES:
            shutil.copyfile(src, dst)
            return
        argv = (["cp", "-c"] if sys.platform == "darwin"
                else ["cp", "--reflink=auto"])
        r = subprocess.run([*argv, str(src), str(dst)],
                           capture_output=True)
        if r.returncode == 0:
            return
    except OSError:
        pass
    shutil.copy2(src, dst)


class ArtifactStore:
    def __init__(self, store, root: Path,
                 *, dedup: bool = True) -> None:
        self.store = store
        # flags.dedup — a deployment can trade the space savings for
        # never sharing bytes between artifacts at all
        self._dedup = dedup
        ensure_schema(store)
        # resolve() now — node subprocesses run with their own cwd, so
        # a relative root would silently point inside the work dir
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def path(self, run_id: str, node_id: str, port: str, scope_path: str = "") -> Path:
        """Where a port's artifact lands. scope_path nests zone instances
        (z1[2]/node/port) so scatter outputs never collide. Every segment
        is user-influenceable (node ids, port names, zone paths come from
        the runbook), so each is flattened and '.', '..', '' are
        neutralized — a crafted id can never escape the run dir."""
        safe_scope = _safe_seg(
            scope_path.replace("[", "_").replace("]", ""), empty="root")
        safe_node = _safe_seg(node_id.replace("/", "__"))
        return self.root / _safe_seg(run_id) / safe_scope / safe_node / _safe_seg(port)

    def commit(
        self,
        run_id: str, node_id: str, port: str, tmp_path: Path,
        *,
        scope_path: str = "", dtype: str = "", meta: dict | None = None,
        dedup: bool = True,
    ) -> dict[str, Any]:
        """Move tmp file → artifact namespace, checksum, insert row.
        Returns the artifact record. Re-committing a port (retry,
        duplicate outputs.json key) replaces the destination link, never
        truncates it — other rows hardlinked to the same inode keep
        their bytes."""
        tmp_path = Path(tmp_path)
        checksum = _sha256(tmp_path)
        dest = self.path(run_id, node_id, port, scope_path)
        dest.parent.mkdir(parents=True, exist_ok=True)

        existing = (self.dedup(checksum)
                    if (dedup and self._dedup) else None)
        existing_path = Path(existing["path"]) if existing else None
        if existing_path is not None and existing_path.exists():
            try:
                same = dest.exists() and os.path.samefile(existing_path, dest)
            except OSError:
                same = existing_path == dest
            if not same:
                dest.unlink(missing_ok=True)
                _clone_or_copy(existing_path, dest)
            tmp_path.unlink(missing_ok=True)
        else:
            dest.unlink(missing_ok=True)
            shutil.move(str(tmp_path), dest)

        art_id = f"art_{new_id()[:12]}"
        size = dest.stat().st_size
        self.store.write(
            """INSERT INTO artifacts (id, run_id, node_id, scope_path, port_id,
                                    path, dtype, bytes, checksum, meta)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (art_id, run_id, node_id, scope_path, port, str(dest), dtype,
             size, checksum, json.dumps(meta or {})),
        )
        return self.get(art_id)  # type: ignore[return-value]

    def commit_inline(
        self,
        run_id: str, node_id: str, port: str, value: Any,
        *,
        scope_path: str = "", dtype: str = "",
    ) -> dict[str, Any]:
        """Small JSON values still become files — the artifact path is
        the uniform currency downstream nodes read."""
        dest = self.path(run_id, node_id, port, scope_path)
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix(".tmp")
        tmp.write_text(json.dumps(value, default=str), encoding="utf-8")
        return self.commit(run_id, node_id, port, tmp, scope_path=scope_path,
                           dtype=dtype, meta={"format": "json"})

    def get(self, art_id: str) -> dict[str, Any] | None:
        row = self.store.read_one("SELECT * FROM artifacts WHERE id=?", (art_id,))
        return dict(row) if row else None

    def dedup(self, checksum: str) -> dict[str, Any] | None:
        row = self.store.read_one(
            "SELECT * FROM artifacts WHERE checksum=? LIMIT 1", (checksum,))
        return dict(row) if row else None

    def open_path(self, art_id: str) -> Path:
        """Path only — callers stream/mmap; the store never loads bodies
        (memory-discipline rule)."""
        row = self.get(art_id)
        if not row:
            raise KeyError(f"no artifact {art_id}")
        return Path(row["path"])

    def for_node(self, run_id: str, node_id: str, scope_path: str = "") -> list[dict]:
        rows = self.store.read(
            """SELECT * FROM artifacts WHERE run_id=? AND node_id=? AND scope_path=?""",
            (run_id, node_id, scope_path),
        )
        return [dict(r) for r in rows]

    def find_upstream(
        self, run_id: str, src_node: str, src_port: str,
        *, scope_path: str | None = None,
    ) -> dict[str, Any] | None:
        """Latest artifact for (run, node, port[, scope]). rowid is the
        tiebreak — created_at is second-granularity, so a scatter commit
        burst would otherwise pick an arbitrary sibling."""
        sql = """SELECT * FROM artifacts WHERE run_id=? AND node_id=? AND port_id=?"""
        params: list[Any] = [run_id, src_node, src_port]
        if scope_path is not None:
            sql += " AND scope_path=?"
            params.append(scope_path)
        row = self.store.read_one(
            sql + " ORDER BY created_at DESC, rowid DESC LIMIT 1",
            tuple(params),
        )
        return dict(row) if row else None

    def find_in_chain(
        self, run_ids: list[str] | tuple[str, ...],
        src_node: str, src_port: str,
        *, scope_path: str | None = None,
    ) -> dict[str, Any] | None:
        """First hit walking an ancestor chain nearest-first — the
        ordered-[parent, grandparent, …, root] form of find_upstream.
        A depth-N cast needs it: the artifact feeding `from_node` may
        live several runs back, not in the immediate parent."""
        for rid in run_ids:
            art = self.find_upstream(rid, src_node, src_port,
                                     scope_path=scope_path)
            if art is not None:
                return art
        return None


def _safe_seg(s: Any, *, empty: str = "_") -> str:
    """One filesystem segment — flatten separators/NUL and neutralize
    '.', '..', and the empty string so runbook-controlled ids can never
    traverse or nest outside the artifact root."""
    seg = str(s).replace("/", "_").replace("\\", "_").replace("\x00", "_")
    return empty if seg in ("", ".", "..") else seg


def _sha256(path: Path, chunk: int = 1 << 20) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while b := f.read(chunk):
            h.update(b)
    return h.hexdigest()
