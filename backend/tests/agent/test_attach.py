# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Chat-attachment extractors — kind detection, text/pdf/docx/image
extraction, and the vision wire-pin that carries image bytes to
capable models."""

import asyncio
import base64
import struct
import zipfile
from pathlib import Path

import pytest

from app.agent.attach import extract, kind_for
from app.agent.loop import _pin_images


# -- kind detection -----------------------------------------------------------


def test_kind_by_extension():
    assert kind_for("paper.pdf") == "pdf"
    assert kind_for("report.docx") == "docx"
    assert kind_for("gel.PNG") == "image"
    assert kind_for("reads.fasta") == "text"
    assert kind_for("model.cif") == "text"
    assert kind_for("archive.tar.gz") == "binary"


def test_kind_by_magic_and_sniff():
    assert kind_for("download", b"%PDF-1.7") == "pdf"
    # unknown extension but decodable utf-8 with no NULs → text
    assert kind_for("data.weird", b"acgt\nacgt\n") == "text"
    # binary sniff: NUL byte kills the text guess
    assert kind_for("blob.bin", b"\x00\x01\x02") == "binary"
    assert kind_for("blob.bin", b"") == "binary"


# -- extractors ----------------------------------------------------------------


def test_text_extract(tmp_path):
    p = tmp_path / "notes.txt"
    p.write_text("hello attachment world")
    out = extract(p, "text")
    assert out["text"] == "hello attachment world"


def test_docx_extract(tmp_path):
    """a docx is a zip — word/document.xml flattened to text."""
    p = tmp_path / "doc.docx"
    xml = (
        "<w:document><w:body>"
        "<w:p><w:r><w:t>Results &amp; discussion</w:t></w:r></w:p>"
        "<w:p><w:r><w:t>second para</w:t></w:r></w:p>"
        "</w:body></w:document>"
    )
    with zipfile.ZipFile(p, "w") as z:
        z.writestr("word/document.xml", xml)
    out = extract(p, "docx")
    assert "Results & discussion" in out["text"]
    assert "second para" in out["text"]


def _png(w: int, h: int) -> bytes:
    return (b"\x89PNG\r\n\x1a\n"
            + struct.pack(">I", 13) + b"IHDR"
            + struct.pack(">II", w, h) + b"\x08\x06\x00\x00\x00"
            + b"\x00" * 20)


def test_image_dims_extract(tmp_path):
    p = tmp_path / "gel.png"
    p.write_bytes(_png(640, 480))
    out = extract(p, "image")
    assert "PNG" in out["text"]
    assert "640×480" in out["text"]
    assert out["meta"]["width"] == 640


def _pdf_bytes(text: str) -> bytes:
    """Minimal valid single-page PDF with a text draw op."""
    stream = f"BT /F1 24 Tf 72 720 Td ({text}) Tj ET".encode()
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    body = b"%PDF-1.4\n"
    offsets = []
    for i, obj in enumerate(objs, 1):
        offsets.append(len(body))
        body += b"%d 0 obj\n" % i + obj + b"\nendobj\n"
    xref_at = len(body)
    n = len(objs) + 1
    xref = b"xref\n0 %d\n" % n + b"0000000000 65535 f \n"
    for off in offsets:
        xref += b"%010d 00000 n \n" % off
    return body + xref + (
        b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF"
        % (n, xref_at))


def test_pdf_extract(tmp_path):
    pypdf = pytest.importorskip("pypdf")
    p = tmp_path / "paper.pdf"
    p.write_bytes(_pdf_bytes("Hello PDF attachment"))
    out = extract(p, "pdf")
    assert "Hello PDF attachment" in (out["text"] or "")
    assert out["meta"]["pages"] == 1


def test_pdf_reports_page_progress(tmp_path):
    """The extractor's progress callback feeds the upload stream's
    {"stage":"extract","pct":N} lines — last report is always 100."""
    pypdf = pytest.importorskip("pypdf")
    p = tmp_path / "paper.pdf"
    p.write_bytes(_pdf_bytes("Hello"))
    seen: list[int] = []
    extract(p, "pdf", progress=seen.append)
    assert seen and seen[-1] == 100


def test_malformed_never_fails_the_upload(tmp_path):
    p = tmp_path / "broken.pdf"
    p.write_bytes(b"not a pdf at all")
    out = extract(p, "pdf")
    assert out["text"] is None          # degrades to file-only
    p2 = tmp_path / "blob.bin"
    p2.write_bytes(b"\x00\x01\x02")
    assert extract(p2, "binary")["text"] is None


# -- vision wire pin ------------------------------------------------------------


def test_pin_images_b64s_last_user_row(tmp_path):
    img = tmp_path / "gel.png"
    raw = _png(4, 4)
    img.write_bytes(raw)
    rows = [
        {"role": "user", "content": "older"},
        {"role": "user", "content": "look",
         "meta": {"attachments": [
             {"kind": "image", "path": str(img), "name": "gel.png"},
             {"kind": "pdf", "path": str(tmp_path / "p.pdf"),
              "name": "p.pdf"},
         ]}},
    ]
    messages = [
        {"role": "user", "content": "older"},
        {"role": "user", "content": "look"},
    ]
    asyncio.run(_pin_images(messages, rows))
    assert messages[0].get("images") is None
    assert messages[1]["images"] == [base64.b64encode(raw).decode()]


def test_pin_images_noops_without_attachments():
    rows = [{"role": "user", "content": "hi", "meta": {}}]
    messages = [{"role": "user", "content": "hi"}]
    asyncio.run(_pin_images(messages, rows))
    assert "images" not in messages[0]
