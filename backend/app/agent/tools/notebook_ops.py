# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""notebook_op — structured edits to `.nbk`/`.nbook` notebook documents.

An .nbk/.nbook file is a JSON envelope around a TipTap/ProseMirror doc:

    {"format": "sorcery-studio/notebook", "version": 1, "title": ...,
     "updated": ..., "doc": {"type": "doc", "content": [nodes]}}

The model never hand-writes that shape — ops take markdown (which the
model already produces) or a simplified block list, and this module owns
the ProseMirror node construction: headings, paragraphs, lists, code
fences, quotes, rules, GFM tables, and bold/italic/code inline marks.
Custom blocks (datasheet, nbkStructure, nbkImage, nbkHiglass,
nbkNodeOutput) are never regenerated — doc-level ops append/replace
around them, so agent edits can't silently wipe an embedded viewer.

Writes go through FileService like file_op (atomic, etag, review
snapshot) and the fs watcher carries the change to open editors.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .base import ToolContext, ToolError, err, ok, open_file, register, require, ws_id

NBK_FORMAT = "sorcery-studio/notebook"

# ingest caps the same way the recorder does — past this a block shows
# a truncation note rather than a wall of cells
_INGEST_MAX_BYTES = 512 * 1024


# -- markdown -> TipTap nodes --------------------------------------------------
# the schema is StarterKit + tables: bold/italic/strike/code/link marks,
# headings, lists, tasks, quotes, fences, rules, GFM tables

_INLINE = re.compile(
    r"(\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|\*[^*\n]+\*|`[^`\n]+`|"
    r"\[[^\]\n]+\]\([^)\n]+\))")

_LINK = re.compile(r"^\[([^\]]+)\]\(([^)\s]+)\)$")


def _inline(text: str) -> list[dict[str, Any]]:
    """Inline marks: **bold**, *italic*, `code`, ~~strike~~, [text](url).
    Bare text passes through."""
    out: list[dict[str, Any]] = []
    for part in _INLINE.split(text):
        if not part:
            continue
        marks = None
        if part.startswith("**") and part.endswith("**") and len(part) > 4:
            part, marks = part[2:-2], [{"type": "bold"}]
        elif part.startswith("__") and part.endswith("__") and len(part) > 4:
            part, marks = part[2:-2], [{"type": "bold"}]
        elif part.startswith("~~") and part.endswith("~~") and len(part) > 4:
            part, marks = part[2:-2], [{"type": "strike"}]
        elif part.startswith("`") and part.endswith("`") and len(part) > 2:
            part, marks = part[1:-1], [{"type": "code"}]
        elif part.startswith("*") and part.endswith("*") and len(part) > 2:
            part, marks = part[1:-1], [{"type": "italic"}]
        else:
            lm = _LINK.match(part)
            if lm:
                part = lm.group(1)
                marks = [{"type": "link",
                          "attrs": {"href": lm.group(2)}}]
        node: dict[str, Any] = {"type": "text", "text": part}
        if marks:
            node["marks"] = marks
        out.append(node)
    return out


_TABLE_SEP = re.compile(r"^\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?$")


def _split_row(line: str) -> list[str]:
    """One GFM table row -> cell strings. Leading/trailing pipes are
    optional; `\\|` inside a cell stays a literal pipe."""
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|") and not s.endswith("\\|"):
        s = s[:-1]
    return [c.strip().replace("\\|", "|")
            for c in re.split(r"(?<!\\)\|", s)]


def _is_table_start(lines: list[str], i: int) -> bool:
    """A header row with pipes directly above a |---|---| separator
    with the same number of cells (GFM) — so `a | b` over a bare `---`
    rule stays a paragraph + rule."""
    return (i + 1 < len(lines) and "|" in lines[i]
            and bool(_TABLE_SEP.match(lines[i + 1].strip()))
            and len(_split_row(lines[i + 1])) == len(_split_row(lines[i])))


def _table_node(rows: list[list[str]]) -> dict[str, Any]:
    """Rows (header first) -> ProseMirror table. Ragged rows are padded
    or trimmed to the header width so the grid stays rectangular."""
    width = len(rows[0])

    def cell(kind: str, text: str) -> dict[str, Any]:
        para: dict[str, Any] = {"type": "paragraph"}
        if text:
            para["content"] = _inline(text)
        return {"type": kind, "content": [para]}

    out = []
    for r, cells in enumerate(rows):
        cells = (cells + [""] * width)[:width]
        out.append({
            "type": "tableRow",
            "content": [cell("tableHeader" if r == 0 else "tableCell", c)
                        for c in cells],
        })
    return {"type": "table", "content": out}


_SEP_CELL = re.compile(r"^\s*:?-{3,}:?\s*$")


def _recover_table(md: str) -> dict[str, Any] | None:
    """Rebuild a table from ONE collapsed line — what notebooks written
    before table support hold: the old converter joined the rows with
    spaces, giving `| a | b | |---|---| | 1 | 2 |`. The separator gives
    the column count n; cells then come in groups of n plus one
    whitespace boundary token between rows. Anything that doesn't fit
    that layout exactly (stray pipes, ragged rows) returns None — a
    guess would scramble the data, so it stays text."""
    s = md.strip()
    if not (s.startswith("|") and s.endswith("|")):
        return None
    toks = re.split(r"(?<!\\)\|", s)[1:-1]
    first = next((i for i, t in enumerate(toks) if _SEP_CELL.match(t)), None)
    if first is None:
        return None
    n = 0
    while first + n < len(toks) and _SEP_CELL.match(toks[first + n]):
        n += 1
    if first != n + 1 or (len(toks) + 1) % (n + 1):
        return None
    rows: list[list[str]] = []
    for g in range((len(toks) + 1) // (n + 1)):
        base = g * (n + 1)
        if base + n < len(toks) and toks[base + n].strip():
            return None  # the token between rows must be blank
        if g != 1:  # group 1 is the separator row
            rows.append([t.strip().replace("\\|", "|")
                         for t in toks[base:base + n]])
    return _table_node(rows)


def recover_collapsed_tables(
        nodes: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int]:
    """Replace paragraphs that are collapsed one-line tables with real
    table nodes. Returns (nodes, how many were rebuilt)."""
    out: list[dict[str, Any]] = []
    fixed = 0
    for n in nodes:
        t = (_recover_table(_text_md(n))
             if n.get("type") == "paragraph" else None)
        out.append(t or n)
        fixed += t is not None
    return out, fixed


def _is_special(line: str) -> bool:
    s = line.strip()
    return bool(
        s.startswith("```")
        or s.startswith(">")
        or re.match(r"^#{1,6}\s", s)
        or re.match(r"^[-*+]\s", s)
        or re.match(r"^\d+[.)]\s", s)
        or re.fullmatch(r"([-*_])(\s*\1){2,}", s)
    )


def _list_item(text: str) -> dict[str, Any]:
    return {
        "type": "listItem",
        "content": [{"type": "paragraph", "content": _inline(text)}],
    }


def md_to_nodes(md: str) -> list[dict[str, Any]]:
    """Markdown subset -> ProseMirror block nodes. Paragraphs join
    soft-wrapped lines; blank lines separate blocks."""
    nodes: list[dict[str, Any]] = []
    lines = md.split("\n")
    i = 0
    while i < len(lines):
        s = lines[i].strip()
        if not s:
            i += 1
            continue

        if s.startswith("```"):
            lang, buf = s[3:].strip(), []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                buf.append(lines[i])
                i += 1
            i += 1  # closing fence (or EOF)
            node: dict[str, Any] = {
                "type": "codeBlock",
                "content": [{"type": "text", "text": "\n".join(buf)}],
            }
            if lang:
                node["attrs"] = {"language": lang}
            nodes.append(node)
            continue

        m = re.match(r"^(#{1,6})\s+(.*)$", s)
        if m:
            nodes.append({
                "type": "heading",
                "attrs": {"level": len(m.group(1))},
                "content": _inline(m.group(2).strip()),
            })
            i += 1
            continue

        if re.fullmatch(r"([-*_])(\s*\1){2,}", s):
            nodes.append({"type": "horizontalRule"})
            i += 1
            continue

        # task list before bullets — '- [ ]' also matches the bullet
        # pattern and would silently lose the checkbox
        if re.match(r"^[-*+]\s+\[[ xX]\]\s", s):
            items = []
            while i < len(lines):
                tm = re.match(r"^\s*[-*+]\s+\[([ xX])\]\s+(.*)$", lines[i])
                if not tm:
                    break
                items.append({
                    "type": "taskItem",
                    "attrs": {"checked": tm.group(1).lower() == "x"},
                    "content": [{"type": "paragraph",
                                 "content": _inline(tm.group(2).strip())}],
                })
                i += 1
            nodes.append({"type": "taskList", "content": items})
            continue

        if re.match(r"^[-*+]\s", s):
            items = []
            while i < len(lines) and re.match(r"^\s*[-*+]\s", lines[i]):
                items.append(_list_item(re.sub(r"^\s*[-*+]\s+", "", lines[i])))
                i += 1
            nodes.append({"type": "bulletList", "content": items})
            continue

        if re.match(r"^\d+[.)]\s", s):
            items = []
            while i < len(lines) and re.match(r"^\s*\d+[.)]\s", lines[i]):
                items.append(_list_item(re.sub(r"^\s*\d+[.)]\s+", "", lines[i])))
                i += 1
            nodes.append({"type": "orderedList", "content": items})
            continue

        if s.startswith(">"):
            buf = []
            while i < len(lines) and lines[i].strip().startswith(">"):
                buf.append(lines[i].strip()[1:].lstrip())
                i += 1
            nodes.append({
                "type": "blockquote",
                "content": [{
                    "type": "paragraph",
                    "content": _inline(" ".join(buf)),
                }],
            })
            continue

        if _is_table_start(lines, i):
            rows = [_split_row(lines[i])]
            i += 2  # header + separator
            while i < len(lines) and lines[i].strip() and "|" in lines[i]:
                rows.append(_split_row(lines[i]))
                i += 1
            nodes.append(_table_node(rows))
            continue

        # paragraph — absorb following soft-wrapped lines
        buf = [s]
        i += 1
        while (i < len(lines) and lines[i].strip()
               and not _is_special(lines[i])
               and not _is_table_start(lines, i)):
            buf.append(lines[i].strip())
            i += 1
        nodes.append({"type": "paragraph", "content": _inline(" ".join(buf))})

    return nodes


# -- custom block specs ---------------------------------------------------------
# payload.block (or a {"block": {...}} entry inside payload.blocks): the
# model names a kind + plain args; this module builds the ProseMirror
# node — the same shapes the / menu creates in extensions.ts, so an
# agent-inserted block renders identically to a user-inserted one. File
# srcs arrive workspace-relative and are stored notebook-relative
# ('/x' = workspace root), matching the editor's relativize().

_CALC_IDS = ("dilution", "molarity", "serial", "mastermix", "od", "tm",
             "convert")
_BUFFER_RECIPES = ("pbs1x", "pbs10x", "tae50x", "tbe10x", "tbs1x", "tbst",
                   "te", "tris1m", "edta05", "lb", "soc", "sdspage10x",
                   "transfer10x", "loading6x")

_KIND_ALIASES = {
    "image": "image", "nbkimage": "image",
    "structure": "structure", "nbkstructure": "structure",
    "file_table": "filetable", "filetable": "filetable",
    "table_file": "filetable",
    "query": "query", "sql": "query", "queryblock": "query",
    "db_import": "dbimport", "dbimport": "dbimport",
    "datasheet": "datasheet",
    "calc": "calc", "calcblock": "calc",
    "buffer": "buffer", "bufferblock": "buffer",
    "timer": "timer", "timerblock": "timer",
    "sequence": "sequence", "sequenceblock": "sequence",
    "higlass": "higlass", "nbkhiglass": "higlass",
    "entity": "entity", "entitychip": "entity",
    "columns": "columns", "nbkcolumns": "columns",
    "node_output": "nodeoutput", "nodeoutput": "nodeoutput",
    "nbknodeoutput": "nodeoutput",
}

_BLOCK_KINDS = ("image", "structure", "filetable", "query", "dbimport",
                "datasheet", "calc", "buffer", "timer", "sequence",
                "higlass", "entity", "columns", "nodeoutput")


def _rel_src(nb_dir: str, p: Any) -> str:
    """workspace-relative path -> notebook-relative src ('/x' = ws root)."""
    s = str(p or "").strip().lstrip("/")
    if nb_dir and s.startswith(nb_dir + "/"):
        return s[len(nb_dir) + 1:]
    return f"/{s}" if nb_dir else s


def _spec_kind(spec: dict[str, Any]) -> str:
    raw = str(spec.get("kind") or spec.get("type") or "")
    kind = _KIND_ALIASES.get(raw.lower().replace("-", "_"))
    if not kind:
        raise ToolError(
            "bad_args", f"unknown block kind '{raw}' — kinds: "
            + ", ".join(_BLOCK_KINDS))
    return kind


def _req(spec: dict[str, Any], kind: str, *keys: str) -> Any:
    for k in keys:
        v = spec.get(k)
        if v not in (None, "", [], {}):
            return v
    raise ToolError(
        "bad_args", f"block '{kind}' needs {'/'.join(keys)}")


def _datasheet_node(spec: dict[str, Any]) -> dict[str, Any]:
    cols_in = spec.get("columns") or []
    rows_in = spec.get("rows") or []
    cols = []
    for c in cols_in:
        if isinstance(c, dict):
            t = str(c.get("type") or "text")
            cols.append({"title": str(c.get("title") or ""),
                         "type": t if t in ("text", "number") else "text"})
        else:
            cols.append({"title": str(c), "type": "text"})
    width = len(cols) or (max((len(r) for r in rows_in
                               if isinstance(r, list)), default=0)) or 1
    if not cols:
        cols = [{"title": "", "type": "text"} for _ in range(width)]
    rows = []
    for r in rows_in:
        r = r if isinstance(r, list) else [r]
        rows.append([str(c) for c in (list(r) + [""] * width)[:width]])
    if not rows:
        rows = [[""] * width for _ in range(2)]
    return {"type": "datasheet", "attrs": {"columns": cols, "rows": rows}}


def _block_nodes(spec: Any, nb_dir: str, ws: str) -> list[dict[str, Any]]:
    """One {kind, ...args} spec -> PM node(s), same attrs as the
    frontend's slash menu."""
    if not isinstance(spec, dict):
        raise ToolError("bad_args", "block spec must be an object")
    kind = _spec_kind(spec)

    if kind == "image":
        src = _rel_src(nb_dir, _req(spec, kind, "src"))
        return [{"type": "nbkImage",
                 "attrs": {"src": src, "alt": str(spec.get("alt") or "")}}]

    if kind == "structure":
        src, pdb = spec.get("src"), spec.get("pdb_id") or spec.get("pdb")
        if not src and not pdb:
            raise ToolError(
                "bad_args", "block 'structure' needs src or pdb_id")
        return [{"type": "nbkStructure",
                 "attrs": {"src": _rel_src(nb_dir, src) if src else "",
                           "pdb_id": str(pdb or ""),
                           "spec": None, "view_state": None,
                           "locked": True}}]

    if kind == "filetable":
        return [{"type": "fileTable",
                 "attrs": {"src": _rel_src(
                     nb_dir, _req(spec, kind, "src", "path", "file")),
                     "mode": "live", "snapshot": None}}]

    if kind == "query":
        sources = spec.get("sources") or []
        if isinstance(sources, str):
            sources = [sources]
        return [{"type": "queryBlock",
                 "attrs": {"sql": str(_req(spec, kind, "sql")),
                           "sources": [_rel_src(nb_dir, s)
                                       for s in sources],
                           "mode": "live", "snapshot": None}}]

    if kind == "dbimport":
        srcs = []
        for s in (_req(spec, kind, "sources")):
            if isinstance(s, dict):
                srcs.append({"path": _rel_src(nb_dir, s.get("path")),
                             **({"table": str(s["table"])}
                                if s.get("table") else {})})
            else:
                srcs.append({"path": _rel_src(nb_dir, s)})
        return [{"type": "dbImport",
                 "attrs": {"db_path": str(spec.get("db_path") or ""),
                           "sources": srcs, "summary": None}}]

    if kind == "datasheet":
        return [_datasheet_node(spec)]

    if kind == "calc":
        cid = str(_req(spec, kind, "calc", "id")).lower()
        if cid not in _CALC_IDS:
            raise ToolError(
                "bad_args", f"unknown calc '{cid}' — "
                + ", ".join(_CALC_IDS))
        return [{"type": "calcBlock",
                 "attrs": {"calc": cid,
                           "inputs": spec.get("inputs") or {}}}]

    if kind == "buffer":
        recipe = str(spec.get("recipe") or "pbs1x")
        if recipe not in _BUFFER_RECIPES:
            raise ToolError(
                "bad_args", f"unknown buffer recipe '{recipe}' — "
                + ", ".join(_BUFFER_RECIPES))
        return [{"type": "bufferBlock",
                 "attrs": {"recipe": recipe,
                           "volMl": str(spec.get("vol_ml")
                                        or spec.get("volMl") or "500")}}]

    if kind == "timer":
        sec = spec.get("seconds") or spec.get("totalSec")
        if sec is None and spec.get("minutes") is not None:
            sec = float(spec["minutes"]) * 60
        try:
            sec = max(1, int(sec if sec is not None else 600))
        except (TypeError, ValueError):
            raise ToolError(
                "bad_args", "block 'timer' needs minutes/seconds")
        return [{"type": "timerBlock",
                 "attrs": {"label": str(spec.get("label") or ""),
                           "totalSec": sec, "remaining": sec,
                           "startedAt": 0}}]

    if kind == "sequence":
        return [{"type": "sequenceBlock",
                 "attrs": {"src": _rel_src(
                     nb_dir, _req(spec, kind, "src", "path", "file")),
                     "rec": int(spec.get("rec") or 0)}}]

    if kind == "higlass":
        return [{"type": "nbkHiglass",
                 "attrs": {"viewconf": _req(spec, kind, "viewconf"),
                           "view_state": None, "locked": True}}]

    if kind == "entity":
        # entityChip is inline — it has to live inside a paragraph
        return [{"type": "paragraph",
                 "content": [
                     {"type": "entityChip",
                      "attrs": {"src": _rel_src(
                          nb_dir, _req(spec, kind, "src", "path"))}},
                     {"type": "text", "text": " "}]}]

    if kind == "columns":
        cols = _req(spec, kind, "columns")
        if not isinstance(cols, list) or not (2 <= len(cols) <= 4):
            raise ToolError(
                "bad_args", "block 'columns' needs 2–4 columns")
        out_cols = []
        for c in cols:
            if isinstance(c, str):
                body = md_to_nodes(c)
            elif isinstance(c, list):
                body = _normalize_blocks(c, nb_dir, ws)
            else:
                raise ToolError(
                    "bad_args", "columns[] entries are markdown text "
                    "or a node list")
            out_cols.append({"type": "nbkColumn",
                             "content": body or [{"type": "paragraph"}]})
        return [{"type": "nbkColumns", "content": out_cols}]

    if kind == "nodeoutput":
        # live link to a runbook node's latest run output — path is
        # workspace-relative (the viewer resolves it via the runs API,
        # not the notebook dir)
        return [{"type": "nbkNodeOutput",
                 "attrs": {"ws": str(spec.get("ws") or ws),
                           "path": str(_req(spec, kind, "path",
                                            "runbook")),
                           "node_id": str(_req(spec, kind, "node_id",
                                               "node")),
                           "title": str(spec.get("title") or ""),
                           "mode": "live", "snapshot": None,
                           "locked": True}}]

    raise ToolError("bad_args", f"unhandled block kind '{kind}'")


def _normalize_blocks(blocks: Any, nb_dir: str = "",
                      ws: str = "") -> list[dict[str, Any]]:
    """Accept raw PM nodes and {kind,...} block specs; tolerate the
    invented {'type':'text', 'content': 'str'} shape by treating it as
    a plain paragraph — that's the shape models guess when they
    haven't read the file."""
    if not isinstance(blocks, list):
        raise ToolError("bad_args", "payload.blocks must be a list of nodes")
    out = []
    for i, b in enumerate(blocks):
        if isinstance(b, dict) and isinstance(b.get("block"), dict):
            out.extend(_block_nodes(b["block"], nb_dir, ws))
            continue
        if (isinstance(b, dict) and "attrs" not in b
                and "content" not in b
                and str(b.get("kind") or b.get("type") or "")
                .lower().replace("-", "_") in _KIND_ALIASES):
            # {type: "structure", src: ...} — the model's natural guess
            # for a custom block; raw PM nodes carry attrs, specs don't
            out.extend(_block_nodes(b, nb_dir, ws))
            continue
        if not isinstance(b, dict) or not isinstance(b.get("type"), str):
            raise ToolError(
                "bad_args", f"blocks[{i}] needs {type: str} — or send "
                "payload.markdown instead")
        if b["type"] == "text" and isinstance(b.get("content"), str):
            b = {"type": "paragraph", "content": _inline(b["content"])}
        out.append(b)
    return out


def _payload_nodes(args: dict[str, Any]) -> list[dict[str, Any]]:
    payload = args.get("payload") or {}
    path = str(args.get("path") or "")
    nb_dir = path.rsplit("/", 1)[0] if "/" in path else ""
    ws = ws_of(args)
    # a bare-string payload is the markdown body — dispatch stashes it
    # under _payload_raw before reaching here
    md = payload.get("markdown", payload.get("content"))
    if not isinstance(md, str) and isinstance(args.get("_payload_raw"), str):
        md = args["_payload_raw"]
    if isinstance(md, str):
        return md_to_nodes(md)
    if payload.get("block") is not None:
        return _block_nodes(payload["block"], nb_dir, ws)
    if payload.get("blocks") is not None:
        return _normalize_blocks(payload["blocks"], nb_dir, ws)
    raise ToolError(
        "bad_args",
        "needs payload.markdown (text), payload.block (kind spec), or "
        "payload.blocks (node list)")


# -- document load/save ---------------------------------------------------------


def _resolve(ctx: ToolContext, args: dict[str, Any]):
    files = require(ctx, "files", "file service")
    ws, path = ws_id(ctx, args.get("ws")), args.get("path")
    if not ws or not path:
        raise ToolError("bad_args", "notebook_op needs {ws, path}")
    try:
        return files, files.resolve(str(ws), str(path))
    except Exception as e:
        raise ToolError("bad_path", f"can't resolve {ws}:{path} — {e}")


def _load(ctx: ToolContext, args: dict[str, Any], create_ok: bool):
    """Read the envelope; missing file + create_ok -> a fresh envelope
    (append/create can birth a notebook). A file that exists but isn't
    a notebook is a hard no — never clobber unknown JSON."""
    files, abs_path = _resolve(ctx, args)
    path = str(args.get("path"))
    try:
        doc = files.read(abs_path)
    except Exception as e:
        # a fresh envelope is only safe when the file is genuinely
        # absent — an unreadable/broken existing file must never be
        # silently replaced by an empty notebook
        exists = False
        try:
            exists = bool(files.exists(abs_path))
        except Exception:
            exists = True   # can't tell — refuse rather than clobber
        if not create_ok or exists:
            raise ToolError("not_found", f"can't read {ws_of(args)}:{path} — {e}")
        env = _envelope(path, [])
        return files, abs_path, env, None
    try:
        raw = json.loads(doc["content"])
    except (json.JSONDecodeError, TypeError) as e:
        raise ToolError("not_notebook", f"{path} isn't a notebook document — {e}")
    if isinstance(raw, dict) and (
        raw.get("format") == NBK_FORMAT
        or (isinstance(raw.get("doc"), dict) and raw["doc"].get("type") == "doc")
        or raw.get("type") == "doc"
    ):
        env = raw if isinstance(raw.get("doc"), dict) else {
            "format": NBK_FORMAT, "version": 1,
            "title": path.split("/")[-1], "doc": raw,
        }
        env["doc"].setdefault("type", "doc")
        env["doc"].setdefault("content", [])
        return files, abs_path, env, doc.get("etag")
    raise ToolError(
        "not_notebook",
        f"{path} isn't a notebook document — refusing to rewrite it")


def ws_of(args: dict[str, Any]) -> str:
    return str(args.get("ws") or "")


def _index_arg(args: dict[str, Any]) -> Any:
    """index lives at top level for most models; payload.index is the
    documented fallback. Digit strings ('6') coerce — int args arrive
    as strings often enough to matter."""
    v = args.get("index")
    if v is None:
        p = args.get("payload")
        v = p.get("index") if isinstance(p, dict) else None
    if isinstance(v, str) and v.lstrip("-").isdigit():
        v = int(v)
    return v


def _envelope(path: str, content: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "format": NBK_FORMAT,
        "version": 1,
        "title": path.split("/")[-1],
        "doc": {"type": "doc", "content": content},
    }


def _save(ctx: ToolContext, args: dict[str, Any], files, abs_path: str,
          env: dict[str, Any], etag: str | None):
    env["updated"] = datetime.now(timezone.utc).isoformat()
    from .. import review as _review
    if _review.snapshot_before_write(
            ctx.store, ctx.session_id, ws_id(ctx, args.get("ws")),
            str(args.get("path")), files):
        _review.notify_review(ctx.bus, ctx.session_id, ctx.user_id)
    st = files.write(
        abs_path, json.dumps(env, indent=2).encode(),
        etag=args.get("etag") or etag)
    return st


# -- read digest ---------------------------------------------------------------

# custom blocks the editor renders — the model sees a marker, never
# their (possibly huge) attrs
_CUSTOM = {"datasheet", "fileTable", "nbkStructure", "nbkImage",
           "nbkHiglass", "nbkNodeOutput", "queryBlock", "dbImport",
           "calcBlock", "bufferBlock", "timerBlock", "sequenceBlock",
           "entityChip"}


def _text_md(node: dict[str, Any]) -> str:
    """Text content back to markdown — marks round-trip so what read
    shows is what a write should send."""
    parts: list[str] = []
    for c in node.get("content") or []:
        if c.get("type") == "text":
            t = str(c.get("text") or "")
            marks = {str(m.get("type")): m
                     for m in c.get("marks") or []}
            if "link" in marks:
                href = (marks["link"].get("attrs") or {}).get("href", "")
                t = f"[{t}]({href})"
            if "bold" in marks:
                t = f"**{t}**"
            if "italic" in marks:
                t = f"*{t}*"
            if "strike" in marks:
                t = f"~~{t}~~"
            if "code" in marks:
                t = f"`{t}`"
            parts.append(t)
        else:
            parts.append(_text_md(c))
    return "".join(parts)


def _block_text(n: dict[str, Any]) -> str:
    """Container-aware digest text — lists keep their items and
    checkboxes instead of flattening to a blob."""
    t = str(n.get("type") or "")
    if t in ("bulletList", "taskList"):
        rows = []
        for it in n.get("content") or []:
            box = ""
            if it.get("type") == "taskItem":
                box = "[x] " if (it.get("attrs") or {}).get(
                    "checked") else "[ ] "
            rows.append("- " + box + _text_md(it))
        return "\n".join(rows)
    if t == "orderedList":
        return "\n".join(
            f"{j + 1}. {_text_md(it)}"
            for j, it in enumerate(n.get("content") or []))
    if t == "blockquote":
        return "> " + _text_md(n)
    if t == "table":
        rows = [[_text_md(c).replace("|", "\\|") for c in r.get("content") or []]
                for r in n.get("content") or []]
        if not rows:
            return ""
        head = "| " + " | ".join(rows[0]) + " |"
        sep = "| " + " | ".join("---" for _ in rows[0]) + " |"
        body = ["| " + " | ".join(r) + " |" for r in rows[1:]]
        return "\n".join([head, sep, *body])
    if t == "codeBlock":
        return _text_md(n)
    return _text_md(n)


def _digest(env: dict[str, Any]) -> list[dict[str, Any]]:
    """Blocks as the model should see them — index, type, text (with
    markdown marks preserved)."""
    out = []
    for i, n in enumerate(env["doc"].get("content") or []):
        t = str(n.get("type") or "?")
        row: dict[str, Any] = {"i": i, "type": t}
        if t == "heading":
            row["level"] = (n.get("attrs") or {}).get("level")
        if t in _CUSTOM:
            row["custom"] = True
            # identify what the embed points at — never the full attrs
            a = n.get("attrs") or {}
            for k in ("src", "pdb_id", "title", "node_id", "calc",
                      "recipe", "db_path", "label", "sql"):
                if a.get(k):
                    row["ref"] = str(a[k])[:120]
                    break
        else:
            txt = _block_text(n)
            if txt:
                row["text"] = txt
        out.append(row)
    return out


# -- the tool --------------------------------------------------------------------


def _section_blocks(blocks: list[dict[str, Any]],
                    section: str) -> list[dict[str, Any]]:
    """The digest slice under one heading — the heading row plus its
    blocks up to the next heading at the same level or higher.
    Indexes keep their doc positions, so insert_after still works."""
    for i, b in enumerate(blocks):
        if b["type"] == "heading" and \
                section in str(b.get("text") or ""):
            lvl = int(b.get("level") or 6)
            end = len(blocks)
            for j in range(i + 1, len(blocks)):
                nb = blocks[j]
                if nb["type"] == "heading" and \
                        int(nb.get("level") or 6) <= lvl:
                    end = j
                    break
            return blocks[i:end]
    return []


def notebook_op(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    action = str(args.get("action") or "")

    if action == "read":
        _, _, env, _ = _load(ctx, args, create_ok=False)
        blocks = _digest(env)
        sec = str(args.get("section") or "").strip()
        if sec:
            # scoped read — one run's section, not the whole journal
            blocks = _section_blocks(blocks, sec)
        return ok({"title": env.get("title"), "blocks": blocks})

    if action == "ingest":
        # bulk-insert a workspace file's contents as notebook blocks —
        # decode + formatting happen server-side (same machinery as
        # the runbook recorder's captures: JSON, pickle, images), so
        # big artifacts land in the doc without crossing the model.
        # payload: {file: <ws-relative>, label?, index?} — index uses
        # insert_after semantics; omitted = append at the end.
        files, abs_path, env, etag = _load(ctx, args, create_ok=True)
        payload = args.get("payload") or {}
        src_rel = str(payload.get("file") or "").strip()
        if not src_rel:
            raise ToolError(
                "bad_args",
                "ingest needs payload.file — a workspace-relative "
                "path to the artifact export")
        ws = ws_id(ctx, args.get("ws"))
        try:
            src_abs = Path(files.resolve(ws, src_rel))
        except Exception as e:
            raise ToolError("bad_path",
                            f"can't resolve {ws}:{src_rel} — {e}")
        if not src_abs.is_file():
            raise ToolError("not_found", f"{src_rel} is not a file")
        ws_root = None
        try:
            ws_root = Path(
                str(ctx.workspaces.get(ws).path)).resolve()
        except Exception:
            pass
        from ...orchestrator import nbk as _nbk
        created = not abs_path.exists()
        content = env["doc"]["content"]
        label = str(payload.get("label") or src_abs.stem)
        nodes = _nbk.blocks_for_capture(
            label, "", "", [{"port_id": label, "id": "",
                             "path": str(src_abs),
                             "bytes": src_abs.stat().st_size}],
            max_block_bytes=_INGEST_MAX_BYTES,
            assets_dir=abs_path.parent / f"{abs_path.stem}_assets",
            ws_root=ws_root)
        idx = _index_arg(args)
        if idx is None:
            content.extend(nodes)
            at = len(content) - len(nodes)
        else:
            if not isinstance(idx, int) or not (-1 <= idx < len(content)):
                raise ToolError(
                    "bad_args",
                    f"ingest index must be -1..{len(content) - 1} "
                    "(-1 = before the first block)")
            content[idx + 1:idx + 1] = nodes
            at = idx + 1
        _save(ctx, args, files, abs_path, env, etag)
        if created:
            open_file(ctx, ws, str(args.get("path") or ""))
        return ok({"ingested": src_rel, "inserted": len(nodes),
                   "at": at},
                  state_after={"path": args.get("path"),
                               "blocks": len(env["doc"]["content"])})

    if action == "create":
        # fails if the file exists — create is birth, not overwrite
        files, abs_path = _resolve(ctx, args)
        path = str(args.get("path"))
        try:
            files.read(abs_path)
            raise ToolError("exists", f"{path} already exists — use append")
        except ToolError:
            raise
        except Exception:
            pass
        env = _envelope(path, _payload_nodes(args) if args.get("payload") else [])
        if (args.get("payload") or {}).get("title"):
            env["title"] = str(args["payload"]["title"])
        st = _save(ctx, args, files, abs_path, env, None)
        open_file(ctx, ws_id(ctx, args.get("ws")), path)
        return ok({"created": path, "etag": getattr(st, "etag", None)},
                  state_after={"path": path})

    if action in ("append", "replace", "insert_after", "delete_block",
                  "update"):
        files, abs_path, env, etag = _load(ctx, args, create_ok=True)
        # append/update to a missing file births it — that earns a tab
        created = not abs_path.exists()
        content = env["doc"]["content"]
        if action == "delete_block":
            idx = _index_arg(args)
            if not isinstance(idx, int) or not (0 <= idx < len(content)):
                raise ToolError(
                    "bad_args",
                    f"delete_block needs index 0..{len(content) - 1} "
                    "(top-level or payload.index)")
            removed = content.pop(idx)
            _save(ctx, args, files, abs_path, env, etag)
            if created:
                open_file(ctx, ws_id(ctx, args.get("ws")),
                          str(args.get("path") or ""))
            return ok({"removed": removed.get("type"), "index": idx},
                      state_after={"path": args.get("path"),
                                   "blocks": len(content)})
        nodes = _payload_nodes(args)
        if not nodes:
            raise ToolError("bad_args", "payload produced no blocks")
        if action == "update":
            idx = _index_arg(args)
            if not isinstance(idx, int) or not (0 <= idx < len(content)):
                raise ToolError(
                    "bad_args",
                    f"update needs index 0..{len(content) - 1} "
                    "(top-level or payload.index)")
            content[idx:idx + 1] = nodes
            at = idx
        elif action == "append":
            content.extend(nodes)
            at = len(content) - len(nodes)
        elif action == "replace":
            env["doc"]["content"] = nodes
            content = nodes
            at = 0
        else:  # insert_after
            idx = _index_arg(args)
            if not isinstance(idx, int) or not (-1 <= idx < len(content)):
                raise ToolError(
                    "bad_args",
                    f"insert_after needs index -1..{len(content) - 1} "
                    "(-1 = before the first block; top-level or "
                    "payload.index)")
            content[idx + 1:idx + 1] = nodes
            at = idx + 1
        _save(ctx, args, files, abs_path, env, etag)
        if created:
            open_file(ctx, ws_id(ctx, args.get("ws")),
                      str(args.get("path") or ""))
        return ok({"inserted": len(nodes), "at": at},
                  state_after={"path": args.get("path"),
                               "blocks": len(env["doc"]["content"])})

    return err("unknown_action",
               "notebook_op has no action '%s' — read|append|"
               "insert_after|update|replace|delete_block|create|"
               "ingest" % action)


register("notebook_op", notebook_op, {
    "read": "read",
    "append": "mutate", "insert_after": "mutate", "update": "mutate",
    "replace": "mutate", "delete_block": "mutate", "create": "mutate",
    "ingest": "mutate",
    "*": "mutate",
})
