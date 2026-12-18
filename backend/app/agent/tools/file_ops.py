# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""file_op — workspace file operations through FileService.

The agent never touches host paths directly: every call resolves a
{ws, path} pair through FileService.resolve (workspace-confined,
escape-rejected) and writes go through the same atomic path the UI
uses — so watchers, etags, and audit apply identically to agent edits.
"""

from __future__ import annotations

import base64
import os
import re
from pathlib import Path
from typing import Any

from .base import (ToolContext, ToolError, err, ok, open_file, register,
                   require, ws_id)


def _files(ctx: ToolContext):
    return require(ctx, "files", "file service")


def _resolve_path(ctx: ToolContext, ws: Any, path: Any):
    if not ws or path is None:
        raise ToolError("bad_args", "file_op needs {ws, path}")
    # models concatenate the workspace id onto absolute artifact paths
    # ('<ws-id>:/var/…/bio_uniprot_….json') — the prefix is redundant
    # context, not part of the path
    m = re.match(r"^[0-9a-fA-F]{32}:(.+)$", str(path))
    if m:
        path = m.group(1)
    cand = None
    err0 = None
    try:
        cand = _files(ctx).resolve(str(ws), str(path))
    except Exception as e:
        err0 = e
    # agent artifacts (bio_fetch records, …) live under
    # <data_dir>/agent/<session>/ — outside the workspace, but agent-
    # owned. Resolve: absolute artifact paths, data-dir-relative, the
    # workspace-relative '…' guesses ('../agent/…'), and bare artifact
    # basenames — only ever under <data_dir>/agent, never arbitrary fs.
    root = getattr(ctx.store, "data_dir", None)
    if root:
        # trusted artifact roots: whichever scope the store sits at —
        # <data>/agent or per-user <data>/users/<uid>/agent
        roots = [(Path(root) / "agent").resolve()]
        udir = Path(root) / "users"
        if udir.is_dir():
            roots += [p.resolve() for p in udir.glob("*/agent")]
        alts: list[Path] = []
        if os.path.isabs(str(path)):
            alts.append(Path(path).resolve())
        else:
            alts.append((Path(root) / str(path)).resolve())
            try:
                alts.append(
                    (_files(ctx).resolve(str(ws), ".")
                     / str(path)).resolve())
            except Exception:
                pass
            if "/" not in str(path) and "\\" not in str(path):
                for art in roots:
                    alts.append((art / (ctx.session_id or "")
                                 / "artifacts" / str(path)).resolve())
        for alt in alts:
            if alt.exists() and any(
                    alt == art or art in alt.parents for art in roots):
                return alt
    if cand is None:
        raise ToolError("bad_path", f"can't resolve {ws}:{path} — {err0}")
    return cand


def _resolve(ctx: ToolContext, args: dict[str, Any]) -> Path:
    return _resolve_path(ctx, ws_id(ctx, args.get("ws")),
                         args.get("path"))


def file_op(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    action = str(args.get("action") or "")
    files = _files(ctx)

    if action == "read":
        return ok(files.read(_resolve(ctx, args)))

    if action == "stat":
        return ok(files.stat(_resolve(ctx, args)).as_dict())

    if action == "ls":
        return ok([s.as_dict() for s in files.list(_resolve(ctx, args))])

    if action == "tree":
        payload = args.get("payload") or {}
        depth = min(int(payload.get("depth", 2)), 6)
        return ok(files.tree(_resolve(ctx, args), depth=depth))

    if action == "search":
        payload = args.get("payload") or {}
        q = str(payload.get("query") or args.get("path") or "")
        if not q:
            raise ToolError("bad_args", "search needs payload.query")
        ws = ws_id(ctx, args.get("ws"))
        if not ws:
            raise ToolError("bad_args", "search needs ws")
        return ok(files.search(str(ws), q, limit=int(payload.get("limit", 50))))

    if action == "mkdir":
        return ok(files.mkdir(_resolve(ctx, args)).as_dict())

    if action == "write":
        path_str = str(args.get("path") or "")
        if path_str.endswith((".nbk", ".nbook")):
            raise ToolError(
                "bad_args",
                ".nbk/.nbook files are notebook documents — use notebook_op "
                "(read/append/insert_after/replace take markdown, no "
                "ProseMirror needed)")
        if path_str.endswith((".runbook", ".blueprint")):
            raise ToolError(
                "bad_args",
                ".runbook/.blueprint files are graph documents — use "
                "canvas_apply (pass init:true to birth a new .runbook; "
                "it seeds the canonical doc so the format stays right)")
        payload = args.get("payload") or {}
        content = payload.get("content")
        if content is None:
            raise ToolError("bad_args", "write needs payload.content")
        if isinstance(content, dict) and "b64" not in content:
            raise ToolError(
                "bad_args",
                "write payload.content is a utf-8 string, or "
                "{b64: '...'} for binary")
        # snapshot the pre-AI version for the review queue — first
        # write in the session only, so the diff is vs untouched state.
        # ws_id: FileService.resolve keys on folder ids, not the name/
        # prefix forms models send (same for the files.open event).
        from .. import review as _review
        ws = ws_id(ctx, args.get("ws"))
        if _review.snapshot_before_write(
                ctx.store, ctx.session_id, ws,
                str(args.get("path")), files):
            _review.notify_review(ctx.bus, ctx.session_id, ctx.user_id)
        data = (base64.b64decode(content["b64"]) if isinstance(content, dict)
                else str(content).encode())
        abs_path = _resolve_path(ctx, ws, args.get("path"))
        # birth vs overwrite — only a file the agent created gets a tab
        created = not abs_path.exists()
        st = files.write(
            abs_path, data,
            etag=args.get("etag"),
        )
        if created:
            open_file(ctx, ws, str(args.get("path") or ""))
        return ok(st.as_dict(), state_after={"path": args.get("path")})

    if action == "delete":
        payload = args.get("payload") or {}
        from .. import review as _review
        ws = ws_id(ctx, args.get("ws"))
        if _review.snapshot_before_write(
                ctx.store, ctx.session_id, ws,
                str(args.get("path")), files):
            _review.notify_review(ctx.bus, ctx.session_id, ctx.user_id)
        files.delete(_resolve_path(ctx, ws, args.get("path")),
                     recursive=bool(payload.get("recursive")))
        return ok({"deleted": args.get("path")})

    if action in ("move", "copy"):
        payload = args.get("payload") or {}
        # dst may ride on the top-level path arg — the model's natural
        # shape is {action: copy, path: <dst>, payload: {src: <src>}}
        src_rel = payload.get("src")
        dst_rel = payload.get("dst") or args.get("path")
        if src_rel is None or dst_rel is None:
            raise ToolError("bad_args", f"{action} needs payload.src + payload.dst")
        ws = ws_id(ctx, args.get("ws"))
        src = _resolve_path(ctx, ws, src_rel)
        dst = _resolve_path(ctx, ws, dst_rel)
        # move removes src and may overwrite dst; copy may overwrite
        # dst — every touched path earns a review snapshot
        from .. import review as _review
        changed = _review.snapshot_before_write(
            ctx.store, ctx.session_id, ws, str(dst_rel), files)
        if action == "move":
            changed = _review.snapshot_before_write(
                ctx.store, ctx.session_id, ws, str(src_rel),
                files) or changed
        if changed:
            _review.notify_review(ctx.bus, ctx.session_id, ctx.user_id)
        st = (files.move if action == "move" else files.copy)(
            src, dst, overwrite=bool(payload.get("overwrite")))
        # a moved/copied file is a deliberate artifact — open the dst
        if st.type.name.lower() == "file":
            open_file(ctx, ws, str(dst_rel))
        return ok(st.as_dict())

    return err("unknown_action",
               f"file_op has no action '{action}' — see the schema enum")


register("file_op", file_op, {
    "read": "read", "stat": "read", "ls": "read", "tree": "read",
    "search": "read",
    "write": "mutate", "mkdir": "mutate", "move": "mutate",
    "copy": "mutate",
    "delete": "destructive",
    "*": "mutate",
})
