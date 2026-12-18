# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""MIME bundles — a node's output is never "a string" (NODE_OUTPUTS.md).

`bundle(value)` produces the richest representations the value supports;
renderers pick the best they can display. Detection lives here — node
shims emit `__SORCERY_DISPLAY__ {json}` markers carrying these bundles,
and the viewer registry maps mime → component on the frontend.
"""

from __future__ import annotations

import base64
import json
import os
from typing import Any

MAX_INLINE_BYTES = 64 * 1024     # ≤64KB rides the event stream; bigger → artifact


def bundle(value: Any) -> dict[str, str]:
    """Value → {mime: payload}. Richest first; text/plain always last
    (the floor every viewer supports)."""
    out: dict[str, str] = {}
    if value is None:
        return {"text/plain": "null"}

    # figures first — they own the richest representation
    if hasattr(value, "savefig"):
        try:
            import io
            buf = io.BytesIO()
            value.savefig(buf, format="png", bbox_inches="tight")
            out["image/png"] = base64.b64encode(buf.getvalue()).decode()
        except Exception:
            pass

    if hasattr(value, "_repr_html_"):
        try:
            html = value._repr_html_()          # pandas/rich tables
            if isinstance(html, str) and html:
                out["text/html"] = html
        except Exception:
            pass

    if isinstance(value, (bytes, bytearray)):
        if len(value) <= MAX_INLINE_BYTES:
            out["application/octet-stream"] = base64.b64encode(bytes(value)).decode()
            return out
        return {"text/plain": f"<{len(value)} bytes — too large for inline>"}

    # a value that IS a real file → the path as text (+ the image inline
    # when it fits) — mirrors the wrapper shim's file promotion
    if isinstance(value, (str, os.PathLike)):
        try:
            p = os.path.expanduser(os.fsdecode(value))
        except (TypeError, ValueError):
            p = ""
        if p and os.path.isfile(p):
            out["text/plain"] = p
            m = detect_mime(p)
            if m.startswith("image/"):
                try:
                    if os.path.getsize(p) <= MAX_INLINE_BYTES:
                        with open(p, "rb") as f:
                            out[m] = base64.b64encode(f.read()).decode()
                except OSError:
                    pass
            return out

    try:
        out["application/json"] = json.dumps(value, default=str)
    except (TypeError, ValueError):
        pass

    if isinstance(value, str):
        out.setdefault("text/plain", value)
    else:
        out.setdefault("text/plain", repr(value)[:8192])
    return out


def detect_mime(path_or_name: str) -> str:
    """File extension → mime for artifact refs / viewer hints."""
    import mimetypes
    ext = "." + path_or_name.rsplit(".", 1)[-1].lower() if "." in path_or_name else ""
    custom = {
        ".h5ad": "application/x-anndata",
        ".cool": "application/x-cooler", ".mcool": "application/x-cooler",
        ".pdb": "chemical/x-pdb", ".sdf": "chemical/x-mdl-sdfile",
        ".bam": "application/x-bam", ".sam": "text/x-sam",
        ".vcf": "text/x-vcf", ".bed": "text/x-bed", ".bedpe": "text/x-bedpe",
        ".gtf": "text/x-gtf", ".gff": "text/x-gff",
        ".fasta": "text/x-fasta", ".fa": "text/x-fasta", ".fna": "text/x-fasta",
        ".fastq": "text/x-fastq", ".fq": "text/x-fastq",
        ".bw": "application/x-bigwig", ".bigwig": "application/x-bigwig",
        ".parquet": "application/x-parquet",
        ".runbook": "application/x-sorcery-runbook",
        ".blueprint": "application/x-sorcery-blueprint",
    }
    if ext in custom:
        return custom[ext]
    return mimetypes.guess_type(path_or_name)[0] or "application/octet-stream"


def viewer_hint(mime: str) -> str:
    """mime → registered viewer name ('' = inline)."""
    return {
        "application/x-cooler": "higlass",
        "chemical/x-pdb": "molstar",
        "chemical/x-mdl-sdfile": "molstar",
        "application/x-anndata": "table",
        "application/x-parquet": "table",
        "application/json": "json",
    }.get(mime, "")
