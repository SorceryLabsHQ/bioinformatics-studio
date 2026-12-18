# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""MIME bundles — the future viewer contract (NODE_OUTPUTS.md)."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.orchestrator import mime  # noqa: E402


def test_bundle_scalars():
    assert "text/plain" in mime.bundle(None)
    b = mime.bundle({"a": 1})
    assert "application/json" in b and "text/plain" in b


def test_bundle_html_repr():
    class Rich:
        def _repr_html_(self): return "<table><tr><td>x</td></tr></table>"
    b = mime.bundle(Rich())
    assert b["text/html"].startswith("<table>")


def test_bundle_figure():
    class Fig:
        def savefig(self, buf, format=None, bbox_inches=None):
            buf.write(b"\x89PNG fake")
    b = mime.bundle(Fig())
    assert "image/png" in b


def test_bundle_bytes_bounded():
    big = b"x" * (mime.MAX_INLINE_BYTES + 1)
    b = mime.bundle(big)
    assert "application/octet-stream" not in b   # too big for events
    small = b"hi"
    assert mime.bundle(small)["application/octet-stream"]


def test_detect_mime_scientific():
    assert mime.detect_mime("x.h5ad") == "application/x-anndata"
    assert mime.detect_mime("x.cool") == "application/x-cooler"
    assert mime.detect_mime("x.pdb") == "chemical/x-pdb"
    assert mime.detect_mime("x.vcf") == "text/x-vcf"
    assert mime.detect_mime("x.bam") == "application/x-bam"
    assert mime.detect_mime("x.unknownext") == "application/octet-stream"


def test_viewer_hints():
    assert mime.viewer_hint("application/x-cooler") == "higlass"
    assert mime.viewer_hint("chemical/x-pdb") == "molstar"
    assert mime.viewer_hint("text/plain") == ""
