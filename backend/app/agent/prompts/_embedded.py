# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Embedded prompt store — the compiled-build counterpart of prompts/.

Release builds generate `_data.py` (scripts/embed_prompts.py — a
zlib+base85 blob of {relpath: text}) so the shipped artifact carries no
plaintext prompt files: the text lives inside the compiled module like
every other string constant. This module re-exposes that dict through
the same minimal Traversable surface `importlib.resources.files()`
returns — name / is_dir / is_file / iterdir / read_text / read_bytes /
joinpath / `/` — which is all prompts._read() and the suite skill walk
(skills._walk) ever touch.

Not encryption: a determined RE can decode the blob. The point is that
prompts stop being `cat`-able files — same effort class as the rest of
the compiled app.
"""

from __future__ import annotations

import base64
import io
import json
import zlib

from ._data import BLOB  # generated — see scripts/embed_prompts.py

_DATA: dict[str, str] = json.loads(zlib.decompress(base64.b85decode(BLOB)))

_DIRS: set[str] = set()
for _key in _DATA:
    _parts = _key.split("/")
    for _i in range(1, len(_parts)):
        _DIRS.add("/".join(_parts[:_i]))


class _Node:
    """One path inside the embedded store — Traversable-shaped."""

    __slots__ = ("_path",)

    def __init__(self, path: str = ""):
        self._path = path

    @property
    def name(self) -> str:
        return self._path.rsplit("/", 1)[-1]

    def is_dir(self) -> bool:
        return self._path == "" or self._path in _DIRS

    def is_file(self) -> bool:
        return self._path in _DATA

    def iterdir(self):
        prefix = f"{self._path}/" if self._path else ""
        seen: set[str] = set()
        for key in sorted(_DATA):
            if key.startswith(prefix):
                head = key[len(prefix):].split("/", 1)[0]
                if head and head not in seen:
                    seen.add(head)
                    yield _Node(prefix + head)

    def joinpath(self, *parts: str) -> "_Node":
        node = self
        for part in parts:
            node = _Node(f"{node._path}/{part}" if node._path else part)
        return node

    def __truediv__(self, part: str) -> "_Node":
        return self.joinpath(part)

    def read_bytes(self) -> bytes:
        try:
            return _DATA[self._path].encode("utf-8")
        except KeyError:
            raise FileNotFoundError(self._path) from None

    def read_text(self, encoding: str = "utf-8") -> str:
        try:
            return _DATA[self._path]
        except KeyError:
            raise FileNotFoundError(self._path) from None

    def open(self, mode: str = "r", *args, **kwargs):
        if "b" in mode:
            return io.BytesIO(self.read_bytes())
        return io.StringIO(self.read_text())

    def __str__(self) -> str:
        return f"<embedded>/{self._path}"

    def __repr__(self) -> str:
        return f"EmbeddedPrompt({self._path!r})"


def root() -> _Node:
    """The prompts/ root as a Traversable."""
    return _Node("")
