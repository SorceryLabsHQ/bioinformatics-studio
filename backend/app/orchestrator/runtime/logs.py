# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""LogBuffer — stdout/stderr plumbing per node run.

Two modes, same disk truth:
  - expanded (live): lines batch into `log` events carrying bounded text
    chunks — the output panel shows the stream
  - collapsed: lines append to the log FILE only; `log_tick` events carry
    {lines_added, total} — the badge counts without flooding the socket

Full logs are artifact files; run_events never carry bulk (Bug 1:
the .flow-file rewrite trap). last_log on node_runs is a bounded tail.
"""

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any, Callable

from .events import EventLog

Emit = Callable[[str, str, dict[str, Any] | None], None]


class LogBuffer:
    def __init__(
        self,
        events: EventLog,
        run_id: str,
        node_id: str,
        log_path: Path,
        *,
        scope_path: str = "",
        live: bool = True,                 # node expanded → stream chunks
        chunk_bytes: int = 8192,
        flush_ms: int = 400,
        tail_lines: int = 200,
        max_events: int = 2000,            # 'log' events cap — file always gets it all
        on_counters: Callable[[int, str], None] | None = None,
    ) -> None:
        self.events = events
        self.run_id = run_id
        self.node_id = node_id
        self.scope_path = scope_path
        self.live = live
        self.chunk_bytes = chunk_bytes
        self.flush_ms = flush_ms
        self.tail_lines = tail_lines
        self.max_events = max_events
        self.on_counters = on_counters
        self._emitted = 0
        self._cap_noted = False

        self._buf: list[tuple[str, str]] = []   # (stream, line)
        self._total_lines = 0
        self._unsent_lines = 0                  # since last tick (collapsed)
        self._tail: list[str] = []
        self._last_flush = time.monotonic()
        self._lock = threading.Lock()
        log_path.parent.mkdir(parents=True, exist_ok=True)
        self._file = open(log_path, "a", encoding="utf-8", errors="replace")

    # -- ingest --------------------------------------------------------------

    def write(self, text: str, stream: str = "stdout") -> None:
        """Executor feeds decoded text; split on newlines. Cheap — the
        file write is the only IO; events batch."""
        with self._lock:
            for line in text.splitlines():
                if not line:
                    continue
                self._buf.append((stream, line))
                self._total_lines += 1
                self._unsent_lines += 1
                self._tail.append(f"{line}")
                if len(self._tail) > self.tail_lines:
                    self._tail.pop(0)
            self._file.write(text)
            if not text.endswith("\n"):
                self._file.write("\n")
            self._file.flush()

    def set_live(self, live: bool) -> None:
        """Canvas collapse toggle calls this — expanded nodes stream,
        collapsed tick. Mid-run switch takes effect next flush."""
        with self._lock:
            self.live = live
            self._unsent_lines = 0

    # -- flush ---------------------------------------------------------------

    def maybe_flush(self, force: bool = False) -> None:
        with self._lock:
            if not self._buf and not self._unsent_lines:
                return
            now = time.monotonic()
            if not force and (now - self._last_flush) * 1000 < self.flush_ms:
                return
            buf, self._buf = self._buf, []
            unsent, self._unsent_lines = self._unsent_lines, 0
            total = self._total_lines
            tail = "\n".join(self._tail)
            live = self.live
            self._last_flush = now

        if live and buf:
            # one event per stream, chunked at the byte bound
            for stream in ("stdout", "stderr"):
                text = "\n".join(l for s, l in buf if s == stream)
                if not text:
                    continue
                for chunk in _chunks(text, self.chunk_bytes):
                    if self._emitted >= self.max_events:
                        # a runaway print() can't fill run_events —
                        # stdout.log still carries every byte
                        if not self._cap_noted:
                            self._cap_noted = True
                            self.events.append(
                                self.run_id, "log",
                                node_id=self.node_id,
                                scope_path=self.scope_path,
                                payload={"stream": "stderr",
                                         "text": "[orchestrator] log "
                                                 "event cap reached — "
                                                 "further output only in "
                                                 "stdout.log"})
                        break
                    self._emitted += 1
                    self.events.append(
                        self.run_id, "log", node_id=self.node_id,
                        scope_path=self.scope_path,
                        payload={"stream": stream, "text": chunk},
                    )
        elif not live and unsent:
            self.events.append(
                self.run_id, "log_tick", node_id=self.node_id,
                scope_path=self.scope_path,
                payload={"lines_added": unsent, "total_lines": total},
            )
        if self.on_counters:
            self.on_counters(total, tail)

    def close(self) -> None:
        self.maybe_flush(force=True)
        with self._lock:
            self._file.close()


def _chunks(text: str, bound: int) -> list[str]:
    if len(text.encode("utf-8", "replace")) <= bound:
        return [text]
    out, cur, size = [], [], 0
    for line in text.split("\n"):
        n = len(line.encode("utf-8", "replace")) + 1
        if size + n > bound and cur:
            out.append("\n".join(cur))
            cur, size = [], 0
        cur.append(line)
        size += n
    if cur:
        out.append("\n".join(cur))
    return out


def tail_file(path: Path, *, offset: int = 0, limit: int = 500,
              tail: bool = False) -> dict[str, Any]:
    """Lazy paging over a log artifact — the 'million lines' contract:
    read a window, return {lines, next_offset, eof}. `tail=True` reads
    the last 64KB window and returns its final `limit` complete lines —
    the viewer's default (a printing node's latest output, not its
    first 500 lines)."""
    path = Path(path)
    if not path.exists():
        return {"lines": [], "next_offset": 0, "eof": True}
    if tail:
        with open(path, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            window = 1 << 16
            f.seek(max(0, size - window))
            data = f.read()
        lines = data.decode("utf-8", "replace").splitlines()
        if size > window and lines:
            lines = lines[1:]  # first line may be partial — drop it
        return {"lines": lines[-limit:], "next_offset": size, "eof": True}
    with open(path, "rb") as f:
        f.seek(offset)
        rows: list[str] = []
        read = offset
        for _ in range(limit):
            line = f.readline()
            if not line:
                break
            rows.append(line.decode("utf-8", "replace").rstrip("\n"))
            read = f.tell()
    size = path.stat().st_size
    return {"lines": rows, "next_offset": read, "eof": read >= size}
