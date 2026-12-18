# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""runbook_op — workflow execution through OrchestratorService.

Casts are detached: 'cast' returns a run id and the run proceeds in
the background — status/events are how the agent watches it, same as
the canvas. cast/cast_node carry trigger_kind='agent' so runs provably
attribute their launcher.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import time
from pathlib import Path
from typing import Any

from .base import ToolContext, ToolError, err, ok, register, require, ws_id


# stderr shapes that mean "this node's Python/CLI environment lacks
# something" — not a bug in the graph, and not the agent's to repair
_ENV_FAILURE = re.compile(
    r"ModuleNotFoundError|No module named|ImportError|"
    r"command not found|env_provision|conda: (?:command )?not found|"
    r"Could not find (?:a version|conda)", re.I)


def env_hint(status: Any) -> str | None:
    """A steer for the model when a run failed on the node's
    environment: report it, don't repair it (no installs, no
    terminals — environments are the user's choice, set on the node
    or its pack)."""
    if not isinstance(status, dict):
        return None
    hits = []
    for n in status.get("nodes") or []:
        err_ = (n or {}).get("error") or {}
        tail = str(err_.get("stderr_tail") or "")
        if n.get("status") == "failed" and _ENV_FAILURE.search(tail):
            m = re.search(r"No module named '([^']+)'", tail)
            hits.append(f"{n.get('node_id')}"
                        + (f" (missing module '{m.group(1)}')" if m else ""))
    if not hits:
        return None
    return (
        "ENVIRONMENT, not the graph: " + "; ".join(hits) + " failed "
        "because the node's Python/CLI environment is missing something. "
        "Do NOT install packages, spawn a terminal or edit node code to "
        "work around it. List what exists with db_query(state, op=envs) "
        "and switch the node/doc to one that has the module with "
        "canvas_apply {op:set_env, env:'conda:<name>', id:'<node>'} — "
        "if no listed env has it, tell the user which node(s) and "
        "what's missing so they can install an env in the Packages "
        "panel. Then stop.")


def _remember_failures(ctx: ToolContext, run_id: str,
                       path: Any, status: Any) -> None:
    """Auto-episodic: a run observed with failed nodes is exactly the
    fact worth remembering across sessions ('last time this broke on
    <module>'). remember() dedupes on normalized content, so repeated
    polls reinforce one entry instead of stacking. Bookkeeping only —
    never fails the read, bypasses the gate deliberately (the agent's
    own memory is not user state)."""
    if not isinstance(status, dict):
        return
    failed = [n for n in (status.get("nodes") or [])
              if (n or {}).get("status") == "failed"]
    if not failed:
        return
    first = failed[0]
    err_ = str(((first.get("error") or {}).get("stderr_tail")
                or (first.get("error") or {}).get("message") or "")
               ).strip().splitlines()
    tail = err_[-1][:160] if err_ else "no error detail"
    where = f" of {path}" if path else ""
    try:
        from .. import memory as _mem
        _mem.remember(
            ctx.store,
            f"run {run_id}{where}: {len(failed)} node(s) failed — "
            f"{first.get('node_id')}: {tail}",
            mtype="episodic", importance="low",
            tags=["run-failure", str(first.get("node_id") or "")],
            session_id=ctx.session_id)
    except Exception:
        pass


def _orch(ctx: ToolContext):
    return require(ctx, "orch", "orchestrator")


def _runbook_path(ctx: ToolContext, args: dict[str, Any]) -> str:
    ws, path = ws_id(ctx, args.get("ws")), args.get("path")
    if not ws or not path:
        raise ToolError("bad_args", "this op needs {ws, path} of a .runbook")
    files = require(ctx, "files", "file service")
    try:
        return str(files.resolve(str(ws), str(path)))
    except Exception as e:
        raise ToolError("bad_path", f"can't resolve {ws}:{path} — {e}")


def _ws_root(ctx: ToolContext, ws: Any) -> str | None:
    """Absolute path of the workspace folder — passed into casts so the
    run's file builtins confine correctly and SORCERY_WS_ROOT reaches
    node envs (UI casts always carry it; agent casts must too). A
    missing folder still yields its root: confining to a gone path
    fails reads, but None would mean UNconfined — fail closed."""
    ws = ws_id(ctx, ws)
    for f in ctx.workspaces.list():
        if str(f.id) == str(ws):
            return str(f.path)
    return None


def _resolve_run(ctx: ToolContext, args: dict[str, Any],
                 payload: dict[str, Any], orch) -> str:
    """run id → given id, else the newest run of the named .runbook —
    models call status/artifacts with just the path meaning 'the run
    I (or the doc) just did'."""
    rid = str(args.get("run") or payload.get("run") or "")
    if rid:
        return rid
    if args.get("ws") and args.get("path"):
        runs = orch.runs_for(_runbook_path(ctx, args))
        if runs:
            return str(runs[0].get("id") or "")
    return ""


_SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "__pycache__",
              ".sorcery", "dist", "build"}
_INVENTORY_MAX = 500            # runbooks listed
_RUNBOOK_MAX_BYTES = 5_000_000  # bigger than this is not a hand-made flow
_WAIT_TERMINAL = {"completed", "failed", "stopped", "cancelled",
                  "aborted"}
_WAIT_NODE_TERMINAL = {"completed", "failed", "skipped", "cancelled"}
_WAIT_POLL = 1.5
_WAIT_MAX = 3600.0

# agent casts cap each node — a node with no declared timeout that
# hangs on a dead socket/URL must die as a timeout failure the agent
# can read, not occupy the run forever. Payload override: 0 = no cap.
_AGENT_NODE_TIMEOUT = float(
    os.environ.get("SORCERY_AGENT_NODE_TIMEOUT_S", "3600"))


def _node_timeout(payload: dict[str, Any]) -> float | None:
    raw = payload.get("node_timeout_s")
    if raw is None:
        return _AGENT_NODE_TIMEOUT or None
    try:
        v = float(raw)
    except (TypeError, ValueError):
        return _AGENT_NODE_TIMEOUT or None
    return v or None

# small text artifacts get an inline preview in `artifacts` — the agent
# needs to SEE a header-only CSV (a silently-empty GO table) instead of
# only its byte count
_PREVIEW_EXTS = {".csv", ".tsv", ".txt", ".md", ".json", ".log",
                 ".yaml", ".yml", ".gff", ".gtf", ".bed", ".vcf"}
_PREVIEW_MAX_BYTES = 128 * 1024
_PREVIEW_CHARS = 1500


def _attach_previews(orch: Any, out: dict[str, Any]) -> None:
    """Add a small `preview` text to file-backed outputs when the file
    is small enough to inline — path-only entries otherwise tell the
    model nothing about whether the file has content."""
    arts = getattr(orch, "artifacts", None)
    if arts is None:
        return
    root = Path(getattr(arts, "root", "") or "")
    for o in out.get("outputs") or []:
        if not isinstance(o, dict) or "value" in o or "preview" in o:
            continue
        rel = o.get("path")
        if not rel:
            continue
        p = (root / str(rel)).resolve()
        try:
            if not p.is_relative_to(root.resolve()) or not p.is_file():
                continue
        except (OSError, RuntimeError):
            continue
        try:
            if p.stat().st_size > _PREVIEW_MAX_BYTES:
                continue
            raw = p.read_bytes()
        except OSError:
            continue
        head = raw[:512]
        if b"\x00" in head and p.suffix.lower() not in _PREVIEW_EXTS:
            continue
        if p.suffix.lower() not in _PREVIEW_EXTS and b"\x00" in head:
            continue
        text = raw.decode("utf-8", "replace")
        o["bytes"] = len(raw)
        o["lines"] = text.count("\n")
        o["preview"] = text[:_PREVIEW_CHARS]


def _inventory(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    """Every .runbook in the workspace(s) with node/edge counts — one
    call instead of a search + a hand-written script (which the model
    runs from the wrong folder). Read-only."""
    import json
    import os
    from pathlib import Path

    want = ws_id(ctx, args.get("ws")) if args.get("ws") else None
    rows: list[dict[str, Any]] = []
    errors: list[str] = []
    seen = 0
    for f in ctx.workspaces.list():
        if getattr(f, "missing", False) or (want and str(f.id) != str(want)):
            continue
        root = Path(f.path)
        for dirpath, dirs, files in os.walk(root):
            dirs[:] = [d for d in dirs if d not in _SKIP_DIRS]
            for name in files:
                if not name.endswith(".runbook"):
                    continue
                seen += 1
                if len(rows) >= _INVENTORY_MAX:
                    continue
                p = Path(dirpath) / name
                rel = str(p.relative_to(root))
                try:
                    if p.stat().st_size > _RUNBOOK_MAX_BYTES:
                        raise ValueError("file too large")
                    doc = json.loads(p.read_text())
                    nodes = doc.get("nodes") or []
                    kinds: dict[str, int] = {}
                    for n in nodes:
                        k = str((n or {}).get("kind") or "?")
                        kinds[k] = kinds.get(k, 0) + 1
                    rows.append({"ws": str(f.id), "path": rel,
                                 "nodes": len(nodes),
                                 "edges": len(doc.get("edges") or []),
                                 "kinds": kinds})
                except Exception as e:
                    errors.append(f"{rel}: {type(e).__name__}")
    rows.sort(key=lambda r: (-r["nodes"], r["path"]))
    return {"runbooks": rows, "count": seen,
            "total_nodes": sum(r["nodes"] for r in rows),
            "total_edges": sum(r["edges"] for r in rows),
            **({"truncated_to": _INVENTORY_MAX} if seen > len(rows) + len(errors) else {}),
            **({"unreadable": errors[:20]} if errors else {})}


def _routine_origin(ctx) -> dict | None:
    """A routine-launched run stamps its lineage — run_finished hooks
    depth-cap chains and self-exclude on it."""
    r = getattr(ctx, "routine", None)
    if not r:
        return None
    return {"kind": "routine", "routine_id": r.get("routine_id"),
            "run_id": r.get("run_id"), "depth": r.get("depth") or 0}


def runbook_op(ctx: ToolContext, args: dict[str, Any]) -> dict[str, Any]:
    action = str(args.get("action") or "")
    if action == "inventory":
        return ok(_inventory(ctx, args))
    orch = _orch(ctx)
    payload = args.get("payload") or {}
    run_id = _resolve_run(ctx, args, payload, orch) \
        if action in ("status", "events", "artifacts", "node_logs",
                      "publish", "wait") \
        else str(args.get("run") or payload.get("run") or "")

    if action == "cast":
        rb = _runbook_path(ctx, args)
        result = orch.cast_file(
            rb, pins=payload.get("pins"), trigger_kind="agent",
            ws_root=_ws_root(ctx, args.get("ws")),
            node_timeout_s=_node_timeout(payload),
            origin=_routine_origin(ctx))
        return ok(result, state_after={"runbook": args.get("path")})

    if action == "cast_node":
        node_id = str(payload.get("node_id") or "")
        if not node_id:
            raise ToolError("bad_args", "cast_node needs payload.node_id")
        rb = _runbook_path(ctx, args)
        return ok(orch.cast_node(
            rb, node_id, pins=payload.get("pins"),
            trigger_kind="agent",
            ws_root=_ws_root(ctx, args.get("ws")),
            node_timeout_s=_node_timeout(payload)))

    if action == "stop":
        if not run_id:
            raise ToolError("bad_args", "stop needs run")
        return ok(orch.stop(run_id))

    if action == "reset":
        # the canvas Reset button — wipes EVERY run of the runbook
        # (logs, outputs, artifacts, statuses); the graph file is
        # untouched. 409 while any run is live — stop first.
        rb = _runbook_path(ctx, args)
        return ok(orch.delete_runs_for_path(rb))

    def _need_run(what: str) -> ToolError:
        if args.get("path"):
            return ToolError(
                "not_found",
                f"no runs for {args.get('path')} yet — cast it first")
        return ToolError("bad_args", f"{what} needs run")

    if action == "status":
        if not run_id:
            raise _need_run("status")
        status = orch.status(run_id)
        _remember_failures(ctx, run_id, args.get("path"), status)
        hint = env_hint(status)
        return ok({**status, "hint": hint} if hint else status)

    if action == "wait":
        # block until the run reaches a terminal state (or payload.node
        # settles). This is THE way to wait — a `sleep` in a terminal
        # queues every later command behind it, and status polling
        # burns a tool call per tick for no new information.
        if not run_id:
            raise _need_run("wait")
        until_node = str(payload.get("node") or payload.get("node_id")
                         or "")
        try:
            timeout = float(payload.get("timeout_s")
                            or args.get("timeout_s") or 600)
        except (TypeError, ValueError):
            timeout = 600.0
        timeout = max(5.0, min(timeout, _WAIT_MAX))
        t0 = time.time()
        status = orch.status(run_id)
        while True:
            nodes = status.get("nodes") or []
            state = str(status.get("state") or "")
            done = state in _WAIT_TERMINAL or (
                bool(nodes) and all(
                    str(n.get("status")) in _WAIT_NODE_TERMINAL
                    for n in nodes))
            if until_node:
                hit = next((n for n in nodes
                            if str(n.get("node_id")) == until_node), None)
                if hit is not None and str(hit.get("status")) \
                        in _WAIT_NODE_TERMINAL:
                    done = True
            if done or time.time() - t0 >= timeout:
                break
            try:
                prog = getattr(ctx, "progress", None)
                if prog:
                    prog(f"waiting on {run_id}: {state} "
                         f"{status.get('counts') or {}}")
            except Exception:
                pass
            time.sleep(_WAIT_POLL)
            try:
                status = orch.status(run_id)
            except Exception:
                break
        out = dict(status)
        out["waited_s"] = round(time.time() - t0, 1)
        if not done:
            out["timed_out"] = True
            stalled = [n.get("node_id") for n in nodes
                       if str(n.get("status")) == "running"
                       and not int(n.get("log_lines") or 0)]
            if stalled:
                out["note"] = (
                    f"still {state or 'running'} after "
                    f"{int(timeout)}s — {', '.join(map(str, stalled))} "
                    f"produced zero log lines. Quiet computation is "
                    f"possible; inspect node_logs/events and elapsed time "
                    f"against node limits before waiting again or stopping.")
            else:
                out["note"] = (f"still {state or 'running'} after "
                               f"{int(timeout)}s — the run keeps going "
                               f"in the background; check node_logs for "
                               f"progress before waiting again")
        _remember_failures(ctx, run_id, args.get("path"), status)
        hint = env_hint(status)
        if hint:
            out["hint"] = hint
        return ok(out)

    if action == "runs":
        rb = _runbook_path(ctx, args) if args.get("ws") else ""
        return ok(orch.runs_for(rb))

    if action == "events":
        if not run_id:
            raise _need_run("events")
        return ok(orch.events(
            run_id,
            after_seq=int(payload.get("after_seq", 0)),
            limit=min(int(payload.get("limit", 500)), 5000)))

    if action == "artifacts":
        node_id = str(payload.get("node_id") or "")
        if not run_id:
            raise _need_run("artifacts")
        if not node_id:
            raise ToolError("bad_args", "artifacts needs payload.node_id")
        out = orch.node_outputs(run_id, node_id)
        _attach_previews(orch, out)
        outs = out.get("outputs") or []
        if not outs:
            out["note"] = ("no committed outputs — this node produced "
                           "nothing to interpret; report that plainly "
                           "rather than inferring a result")
        elif all(o.get("value") in (None, {}, [], "")
                 for o in outs):
            out["empty"] = True
            out["note"] = ("every output value is empty — there is no "
                           "computed result to report; say what the "
                           "data cannot establish instead of guessing")
        return ok(out)

    if action == "node_logs":
        node_id = str(payload.get("node_id") or "")
        if not run_id:
            raise _need_run("node_logs")
        if not node_id:
            raise ToolError("bad_args", "node_logs needs payload.node_id")
        return ok(orch.node_logs(
            run_id, node_id,
            limit=min(int(payload.get("limit", 500)), 5000),
            tail=bool(payload.get("tail", True))))

    if action == "publish":
        # copy a committed artifact OUT of the run dir into the
        # workspace — the 'drop the result here' primitive for files a
        # node didn't already write to an absolute project path
        node_id = str(payload.get("node_id") or "")
        port = str(payload.get("port") or "")
        dest_rel = str(payload.get("dest") or "")
        if not run_id:
            raise _need_run("publish")
        if not node_id or not port:
            raise ToolError(
                "bad_args", "publish needs payload.node_id + payload.port")
        if not dest_rel:
            raise ToolError("bad_args", "publish needs payload.dest "
                            "(workspace-relative path)")
        files = require(ctx, "files", "file service")
        ws = ws_id(ctx, args.get("ws"))
        if not ws:
            raise ToolError("bad_args", "publish needs ws")
        try:
            dest = files.resolve(str(ws), dest_rel)
        except Exception as e:
            raise ToolError("bad_path",
                            f"can't resolve dest {dest_rel!r} — {e}")
        arts = getattr(orch, "artifacts", None)
        if arts is None:
            raise ToolError("op_failed", "artifact store unavailable")
        root = Path(arts.root).resolve()
        src = None
        art = None
        for a in arts.for_node(run_id, node_id):
            if a.get("port_id") != port:
                continue
            p = Path(a.get("path") or "")
            try:
                inside = p.resolve().is_relative_to(root)
            except (OSError, RuntimeError):
                inside = False
            if inside and p.is_file():
                src = p
                art = a
        if src is None:
            raise ToolError(
                "not_found",
                f"no file artifact for {node_id}.{port} in {run_id} — "
                f"check runbook_op artifacts for the committed ports")
        note = None
        if str(art.get("dtype") or "") != "file":
            # a non-file port commits its VALUE as a small JSON file —
            # copying it gives a 152-byte path-string surprise. When
            # the value IS a string naming an existing file, the file
            # is what publish means; confine the follow to ws root or
            # the artifact tree so it can't lift arbitrary host paths
            wsr = _ws_root(ctx, ws)
            try:
                val = json.loads(src.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                val = None
            if isinstance(val, str) and val.strip():
                cand = Path(val)
                if not cand.is_absolute() and wsr:
                    cand = Path(wsr) / val
                try:
                    rc = cand.resolve()
                    ok_scope = (
                        rc.is_relative_to(root)
                        or (wsr is not None
                            and rc.is_relative_to(Path(wsr))))
                except (OSError, RuntimeError):
                    ok_scope = False
                if ok_scope and rc.is_file():
                    src = rc
                else:
                    note = ("published the port's VALUE (JSON), not a "
                            "file artifact — declare the output "
                            "dtype 'file' for the store to capture the "
                            "file, or publish the path it names")
            else:
                note = ("published the port's VALUE (JSON), not a file "
                        "artifact — declare the output dtype 'file' for "
                        "the store to capture the file")
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest)
        out = {"run_id": run_id, "node_id": node_id, "port": port,
               "dest": str(dest), "bytes": dest.stat().st_size}
        if note:
            out["note"] = note
        return ok(out)

    return err("unknown_action", f"runbook_op has no action '{action}'")


register("runbook_op", runbook_op, {
    "inventory": "read",
    "status": "read", "runs": "read", "events": "read",
    "artifacts": "read", "node_logs": "read", "wait": "read",
    "publish": "mutate",
    "cast": "mutate", "cast_node": "mutate",
    "stop": "destructive", "reset": "destructive",
    "*": "mutate",
})
