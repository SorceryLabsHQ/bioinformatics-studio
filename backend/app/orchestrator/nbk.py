# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Notebook (.nbk/.nbook) writer for the blueprint Notebook node.

An .nbk/.nbook file is a JSON envelope around a ProseMirror doc — same
shape agent/tools/notebook_ops.py produces. This module only builds
blocks and writes files; it never imports the agent layer.

Write discipline:
  - atomic: tmp + os.replace — a crash never leaves a half doc
  - process-wide per-path lock — parallel loop iterations and two
    separate runs targeting one file serialize
  - conflict: if the file changed since OUR last write (open editor,
    external process), the new content lands in a sibling
    <stem>.conflict-<ts><ext> rather than clobbering
  - replace-once: the supervisor tracks initialized paths per run, so
    'replace' truncates only on the first writer of a run
"""

from __future__ import annotations

import hashlib
import json
import os
import pickle
import re
import threading
import time
from pathlib import Path
from typing import Any

NBK_FORMAT = "sorcery-studio/notebook"

_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()
# path → (mtime_ns, size) of what WE last wrote — conflict detection
_SEEN: dict[str, tuple[int, int]] = {}


def _lock_for(path: Path) -> threading.Lock:
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(str(path), threading.Lock())


def envelope(title: str, content: list[dict]) -> dict:
    return {
        "format": NBK_FORMAT,
        "version": 1,
        "title": title,
        "updated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "doc": {"type": "doc", "content": content},
    }


def heading(text: str, level: int = 2) -> dict:
    return {"type": "heading", "attrs": {"level": level},
            "content": [{"type": "text", "text": text}]}


def para(text: str) -> dict:
    return {"type": "paragraph",
            "content": [{"type": "text", "text": text}]}


def code(text: str, language: str = "") -> dict:
    b: dict[str, Any] = {"type": "codeBlock",
                         "attrs": {"language": language}}
    if text:
        b["content"] = [{"type": "text", "text": text}]
    return b


def image(src: str, alt: str = "") -> dict:
    return {"type": "nbkImage", "attrs": {"src": src, "alt": alt}}


def node_output(node_id: str, title: str,
                snapshot: list[dict]) -> dict:
    """Snapshot-mode nbkNodeOutput — the value is embedded, no live
    link to a run (runs are ephemeral; notebooks outlive them)."""
    return {"type": "nbkNodeOutput",
            "attrs": {"ws": "", "path": "", "node_id": node_id,
                      "title": title, "mode": "snapshot",
                      "snapshot": snapshot}}


_IMG_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".bmp"}

_UNDEF = object()

_MAX_TABLE_COLS = 8
_MAX_TABLE_ROWS = 50
_MAX_CELL = 80

# generic tie-breaker only — the ranking below is driven by the data,
# so a renamed/reshaped payload still picks sensible columns
_NAME_HINT = re.compile(
    r"(^|_)(id|name|title|label|symbol|smiles|formula|type|status|phase|"
    r"score|value|count|date|year)($|_)", re.I)
_SCALAR = (str, int, float, bool)


def _norm(v: Any, depth: int = 0) -> Any:
    """Python value → JSON-shaped value, recursively. Duck-typed, so a
    DataFrame becomes records (columns survive → a real table), an
    ndarray becomes lists, sets become lists — no pandas import needed
    and nothing library-specific is named."""
    if depth > 6:
        return v
    if hasattr(v, "to_dict"):
        try:
            return _norm(v.to_dict(orient="records"), depth + 1)
        except (TypeError, ValueError, AttributeError):
            try:
                return _norm(v.to_dict(), depth + 1)
            except (TypeError, ValueError, AttributeError):
                pass
    if isinstance(v, dict):
        return {str(k): _norm(x, depth + 1) for k, x in v.items()}
    if isinstance(v, (list, tuple, set)):
        return [_norm(x, depth + 1) for x in v]
    if hasattr(v, "tolist"):
        try:
            return _norm(v.tolist(), depth + 1)
        except (TypeError, ValueError, AttributeError):
            pass
    return v


def _decode_pickle(p: Path) -> Any:
    """Pickle is the scripts executor's default wire format for Python
    values — dicts/lists decode fine and belong in the notebook as
    snapshots; anything non-JSON-shaped stays a binary marker."""
    try:
        return json.loads(json.dumps(
            _norm(pickle.loads(p.read_bytes())), default=str))
    except Exception:
        return _UNDEF


def _empty(v: Any) -> bool:
    return v is None or v == "" or v == [] or v == {}


def _kv(v: Any) -> str:
    """One readable fragment for a value nested inside a cell — a
    dict's scalar fields as 'k: v', a list's first items."""
    if _empty(v):
        return "—"
    if isinstance(v, bool):
        return "yes" if v else "no"
    if isinstance(v, _SCALAR):
        return str(v)
    if isinstance(v, dict):
        leaf = ", ".join(
            f"{k}: {_kv(x)}" for k, x in v.items()
            if isinstance(x, _SCALAR) and not _empty(x))
        return leaf if leaf else f"{len(v)} fields"
    if isinstance(v, list):
        if all(isinstance(x, _SCALAR) for x in v):
            s = ", ".join(_kv(x) for x in v[:4])
            return s + (f" +{len(v) - 4}" if len(v) > 4 else "")
        return "; ".join(_short(x) for x in v[:3]) + (
            f" +{len(v) - 3}" if len(v) > 3 else "")
    return "…"


def _short(v: Any) -> str:
    """One element of a nested list in a cell — a record shows its
    scalar VALUES deduped (its keys repeat what the row already
    says), e.g. {xref_id, xref_name, xref_src} → 'aspirin · DailyMed'."""
    if isinstance(v, dict):
        # dedupe the scalar values — but lead with strings (names,
        # ids-as-text); bools/numbers only when nothing else speaks
        strs, rest = [], []
        for x in v.values():
            if isinstance(x, bool):
                rest.append(_kv(x))
            elif isinstance(x, str):
                strs.append(_kv(x))
            elif isinstance(x, _SCALAR):
                rest.append(_kv(x))
        vals = list(dict.fromkeys(strs + rest))
        if not vals:
            return f"{len(v)} fields"
        return " · ".join(vals[:3]) + (" · …" if len(vals) > 3 else "")
    if isinstance(v, list):
        if all(isinstance(x, _SCALAR) for x in v):
            s = ", ".join(_kv(x) for x in v[:4])
            return s + (f" +{len(v) - 4}" if len(v) > 4 else "")
        return f"{len(v)} items"
    return _kv(v)


def _cell_text(v: Any) -> str:
    """One table cell — actual data, never '{key, key}' placeholders
    or raw JSON. Scalars as-is (JSON-encoded strings unpack to their
    real data); lists join their items; dicts show 'key: value' pairs.
    The full value still lives in the raw snapshot when it matters."""
    if _empty(v):
        return "—"
    if isinstance(v, bool):
        s = "yes" if v else "no"
    elif isinstance(v, str) and v.strip()[:1] in "[{":
        try:
            return _cell_text(json.loads(v))
        except (ValueError, TypeError):
            s = v
    elif isinstance(v, _SCALAR):
        s = str(v)
    elif isinstance(v, dict):
        parts = [f"{k}: {_kv(x)}" for k, x in v.items() if not _empty(x)]
        s = " · ".join(parts[:4])
        if len(parts) > 4:
            s += f" · +{len(parts) - 4}"
        s = s or f"{len(v)} fields"
    elif isinstance(v, list):
        if all(isinstance(x, _SCALAR) for x in v):
            s = ", ".join(_kv(x) for x in v[:4]) + (
                f" (+{len(v) - 4})" if len(v) > 4 else "")
        else:
            s = "; ".join(_short(x) for x in v[:3]) + (
                f" +{len(v) - 3}…" if len(v) > 3 else "")
    else:
        s = str(v)
    s = s.replace("|", "\\|").replace("\n", " ")
    return s if len(s) <= _MAX_CELL else s[:_MAX_CELL - 1] + "…"


def _table_node(rows: list[list[str]]) -> dict:
    def cell(kind: str, text: str) -> dict:
        para: dict[str, Any] = {"type": "paragraph"}
        if text:
            para["content"] = [{"type": "text", "text": text}]
        return {"type": kind, "content": [para]}
    return {"type": "table", "content": [
        {"type": "tableRow",
         "content": [cell("tableHeader" if i == 0 else "tableCell", c)
                     for c in row]}
        for i, row in enumerate(rows)]}


def _col_score(key: str, recs: list[dict]) -> float:
    """How much a column tells a reader, from the data alone (<0 =
    carries nothing). Filled, short, scalar and varying across rows
    scores high; empty, nested, wide or constant scores low."""
    vals = [r.get(key) for r in recs]
    present = [v for v in vals if not _empty(v)]
    if not present:
        return -1.0
    fill = len(present) / len(vals)
    scalars = [v for v in present if isinstance(v, _SCALAR)]
    scalar = len(scalars) / len(present)
    keys = {json.dumps(v, sort_keys=True, default=str) for v in present}
    distinct = len(keys) / len(present)
    score = fill * scalar * (0.5 + 0.5 * distinct)
    if len(vals) > 1 and len(keys) == 1:
        score *= 0.4          # same value in every row — no signal
    if scalars and sum(len(str(v)) for v in scalars) / len(scalars) > 60:
        score *= 0.5          # prose blobs read badly in a grid cell
    if _NAME_HINT.search(key):
        score += 0.25
    return score


def _records_table(recs: list[dict], node_id: str, label: str) -> list[dict]:
    """list-of-dicts → a readable table + (only when the digest dropped
    data) the full records as a raw snapshot, so nothing is lost when
    the payload is wider than a screen."""
    shown = recs[:_MAX_TABLE_ROWS]
    keys: list[str] = []
    for r in shown:
        for k in r:
            if k not in keys:
                keys.append(k)
    scored = sorted(((_col_score(k, shown), i, k)
                     for i, k in enumerate(keys)), key=lambda t: (-t[0], t[1]))
    live = [t for t in scored if t[0] >= 0]
    # top-scored columns only, most-informative first — a wide record
    # (a ChEMBL molecule carries ~30 fields) would render as an
    # unreadable wall; the rest are named in the note and live whole
    # in the snapshot below
    picked = [k for _, _, k in live[:_MAX_TABLE_COLS]]
    hidden = [k for _, _, k in live[_MAX_TABLE_COLS:]]
    rows = [[_cell_text(k) for k in picked]]
    rows += [[_cell_text(r.get(k)) for k in picked] for r in shown]
    out = [_table_node(rows)]
    notes = []
    if len(recs) > _MAX_TABLE_ROWS:
        notes.append(f"{len(recs) - _MAX_TABLE_ROWS} more rows")
    empty_cols = [k for _, _, k in scored if k not in picked + hidden]
    if hidden:
        names = ", ".join(hidden[:8]) + (
            "…" if len(hidden) > 8 else "")
        notes.append(f"{len(hidden)} fields hidden: {names}")
    if empty_cols:
        names = ", ".join(empty_cols[:8]) + (
            "…" if len(empty_cols) > 8 else "")
        notes.append(f"{len(empty_cols)} empty fields hidden: {names}")
    if notes:
        out.append(para("_" + " · ".join(notes)
                        + " — full records below_"))
        out.append(node_output(
            node_id, f"{label} — all fields",
            [{"port": label, "dtype": "records",
              "bytes": len(json.dumps(recs, default=str)), "value": recs}]))
    return out


def _matrix_table(rows: list[list]) -> list[dict]:
    """list-of-lists (a matrix) → a table with generic column names."""
    shown = rows[:_MAX_TABLE_ROWS]
    width = max((len(r) for r in shown), default=0)
    grid = [[f"col{i + 1}" for i in range(width)]]
    grid += [[_cell_text(v) for v in r] for r in shown]
    out = [_table_node(grid)]
    if len(rows) > _MAX_TABLE_ROWS:
        out.append(para(f"_{len(rows) - _MAX_TABLE_ROWS} more rows_"))
    return out


def _keyed_records_table(body: dict, node_id: str, label: str) -> list[dict] | None:
    """{key: {record}, …} — the keyed-by-id API shape — merges into
    ONE table with the outer key as the first column. Only when every
    value is a record-like dict of scalar/list values; anything deeper
    falls back to the recursive per-key walk."""
    if len(body) < 2 or not all(isinstance(v, dict) and v
                               for v in body.values()):
        return None
    for v in body.values():
        if any(not (isinstance(x, _SCALAR) or _empty(x)
                    or (isinstance(x, list) and
                        all(isinstance(y, _SCALAR) for y in x)))
               for x in v.values()):
            return None  # a nested structure — per-key walk is clearer
    recs = [{"key": k, **v} for k, v in body.items()]
    return _records_table(recs, node_id, label)


def _value_blocks(body: Any, node_id: str, port: str) -> list[dict]:
    """A decoded artifact → readable blocks. Walks any JSON shape:
    {key: [records]} → table, {id: {record}} → one keyed table,
    matrices → a col-grid, scalars → one code block. Nothing here
    names a specific API's fields."""
    if isinstance(body, list):
        if body and all(isinstance(x, dict) for x in body):
            return _records_table(body, node_id, port)
        if body and all(isinstance(x, list) for x in body):
            return _matrix_table(body)
        return [code(json.dumps(body, ensure_ascii=False, default=str))]
    if _empty(body):
        return [para("_empty result_")]
    if isinstance(body, dict):
        keyed = _keyed_records_table(body, node_id, port)
        if keyed is not None:
            return keyed
        out: list[dict] = []
        scalars: dict[str, Any] = {}
        for k, v in body.items():
            if isinstance(v, list) and v and all(
                    isinstance(x, dict) for x in v):
                out.append(heading(str(k), 4))
                out.extend(_records_table(v, node_id, str(k)))
            elif isinstance(v, dict) and v:
                inner = _value_blocks(v, node_id, str(k))
                out.append(heading(str(k), 4))
                out.extend(inner if any(
                    isinstance(x, (list, dict)) and not _empty(x)
                    for x in v.values()) else [_table_node(
                        [["field", "value"]] +
                        [[_cell_text(k2), _cell_text(v2)]
                         for k2, v2 in list(v.items())[:_MAX_TABLE_ROWS]
                         if not _empty(v2)])])
            else:
                scalars[k] = v
        if scalars:
            out.append(code(json.dumps(scalars, ensure_ascii=False,
                                       default=str)))
        return out
    return [code(json.dumps(body, ensure_ascii=False, default=str))]


def blocks_for_capture(
    label: str, node_id: str, scope: str,
    arts: list[dict[str, Any]], *, max_block_bytes: int,
    assets_dir: Path | None = None, ws_root: Path | None = None,
) -> list[dict]:
    """One captured node's outputs → nbk blocks. `arts` are artifact
    rows; JSON bodies become snapshot blocks, image files are copied
    into assets_dir and referenced workspace-relative."""
    out: list[dict] = []
    cap_label = label or node_id
    if scope:
        cap_label = f"{cap_label}  ({scope})"
    out.append(heading(cap_label, 3))
    if not arts:
        out.append(para("_no output captured — the node produced no "
                        "artifacts (failed, skipped, or not run)_"))
        return out
    for a in arts:
        port = a.get("port_id") or "out"
        p = Path(str(a.get("path") or ""))
        size = int(a.get("bytes") or 0)
        ext = p.suffix.lower()
        if ext in _IMG_EXTS and p.exists() and assets_dir is not None:
            digest = hashlib.sha256(p.read_bytes()).hexdigest()[:16]
            dest = assets_dir / f"{digest}{ext}"
            if not dest.exists():
                assets_dir.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(p.read_bytes())
            try:
                src = str(dest.relative_to(ws_root)) if ws_root \
                    else dest.name
            except ValueError:
                src = dest.name
            out.append(image(src, f"{node_id}.{port}"))
            continue
        body: Any = None
        try:
            if size <= max_block_bytes:
                body = json.loads(p.read_text(encoding="utf-8"))
            else:
                out.append(para(
                    f"_{port}: {size:,} bytes — truncated from the "
                    f"notebook (artifact {a.get('id', '')})_"))
                continue
        except (OSError, ValueError):
            # the cap applies to pickle too — _decode_pickle reads the
            # whole file, so an oversized binary must not reach it
            body = _decode_pickle(p) if size <= max_block_bytes else _UNDEF
            if body is _UNDEF:
                out.append(para(f"_{port}: binary artifact "
                                f"({size:,} bytes)_"))
                continue
        if isinstance(body, (str, int, float, bool)) or body is None:
            out.append(code("" if body is None else str(body)))
        else:
            out.extend(_value_blocks(body, node_id, port))
    return out


def _load_doc(path: Path, title: str) -> dict:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and isinstance(
                raw.get("doc"), dict) \
                and isinstance(raw["doc"].get("content"), list):
            return raw
    except (OSError, ValueError):
        pass
    return envelope(title, [])


def write_blocks(path: Path, blocks: list[dict], *, title: str,
                 fresh: bool) -> Path:
    """Append `blocks` under the per-path lock. `fresh` = rebuild the
    doc from scratch (replace-once semantics). Returns the path that
    was actually written — a conflict sibling when the file changed
    underneath us."""
    path.parent.mkdir(parents=True, exist_ok=True)
    key = str(path)
    with _lock_for(path):
        changed_externally = False
        if path.exists():
            st = path.stat()
            prev = _SEEN.get(key)
            changed_externally = (
                prev is not None
                and prev != (st.st_mtime_ns, st.st_size))
        doc = envelope(title, []) if fresh else _load_doc(path, title)
        if title and not doc.get("title"):
            doc["title"] = title
        doc["doc"]["content"].extend(blocks)
        doc["updated"] = time.strftime("%Y-%m-%dT%H:%M:%SZ",
                                       time.gmtime())
        target = path
        if changed_externally:
            ts = time.strftime("%Y%m%d_%H%M%S", time.gmtime())
            target = path.with_name(
                f"{path.stem}.conflict-{ts}{path.suffix}")
            doc = envelope(title, [])
            doc["doc"]["content"].extend(blocks)
        tmp = target.with_name(target.name + ".tmp")
        tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=1),
                       encoding="utf-8")
        os.replace(tmp, target)
        st = target.stat()
        _SEEN[str(target)] = (st.st_mtime_ns, st.st_size)
        return target
