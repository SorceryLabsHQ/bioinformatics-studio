# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Chat-attachment extraction — turn an uploaded file into text the
model can read.

Each upload lands under <data_dir>/users/<uid>/agent/uploads/<slot>/
(data dir, never the repo) plus an `extract.txt` sibling when a format
yields text. Extractors are best-effort: a failed or unsupported
extract is not an upload error — the raw file is still attached and
the agent can process it with tools.
"""

from __future__ import annotations

import re
import struct
import zipfile
from html import unescape
from pathlib import Path
from typing import Any, Callable

# stored extract.txt cap — a 400-page PDF stays readable, just bounded
MAX_EXTRACT_CHARS = 400_000

_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif",
               ".tiff"}
_TEXT_EXTS = {
    ".txt", ".md", ".markdown", ".rst", ".log",
    ".csv", ".tsv", ".json", ".jsonl", ".ndjson", ".xml", ".yaml", ".yml",
    ".toml", ".ini", ".cfg", ".env", ".bib", ".ris",
    ".fasta", ".fa", ".fna", ".faa", ".gb", ".gbk", ".gff", ".gtf",
    ".vcf", ".sam", ".bed", ".narrowpeak", ".pdb", ".cif", ".mmcif",
    ".mol", ".mol2", ".sdf", ".xyz", ".smi", ".smiles",
    ".py", ".js", ".jsx", ".ts", ".tsx", ".r", ".ipynb", ".sh", ".bash",
    ".sql", ".html", ".htm", ".css", ".svg", ".rmd", ".qmd",
    ".nbk", ".nbook", ".runbook", ".blueprint", ".mtx",
}


def kind_for(name: str, head: bytes = b"") -> str:
    """Extension first, magic bytes second, utf-8 sniff last —
    'binary' means 'no extractor, file-only attachment'."""
    ext = Path(name).suffix.lower()
    if ext == ".pdf" or head.startswith(b"%PDF"):
        return "pdf"
    if ext == ".docx":
        return "docx"
    if ext in _IMAGE_EXTS:
        return "image"
    if ext in _TEXT_EXTS:
        return "text"
    if head and _looks_text(head):
        return "text"
    return "binary"


def _looks_text(head: bytes) -> bool:
    if b"\x00" in head:
        return False
    try:
        head.decode("utf-8")
        return True
    except UnicodeDecodeError:
        return False


def extract(path: Path, kind: str,
            progress: Callable[[int], None] | None = None) -> dict[str, Any]:
    """→ {kind, text, meta}: text is the extracted body (bounded, may
    be None); meta carries format details like image dimensions.
    `progress(0-100)` is invoked by multi-step extractors (pdf pages)
    so the upload stream can report live extraction percentage."""
    try:
        if kind == "pdf":
            return _pdf(path, progress)
        if kind == "docx":
            return _docx(path)
        if kind == "image":
            return _image(path)
        if kind == "text":
            return _text(path)
    except Exception:
        # a malformed file must not fail the upload — it degrades to a
        # file-only attachment the agent can still reach via tools
        pass
    return {"kind": kind, "text": None, "meta": {}}


# -- pdf ---------------------------------------------------------------------


def _pdf(path: Path,
         progress: Callable[[int], None] | None = None) -> dict[str, Any]:
    from pypdf import PdfReader  # lazy — pdf-only need, keeps import cheap

    reader = PdfReader(str(path))
    pages = min(len(reader.pages), 400)
    parts: list[str] = []
    total = 0
    for i in range(pages):
        t = reader.pages[i].extract_text() or ""
        parts.append(t)
        total += len(t)
        if progress:
            progress(round(((i + 1) / pages) * 100))
        if total > MAX_EXTRACT_CHARS:
            break
    text = "\n\n".join(p for p in parts if p).strip()
    return {
        "kind": "pdf",
        "text": text[:MAX_EXTRACT_CHARS] or None,
        "meta": {"pages": len(reader.pages)},
    }


# -- docx --------------------------------------------------------------------


def _docx(path: Path) -> dict[str, Any]:
    """Word files are zip+XML — pull word/document.xml and flatten the
    runs. No dep needed; headers/footnotes stay out (body only)."""
    with zipfile.ZipFile(path) as z:
        xml = z.read("word/document.xml").decode("utf-8", "replace")
    xml = re.sub(r"</w:p>", "\n", xml)          # paragraphs → newlines
    xml = re.sub(r"</w:tr>", "\n", xml)          # table rows → newlines
    xml = re.sub(r"</w:tc>", "\t", xml)          # cells → tabs
    text = unescape(re.sub(r"<[^>]+>", "", xml))
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return {"kind": "docx", "text": text[:MAX_EXTRACT_CHARS] or None,
            "meta": {}}


# -- image -------------------------------------------------------------------


def _image(path: Path) -> dict[str, Any]:
    """No OCR/vision here — just identity (format, dims) as the text
    extract. The raw file still reaches vision models by wire."""
    meta: dict[str, Any] = {"format": None}
    dims = _dims(path)
    if dims:
        meta.update(dims)
    fmt = meta.get("format") or path.suffix.lstrip(".").upper() or "image"
    desc = f"{fmt} image"
    if dims and dims.get("width"):
        desc += f" {dims['width']}×{dims['height']}"
    desc += f", {path.stat().st_size} bytes"
    return {"kind": "image", "text": desc, "meta": meta}


def _dims(path: Path) -> dict[str, Any] | None:
    try:
        data = path.read_bytes()[:4096]
        if data[:8] == b"\x89PNG\r\n\x1a\n":
            w, h = struct.unpack(">II", data[16:24])
            return {"format": "PNG", "width": w, "height": h}
        if data[:6] in (b"GIF87a", b"GIF89a"):
            w, h = struct.unpack("<HH", data[6:10])
            return {"format": "GIF", "width": w, "height": h}
        if data[:2] == b"BM":
            w, h = struct.unpack("<ii", data[18:26])
            return {"format": "BMP", "width": w, "height": h}
        if data[:2] == b"\xff\xd8":
            return _jpeg_dims(path)
        if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            return _webp_dims(data)
        if data[:2] in (b"II", b"MM"):
            return {"format": "TIFF"}
    except Exception:
        return None
    return None


def _jpeg_dims(path: Path) -> dict[str, Any] | None:
    """Scan markers to the first SOF — dims live in its segment."""
    with open(path, "rb") as f:
        f.read(2)
        while True:
            b = f.read(1)
            if not b:
                return None
            if b != b"\xff":
                continue
            marker = f.read(1)
            if not marker or marker in (b"\xd8", b"\xd9", b"\x01"):
                continue
            size = struct.unpack(">H", f.read(2))[0]
            if marker[0] in range(0xC0, 0xC4) or marker[0] in range(0xC5, 0xC8):
                f.read(1)
                h, w = struct.unpack(">HH", f.read(4))
                return {"format": "JPEG", "width": w, "height": h}
            f.seek(size - 2, 1)


def _webp_dims(data: bytes) -> dict[str, Any] | None:
    if data[12:16] == b"VP8X" and len(data) >= 30:
        w = int.from_bytes(data[24:27], "little") + 1
        h = int.from_bytes(data[27:30], "little") + 1
        return {"format": "WebP", "width": w, "height": h}
    if data[12:16] == b"VP8 " and len(data) >= 30:
        i = data.find(b"\x9d\x01\x2a", 20)
        if i > 0:
            w, h = struct.unpack("<HH", data[i + 3:i + 7])
            return {"format": "WebP", "width": w & 0x3FFF,
                    "height": h & 0x3FFF}
    return {"format": "WebP"}


# -- plain text ---------------------------------------------------------------


def _text(path: Path) -> dict[str, Any]:
    raw = path.read_bytes()[: MAX_EXTRACT_CHARS * 2]
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        text = raw.decode("latin-1")
    return {"kind": "text", "text": text[:MAX_EXTRACT_CHARS] or None,
            "meta": {}}
